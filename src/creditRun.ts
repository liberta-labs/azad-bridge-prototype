// Seats drawn from credit, end to end (SPEC.md section 8, settled; section 12, stage 2 build
// order steps 7j and 7x): six epochs on regtest and a local chain, on real clocks, with every party
// as its own process.
//
//   1. No draw yet: the epoch has no committee and fails as it opens.
//   2. The first window: the committee drawn from ranking 1's credit signs the heartbeat, and no
//      deposit is taken.
//   3. A deposit, signed off-chain by the committee drawn from rankings 1 and 2, checked by the
//      depositor's tool against the draw it rebuilds from the chain, and minted.
//   4. A deposit, with a silent seat: the on-chain round leaves it out, and the opening of
//      epoch 5 cancels the credit that held the place.
//   5. A heartbeat.
//   6. A heartbeat, with one signer client away from the draw: later picks wait, and then take the
//      places it leaves.
//
// Between epochs 3 and 4 one signer client is stopped and started again. It keeps its keys in
// its key file, so it goes on signing for the credits it earned before.
//
// The signers check in for the picks of each draw and the helper stores its seed from its seed block's
// header. The contracts are stage 1's, so no operator is drawn here. STUB: the operators are the
// stand-in list, and one trusted key vouches for Bitcoin's blocks.
//
// The run also takes contracts deployed before it and a shorter plan: src/stage2CreditRun.ts runs
// its first three epochs on stage 2's contracts, whose operators are drawn from operator credit.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { decodeFunctionData, parseEventLogs, type Address, type Hex } from 'viem';
import { CeremonyClient, ranksOf, Status } from './ceremonyClient.ts';
import { DepositorClient } from './clients/depositorClient.ts';
import { LOCAL_RESERVATION_TIME_SEC, REAL_CLOCK_SELECTION, type Config, type SelectionParams } from './config.ts';
import { Depositor } from './depositor.ts';
import { countedPicks, creditParts, picksOf } from './draw.ts';
import { connectAnvil, connectEvm, loadArtifact, type Evm } from './evm.ts';
import { depositorBitcoinKey, operatorAccounts, ROLES, writeDeployment, type Deployment } from './network.ts';
import { PortalClient } from './portalClient.ts';
import { Processes } from './processes.ts';
import { verifyDraw } from './ranking.ts';
import { fundAddress, mine as mineBlock, prepareRegtest } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import type { Step4Deposit } from './step4.ts';

/**
 * The run's selection settings: the real-clock ones, with a window of two epochs, the seed block
 * five blocks after each opening as the spec's starting figure, and 15 seconds to check in, which end
 * well inside an epoch's minimum time.
 */
export const CREDIT_RUN_SELECTION: SelectionParams = REAL_CLOCK_SELECTION;

export type CreditEpochPlan = {
  title: string;
  deposit: boolean;
  /** The place whose signer takes no part. */
  silentRank?: number;
  /** The signer client that does not check in for the epoch's draw, by its number. */
  awaySigner?: number;
};

export const CREDIT_RUN_PLAN: CreditEpochPlan[] = [
  { title: 'no draw yet: no committee, fails as it opens', deposit: false },
  { title: 'first window: the drawn committee signs the heartbeat, no deposit taken', deposit: false },
  { title: 'a deposit signed off-chain by the drawn committee, checked and minted', deposit: true },
  { title: 'a silent seat: the on-chain round leaves it out', deposit: true, silentRank: 1 },
  { title: 'a heartbeat, after the silent seat\'s credit is cancelled', deposit: false },
  { title: 'a signer away from the draw: later picks take the places it leaves', deposit: false, awaySigner: 1 },
];

/** The signer client stopped and started again, and the epoch after which it is. */
const RESTARTED = 0;
const RESTART_AFTER = 3n;

export type CreditEpoch = {
  epoch: number;
  title: string;
  status: 'complete' | 'failed';
  /** Zero when the epoch completed off-chain or failed as it opened. */
  round: number;
  heartbeat: boolean;
  batch: number[];
  committee: number[];
  removed: number[];
  /** The credits holding the epoch's places, best first, as "ranking:place". */
  places: string[];
  /** The signer client behind each place, by its number. */
  holders: number[];
  /** The draw's picks that could be checked in for, in order, each with its credit and the signer client that owns it. */
  picks: { pick: number; credit: string; holder: number }[];
  /** The credits that were checked in with, oldest first, and how many seconds after the draw's seed was stored. */
  checkIns: { credit: string; afterSec: number }[];
  /** Those of them that the epoch's opening cancelled, for a fault in the epoch before. */
  takenOut: string[];
};

export type CreditRunReport = {
  ceremony: Address;
  portal: Address;
  selection: Address;
  fromBlock: bigint;
  processes: string[];
  window: number;
  epochs: CreditEpoch[];
  deposits: Step4Deposit[];
  /** The draw of each epoch with places, rebuilt from the chain the way the depositor's tool rebuilds it. */
  drawsVerified: number[];
  /** The silent seat's credit, and whether a fault cancelled it. Absent when the plan has no silent seat. */
  silent?: { epoch: number; rank: number; credit: string; cancelled: boolean };
  /** Absent when the plan ends before the restart. */
  restart?: {
    role: string;
    /** Lists of keys the client's key file held when it started again. */
    listsKept: number;
    /** Places of later epochs the client signed for with a credit earned before it stopped. */
    signedWithEarlierCredit: string[];
  };
  gas: {
    reveal: bigint[];
    seed: bigint[];
    /** How many picks each call checked in for, and its gas. */
    checkIns: { picks: number; gas: bigint }[];
    opening: bigint[];
  };
  tokenSupply: bigint;
};

/** Confirmations the run's portal asks for before it mints. */
const MIN_CONFIRMATIONS = 1;
/** How often the run mines a regtest block, which makes none on its own. */
const REGTEST_BLOCK_MS = 5_000;
/** Seconds between blocks on the local EVM chain, so its clock moves as a public chain's does. */
const LOCAL_BLOCK_TIME_SEC = 1;
const MINERS = 3;
const POLL_MS = 500;
const TIMEOUT_MS = 1_200_000;

/** What a run takes besides its settings. */
export type CreditRunSetup = {
  /** Contracts deployed with credit before the run, which it uses in the place of stage 1's own. */
  deployed?: Deployment;
  plan?: CreditEpochPlan[];
};

/**
 * Deploys stage 1's contracts with credit on the local chain, or takes the contracts `setup`
 * names, and runs the plan with every party as its own process.
 */
export async function runCreditLocal(config: Config, log: (line: string) => void = () => {}, setup: CreditRunSetup = {}): Promise<CreditRunReport> {
  const anvil = await connectAnvil(config.evm);
  const deployed = setup.deployed;
  const evm: Evm = deployed ? { ...(await connectEvm({ url: config.evm.url, fromBlock: BigInt(deployed.fromBlock) })), testClient: anvil.testClient } : anvil;
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  let ceremony: CeremonyClient;
  let portal: PortalClient;
  if (deployed) {
    ceremony = await CeremonyClient.attach(evm, deployed.ceremony);
    portal = await PortalClient.attach(evm, deployed.portal);
  } else {
    const runConfig: Config = { ...config, selection: CREDIT_RUN_SELECTION };
    const deployer = evm.account(ROLES.funder);
    ceremony = await CeremonyClient.deploy(evm, deployer, runConfig);
    const operators = operatorAccounts(evm, config.operatorScripts.length).map((a) => a.address);
    portal = await PortalClient.deploy(evm, deployer, ceremony.address, evm.account(ROLES.headerRelayer).address, MIN_CONFIRMATIONS, operators, LOCAL_RESERVATION_TIME_SEC);
  }
  log(`Ceremony at ${ceremony.address}, selection at ${ceremony.selection.selection}, ${portal.stage === 1 ? 'STUB portal' : 'portal'} at ${portal.address}`);
  const plan = setup.plan ?? CREDIT_RUN_PLAN;

  const dir = mkdtempSync(join(tmpdir(), 'azad-credit-'));
  const deployment = join(dir, 'deployment.json');
  writeDeployment(deployment, deployed ?? { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: ceremony.address, portal: portal.address });

  const depositor = new DepositorClient({
    ceremony,
    portal,
    bitcoin: rt.node,
    network: config.network,
    depositor: new Depositor(depositorBitcoinKey(evm)),
    account: evm.account(ROLES.depositor),
    depositFeeSats: config.depositFeeSats,
    pollMs: POLL_MS,
    log: () => {},
  });
  const deposits = plan.filter((p) => p.deposit).length;
  const splitFee = 1_000n;
  await fundAddress(rt, depositor.address, BigInt(deposits) * (await depositor.coinCost()) + splitFee);
  const coins = await depositor.split(deposits, splitFee);
  await mineBlock(rt);

  await evm.testClient!.setIntervalMining({ interval: LOCAL_BLOCK_TIME_SEC });
  const blocks = setInterval(() => void mineBlock(rt).catch(() => {}), REGTEST_BLOCK_MS);
  const env: Record<string, string> = {
    AZAD_EVM_URL: config.evm.url,
    AZAD_DEPLOYMENT: deployment,
    AZAD_RPC_URL: config.rpc.url,
    AZAD_RPC_USER: config.rpc.user,
    AZAD_RPC_PASSWORD: config.rpc.password,
    AZAD_POLL_MS: String(POLL_MS),
    AZAD_DEPOSIT_FEE_SATS: config.depositFeeSats.toString(),
    // The chain makes a block every LOCAL_BLOCK_TIME_SEC, so a signer can time its first nonce post.
    AZAD_BLOCK_SECONDS: String(LOCAL_BLOCK_TIME_SEC),
  };
  try {
    return await runPlan({ evm, ceremony, portal, env, dir, coins, plan, log });
  } finally {
    clearInterval(blocks);
    await evm.testClient!.setAutomine(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runPlan(setup: {
  evm: Evm;
  ceremony: CeremonyClient;
  portal: PortalClient;
  env: Record<string, string>;
  dir: string;
  coins: { txid: string; vout: number }[];
  plan: CreditEpochPlan[];
  log: (line: string) => void;
}): Promise<CreditRunReport> {
  const { evm, ceremony, portal, dir, log } = setup;
  const selection = ceremony.selection;
  const processes = new Processes(log);
  const finished = new AbortController();
  const deadline = sleep(TIMEOUT_MS, undefined, { signal: finished.signal }).then(() => {
    throw new Error(`The run did not finish in ${TIMEOUT_MS / 1000} seconds`);
  });
  deadline.catch(() => {});
  const until = async (ready: () => Promise<boolean>): Promise<void> => {
    const poll = async (): Promise<void> => {
      while (!(await ready())) await sleep(POLL_MS);
    };
    await Promise.race([poll(), processes.failure, deadline]);
  };
  const isFinal = async (epoch: bigint): Promise<boolean> => {
    if ((await ceremony.ceremonyEpoch()) < epoch) return false;
    const { status } = await ceremony.stateOf(epoch);
    return status === Status.Complete || status === Status.Failed;
  };
  const keyFile = (miner: number): string => join(dir, `signer-${miner}-keys.json`);

  try {
    const planned = setup.plan.map((p, i) => ({ ...p, epoch: BigInt(i + 1) }));
    const silent = planned.flatMap((p) => (p.silentRank === undefined ? [] : [`${p.epoch}:${p.silentRank}`])).join(',');
    void processes.start('relay', 'relay', { AZAD_RELAY_PORT: '0' });
    const relay = await Promise.race([processes.event('relay', 'listening', 50), processes.failure, deadline]);
    const env = { ...setup.env, AZAD_RELAY_URL: String(relay.url) };
    const awayFrom = (miner: number): string => planned.flatMap((p) => (p.awaySigner === miner ? [p.epoch] : [])).join(',');
    const signerEnv = (miner: number): Record<string, string> => ({ ...env, AZAD_MINER: String(miner), AZAD_SILENT: silent, AZAD_AWAY: awayFrom(miner), AZAD_KEY_FILE: keyFile(miner) });
    for (let miner = 0; miner < MINERS; miner++) void processes.start(`signer-${miner}`, 'signer', signerEnv(miner));
    void processes.start('helper', 'helper', env);
    void processes.start('header-relayer', 'header-relayer', env);
    log(`Epochs 1 to ${planned.length} are planned. Relay at ${relay.url}.`);

    const depositors: { role: string; exit: Promise<number> }[] = [];
    let nextCoin = 0;
    let restarted = false;
    let listsKept = 0;
    for (const p of planned) {
      if (p.deposit) {
        // A batch is fixed when its epoch opens, so a request for an epoch is posted while the epoch before is open.
        await until(async () => (await ceremony.ceremonyEpoch()) >= p.epoch - 1n);
        const coin = setup.coins[nextCoin++]!;
        const role = `depositor-${p.epoch}`;
        depositors.push({ role, exit: processes.start(role, 'depositor', { ...env, AZAD_DEPOSIT_TOKEN: 'public', AZAD_DEPOSIT_COIN: `${coin.txid}:${coin.vout}` }, true) });
        await Promise.race([processes.event(role, 'request queued', POLL_MS), processes.failure, deadline]);
      }
      if (!restarted && p.epoch > RESTART_AFTER) {
        // Between ceremonies: the epoch it stops after is final, and the next has not opened yet.
        await until(() => isFinal(RESTART_AFTER));
        const role = `signer-${RESTARTED}`;
        await processes.stopOne(role);
        log(`Stopped ${role} after epoch ${RESTART_AFTER}; starting it again with its key file`);
        const before = processes.all(role, 'started').length;
        void processes.start(role, 'signer', signerEnv(RESTARTED));
        await until(async () => processes.all(role, 'started').length > before);
        listsKept = Number(processes.all(role, 'started').at(-1)!.listsKept);
        restarted = true;
      }
    }
    await until(() => isFinal(planned.at(-1)!.epoch));
    // The silent seat's credit is cancelled when the epoch after its own opens.
    const silentPlan = planned.find((p) => p.silentRank !== undefined);
    if (silentPlan) await until(async () => (await ceremony.ceremonyEpoch()) > silentPlan.epoch);
    await Promise.race([Promise.all(depositors.map((d) => d.exit)), processes.failure, deadline]);

    const miners = Array.from({ length: MINERS }, (_, miner) => evm.account(ROLES.firstMiner + miner).address.toLowerCase());
    const named = (credit: bigint): string => `${creditParts(credit).epoch}:${creditParts(credit).place}`;
    const timeOf = async (blockNumber: bigint): Promise<bigint> => (await evm.publicClient.getBlock({ blockNumber })).timestamp;
    /** What an epoch's draw picked, and who checked in for it and when. */
    const drawOf = async (epoch: bigint): Promise<Pick<CreditEpoch, 'picks' | 'checkIns' | 'takenOut'>> => {
      const seeded = await selection.drawSeeded(epoch);
      if (!seeded) return { picks: [], checkIns: [], takenOut: [] };
      // The opening that named the draw's seed block was the last to cancel a credit before the check-ins.
      const counted = countedPicks(picksOf(seeded.seed, epoch, await selection.drawRules()), await selection.cancelledBeforeOpening(epoch - 1n));
      const entries = await selection.entriesOf(counted.map((c) => c.credit), false);
      const seededAt = await timeOf(seeded.blockNumber);
      const checkIns = await selection.checkIns(epoch);
      const cancelled = await selection.cancelledBeforeOpening(epoch);
      return {
        picks: counted.map(({ pick, credit }, i) => ({ pick, credit: named(credit), holder: miners.indexOf(entries[i]!.miner.toLowerCase()) })),
        checkIns: await Promise.all(checkIns.map(async (c) => ({ credit: named(c.credit), afterSec: Number((await timeOf(c.blockNumber)) - seededAt) }))),
        takenOut: checkIns.filter((c) => cancelled.has(c.credit)).map((c) => named(c.credit)),
      };
    };
    const epochs: CreditEpoch[] = [];
    for (const p of planned) {
      const state = await ceremony.stateOf(p.epoch);
      const drawn = await selection.drawn(p.epoch);
      const credits = await selection.drawnCredits(p.epoch);
      epochs.push({
        epoch: Number(p.epoch),
        title: p.title,
        status: state.status === Status.Complete ? 'complete' : 'failed',
        round: state.round,
        heartbeat: state.batchCount === 0,
        batch: Array.from({ length: state.batchCount }, (_, q) => state.batchStart + q),
        committee: ranksOf(state.members),
        removed: ranksOf(state.removed),
        places: credits.map(named),
        holders: drawn.map((entry) => miners.indexOf(entry.miner.toLowerCase())),
        ...(await drawOf(p.epoch)),
      });
    }
    const window = await selection.creditWindow();
    const drawsVerified: number[] = [];
    for (const p of planned) {
      if ((await selection.drawnCredits(p.epoch)).length === 0) continue;
      await verifyDraw(selection, p.epoch);
      drawsVerified.push(Number(p.epoch));
    }

    const silentCredit = silentPlan ? (await selection.drawnCredits(silentPlan.epoch))[silentPlan.silentRank!]! : undefined;
    const signedWithEarlierCredit: string[] = [];
    for (const e of epochs) {
      if (BigInt(e.epoch) <= RESTART_AFTER || e.status !== 'complete') continue;
      const state = await ceremony.stateOf(BigInt(e.epoch));
      for (const rank of ranksOf(state.members)) {
        if (e.holders[rank] !== RESTARTED) continue;
        const [from] = e.places[rank]!.split(':');
        // A ranking finalized by the epoch the client stopped after was earned before it stopped.
        if (BigInt(from!) <= RESTART_AFTER) signedWithEarlierCredit.push(`epoch ${e.epoch} rank ${rank} credit ${e.places[rank]}`);
      }
    }

    const deposits = depositors.map(({ role }): Step4Deposit => {
      const done = processes.events.find((e) => e.role === role && e.event === 'deposit complete');
      if (!done) throw new Error(`The ${role} process ended without a deposit`);
      const result = done as unknown as Omit<Step4Deposit, 'requestId' | 'epoch' | 'mintedSats'> & Record<'requestId' | 'epoch' | 'mintedSats', string>;
      return { ...result, requestId: Number(result.requestId), epoch: Number(result.epoch), mintedSats: BigInt(result.mintedSats) };
    });

    return {
      ceremony: ceremony.address,
      portal: portal.address,
      selection: selection.selection,
      fromBlock: evm.fromBlock,
      processes: processes.roles,
      window,
      epochs,
      deposits,
      drawsVerified,
      silent:
        silentPlan && silentCredit !== undefined
          ? {
              epoch: Number(silentPlan.epoch),
              rank: silentPlan.silentRank!,
              credit: named(silentCredit),
              cancelled: await selection.creditCancelled(silentCredit),
            }
          : undefined,
      restart: restarted ? { role: `signer-${RESTARTED}`, listsKept, signedWithEarlierCredit } : undefined,
      gas: await runGas(evm, ceremony),
      tokenSupply: await portal.totalSupply(),
    };
  } finally {
    finished.abort();
    await processes.stop();
  }
}

/**
 * The gas the run's own transactions used, read from their receipts: each reveal that entered a
 * ranking, each header post that stored a draw's seed, each call that checked in with the number of
 * its picks, and each opening.
 */
async function runGas(evm: Evm, ceremony: CeremonyClient): Promise<CreditRunReport['gas']> {
  const selectionAbi = loadArtifact('Selection').abi;
  const ceremonyAbi = loadArtifact('Ceremony').abi;
  const gasOf = async (hash: Hex): Promise<bigint> => (await evm.publicClient.getTransactionReceipt({ hash })).gasUsed;
  const hashesOf = (abi: typeof selectionAbi, logs: Awaited<ReturnType<Evm['logs']>>, eventName: string): Hex[] => [
    ...new Set((parseEventLogs({ abi, logs, eventName }) as { transactionHash: Hex }[]).map((l) => l.transactionHash)),
  ];
  const selectionLogs = await evm.logs(ceremony.selection.selection);
  const ceremonyLogs = await evm.logs(ceremony.address);
  const reveal = await Promise.all(hashesOf(selectionAbi, selectionLogs, 'SolutionRanked').map(gasOf));
  const seed = await Promise.all(hashesOf(selectionAbi, selectionLogs, 'DrawSeeded').map(gasOf));
  const opening = await Promise.all(hashesOf(ceremonyAbi, ceremonyLogs, 'EpochOpened').map(gasOf));
  const checkIns = await Promise.all(
    hashesOf(selectionAbi, selectionLogs, 'CheckedIn').map(async (hash) => {
      const tx = await evm.publicClient.getTransaction({ hash });
      const { args } = decodeFunctionData({ abi: selectionAbi, data: tx.input });
      return { picks: (args![1] as readonly unknown[]).length, gas: await gasOf(hash) };
    }),
  );
  return { reveal, seed, checkIns, opening };
}
