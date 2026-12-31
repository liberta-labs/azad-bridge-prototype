// Build step 4, end to end (SPEC.md section 7.1): three epochs on real clocks, with every
// party running as its own process. Each epoch's committee is drawn from the credit of the
// rankings before it, so the three come after the first credit window, which takes no deposits:
// its first epoch has no draw and fails as it opens, and the others sign heartbeats.
//
//   1. One deposit. The seats sign off-chain, the depositor checks the result and sends the
//      coin, a STUB relayer vouches for its Bitcoin block, and the portal mints the test token.
//   2. One deposit, and a seat that goes silent. The off-chain attempt stalls, the on-chain
//      round leaves the silent seat out and seats a standby, and the deposit goes to the
//      new committee's key.
//   3. An empty batch: the seats sign a heartbeat off-chain.
//
// The harness starts the relay, the signer clients, the helper and the STUB header relayer,
// and one depositor process for each deposit. It moves no clock: every client waits out the
// real deadlines. The plan is the same on a local chain and on Hoodi with signet. What
// differs is in the setup: who deploys, and where blocks and coins come from.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Address } from 'viem';
import { startBeaconStandIn } from './beaconStandIn.ts';
import { CeremonyClient, ranksOf, Status } from './ceremonyClient.ts';
import { DepositorClient, type DepositResult } from './clients/depositorClient.ts';
import { LOCAL_RESERVATION_TIME_SEC, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { connectAnvil, connectEvm, type Evm } from './evm.ts';
import { depositorBitcoinKey, operatorAccounts, ROLES, writeDeployment, type Deployment } from './network.ts';
import { PortalClient } from './portalClient.ts';
import { Processes } from './processes.ts';
import { fundAddress, mine as mineBlock, prepareRegtest } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';

/** What one planned epoch shows. */
export type Step4EpochPlan = {
  title: string;
  /** Whether a deposit request is queued for the epoch. */
  deposit: boolean;
  /** Fault injection: the rank whose signer takes no part in the epoch. */
  silentRank?: number;
  /** Fault injection: the rank whose signer signs the batch and keeps back the committee's word for it. */
  wordlessRank?: number;
};

export const STEP4_PLAN: Step4EpochPlan[] = [
  { title: 'one deposit, signed off-chain, confirmed and minted', deposit: true },
  { title: 'a silent seat: the on-chain round seats a standby', deposit: true, silentRank: 1 },
  { title: 'empty batch, heartbeat signed off-chain', deposit: false },
];

export type Step4Setup = {
  evm: Evm;
  ceremony: CeremonyClient;
  portal: PortalClient;
  /** The settings every client process is started with, as network.ts names them. */
  clientEnv: Record<string, string>;
  /** Where signer client `miner` keeps its signing keys through a restart (AZAD_KEY_FILE). Unset leaves AZAD_KEY_FILE as `clientEnv` and this process's environment have it. */
  keyFile?: (miner: number) => string;
  /** How many signer clients to start. Each is one miner address. */
  miners: number;
  /** One coin of the depositor's wallet for each planned deposit. */
  coins: { txid: string; vout: number }[];
  /** How often the harness looks at the chain, in milliseconds. */
  pollMs: number;
  /** The longest the whole run may take, in milliseconds. */
  timeoutMs: number;
  log: (line: string) => void;
};

export type Step4Epoch = {
  epoch: number;
  title: string;
  completed: boolean;
  /** Zero when the final signatures came from the off-chain attempt alone. */
  round: number;
  heartbeat: boolean;
  /** The ids of the requests in the epoch's batch. */
  batch: number[];
  /** How many places the epoch's draw holds. */
  places: number;
  committee: number[];
  removed: number[];
  /** How many nonce and partial-signature posts the epoch put on the chain. */
  noncePosts: number;
  partialPosts: number;
  /** Ranks asked for nonces in the epoch's on-chain rounds. */
  called: number[];
};

/** A deposit as the depositor process reported it. Numbers that do not fit a JSON number are strings. */
export type Step4Deposit = Omit<DepositResult, 'requestId' | 'epoch' | 'mintedSats'> & { requestId: number; epoch: number; mintedSats: bigint };

export type Step4Report = {
  ceremony: Address;
  portal: Address;
  /** The processes the run started, by role. */
  processes: string[];
  /** The epochs of the first credit window this run's clients mined for, which take no deposits. */
  leading: Step4Epoch[];
  epochs: Step4Epoch[];
  deposits: Step4Deposit[];
  /** Everything the STUB portal has minted, in satoshis of the test token. */
  tokenSupply: bigint;
  /** STUB tAZAD, in its smallest units, earned by the miners' addresses, and by the helper for its calls: none. */
  minerRewards: bigint;
  callerRewards: bigint;
  /** The epochs whose records the helper's second check found right. Stage 1 has none. */
  recordsChecked: number[];
  /** In a local run, how many times its processes asked the stand-in beacon node for a blob. */
  beaconBlobReads?: number;
};

/** Runs the planned epochs with the processes of `setup` and reports what the chain shows. */
export async function runStep4(setup: Step4Setup, plan: Step4EpochPlan[] = STEP4_PLAN): Promise<Step4Report> {
  const { evm, ceremony, portal, log, pollMs } = setup;
  const selection = ceremony.selection;
  if (setup.coins.length < plan.filter((p) => p.deposit).length) throw new Error('The run needs one coin for each planned deposit');

  const processes = new Processes(log);
  const finished = new AbortController();
  const deadline = sleep(setup.timeoutMs, undefined, { signal: finished.signal }).then(() => {
    throw new Error(`The run did not finish in ${Math.round(setup.timeoutMs / 1000)} seconds`);
  });
  deadline.catch(() => {});
  /** Waits for something on the chain, unless a process dies or the time runs out first. */
  const until = async (ready: () => Promise<boolean>): Promise<void> => {
    const poll = async (): Promise<void> => {
      while (!(await ready())) await sleep(pollMs);
    };
    await Promise.race([poll(), processes.failure, deadline]);
  };

  try {
    // A deployment that was started before has rankings mined by earlier clients, whose keys this
    // run's may not hold. The plan begins at the first draw from rankings this run's clients mine
    // alone: a credit window after the first of them.
    const mined = (await ceremony.started()) ? (await selection.miningEpoch()) + 1n : 1n;
    const first = mined + BigInt(await selection.creditWindow());
    const planned = plan.map((p, i) => ({ ...p, epoch: first + BigInt(i) }));
    const silent = planned.flatMap((p) => (p.silentRank === undefined ? [] : [`${p.epoch}:${p.silentRank}`])).join(',');
    const wordless = planned.flatMap((p) => (p.wordlessRank === undefined ? [] : [`${p.epoch}:${p.wordlessRank}`])).join(',');

    void processes.start('relay', 'relay', { AZAD_RELAY_PORT: '0' });
    const relay = await Promise.race([processes.event('relay', 'listening', 50), processes.failure, deadline]);
    const env = { ...setup.clientEnv, AZAD_RELAY_URL: String(relay.url) };
    for (let miner = 0; miner < setup.miners; miner++) {
      const keyFile: Record<string, string> = setup.keyFile ? { AZAD_KEY_FILE: setup.keyFile(miner) } : {};
      void processes.start(`signer-${miner}`, 'signer', { ...env, ...keyFile, AZAD_MINER: String(miner), AZAD_SILENT: silent, AZAD_WORDLESS: wordless });
    }
    void processes.start('helper', 'helper', env);
    void processes.start('header-relayer', 'header-relayer', env);
    log(`Epochs ${planned[0]!.epoch} to ${planned.at(-1)!.epoch} are planned, after the credit window from epoch ${mined}. Relay at ${relay.url}.`);

    const depositors: { role: string; exit: Promise<number> }[] = [];
    let nextCoin = 0;
    for (const p of planned) {
      if (!p.deposit) continue;
      // A batch is fixed when its epoch opens, so a request for an epoch is posted while the epoch before is open.
      await until(async () => (await ceremony.ceremonyEpoch()) >= p.epoch - 1n);
      const coin = setup.coins[nextCoin++]!;
      const role = `depositor-${p.epoch}`;
      depositors.push({ role, exit: processes.start(role, 'depositor', { ...env, AZAD_DEPOSIT_TOKEN: 'public', AZAD_DEPOSIT_COIN: `${coin.txid}:${coin.vout}` }, true) });
      await Promise.race([processes.event(role, 'request queued', pollMs), processes.failure, deadline]);
    }

    const last = planned.at(-1)!.epoch;
    const isFinal = async (epoch: bigint): Promise<boolean> => {
      if ((await ceremony.ceremonyEpoch()) < epoch) return false;
      const { status } = await ceremony.stateOf(epoch);
      return status === Status.Complete || status === Status.Failed;
    };
    await until(() => isFinal(last));
    await Promise.race([Promise.all(depositors.map((d) => d.exit)), processes.failure, deadline]);

    const report = async (p: { epoch: bigint; title: string }): Promise<Step4Epoch> => {
      const state = await ceremony.stateOf(p.epoch);
      const completed = state.status === Status.Complete;
      // The helper claims a completed epoch's rewards for the addresses that earned them.
      if (completed) await until(async () => (await ceremony.rewardOf(p.epoch, ranksOf(state.members)[0]!)).claimed);
      return {
        epoch: Number(p.epoch),
        title: p.title,
        completed,
        round: state.round,
        heartbeat: state.batchCount === 0,
        batch: Array.from({ length: state.batchCount }, (_, q) => state.batchStart + q),
        places: (await selection.drawnCredits(p.epoch)).length,
        committee: ranksOf(state.members),
        removed: ranksOf(state.removed),
        noncePosts: (await ceremony.noncePosts(p.epoch)).length,
        partialPosts: (await ceremony.partialPosts(p.epoch)).length,
        called: ranksOf(state.called),
      };
    };
    const leading: Step4Epoch[] = [];
    for (let epoch = mined; epoch < first; epoch++) {
      leading.push(await report({ epoch, title: epoch === 1n ? 'no draw yet: fails as it opens' : 'first window: a heartbeat, no deposit taken' }));
    }
    const epochs: Step4Epoch[] = [];
    for (const p of planned) epochs.push(await report(p));

    const deposits = depositors.map(({ role }): Step4Deposit => {
      const done = processes.events.find((e) => e.role === role && e.event === 'deposit complete');
      if (!done) throw new Error(`The ${role} process ended without a deposit`);
      const result = done as unknown as Omit<Step4Deposit, 'requestId' | 'epoch' | 'mintedSats'> & Record<'requestId' | 'epoch' | 'mintedSats', string>;
      return { ...result, requestId: Number(result.requestId), epoch: Number(result.epoch), mintedSats: BigInt(result.mintedSats) };
    });

    let minerRewards = 0n;
    for (let miner = 0; miner < setup.miners; miner++) minerRewards += await ceremony.earned(evm.account(ROLES.firstMiner + miner).address);
    return {
      ceremony: ceremony.address,
      portal: portal.address,
      processes: processes.roles,
      leading,
      epochs,
      deposits,
      tokenSupply: await portal.totalSupply(),
      minerRewards,
      callerRewards: await ceremony.earned(evm.account(ROLES.helper).address),
      recordsChecked: processes.events.filter((e) => e.role === 'helper' && e.event === 'records checked').map((e) => Number(e.epoch)),
    };
  } finally {
    finished.abort();
    processes.stop();
  }
}

/** Confirmations the local run's portal asks for before it mints (SPEC.md section 7.1). */
const MIN_CONFIRMATIONS = 1;
/** How often the local run mines a regtest block, which makes none on its own. */
const REGTEST_BLOCK_MS = 5_000;
/** Seconds between blocks on the local EVM chain, so its clock moves the way a public chain's does. */
const LOCAL_BLOCK_TIME_SEC = 1;
/** Signer clients in the local run. */
const LOCAL_MINERS = 3;

/**
 * The run on Bitcoin regtest and a local Anvil chain. It deploys the contracts, sends the
 * depositor one coin and has the depositor tool split it, makes both chains produce blocks
 * on a timer, and then runs the plan. Its processes read the chain's blobs as on a public network,
 * from a beacon node's API, which a stand-in in front of the chain answers (src/beaconStandIn.ts).
 *
 * With `deployed`, it runs against contracts that are already there, such as the ones
 * "make deploy-anvil" deployed, and `config` only says where the nodes are.
 */
export async function runStep4Local(
  config: Config,
  log: (line: string) => void = () => {},
  deployed?: Deployment,
  plan: Step4EpochPlan[] = STEP4_PLAN,
): Promise<Step4Report> {
  const anvil = await connectAnvil(config.evm);
  const evm: Evm = deployed ? { ...(await connectEvm({ url: config.evm.url, fromBlock: BigInt(deployed.fromBlock) })), testClient: anvil.testClient } : anvil;
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  let ceremony: CeremonyClient;
  let portal: PortalClient;
  if (deployed) {
    ceremony = await CeremonyClient.attach(evm, deployed.ceremony);
    portal = await PortalClient.attach(evm, deployed.portal);
  } else {
    const deployer = evm.account(ROLES.funder);
    ceremony = await CeremonyClient.deploy(evm, deployer, config);
    const operators = operatorAccounts(evm, config.operatorScripts.length).map((a) => a.address);
    portal = await PortalClient.deploy(evm, deployer, ceremony.address, evm.account(ROLES.headerRelayer).address, MIN_CONFIRMATIONS, operators, LOCAL_RESERVATION_TIME_SEC);
  }
  log(`Ceremony contract at ${ceremony.address}, ${portal.stage === 1 ? 'STUB portal' : 'portal'} at ${portal.address}`);

  const dir = mkdtempSync(join(tmpdir(), 'azad-step4-'));
  const deployment = join(dir, 'deployment.json');
  writeDeployment(deployment, deployed ?? { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: ceremony.address, portal: portal.address });

  // The depositor's wallet gets one coin, as from a faucet, and its tool splits it: one coin for each deposit.
  const depositor = new DepositorClient({
    ceremony,
    portal,
    bitcoin: rt.node,
    network: config.network,
    depositor: new Depositor(depositorBitcoinKey(evm)),
    account: evm.account(ROLES.depositor),
    depositFeeSats: config.depositFeeSats,
    pollMs: 500,
    log: () => {},
  });
  const deposits = plan.filter((p) => p.deposit).length;
  const splitFee = 1_000n;
  await fundAddress(rt, depositor.address, BigInt(deposits) * (await depositor.coinCost()) + splitFee);
  const coins = await depositor.split(deposits, splitFee);
  await mineBlock(rt);

  await evm.testClient!.setIntervalMining({ interval: LOCAL_BLOCK_TIME_SEC });
  const blocks = setInterval(() => void mineBlock(rt).catch(() => {}), REGTEST_BLOCK_MS);
  const beacon = await startBeaconStandIn(config.evm.url);
  try {
    const report = await runStep4(
      {
        evm,
        ceremony,
        portal,
        clientEnv: {
          AZAD_EVM_URL: config.evm.url,
          AZAD_BEACON_URL: beacon.url,
          AZAD_DEPLOYMENT: deployment,
          AZAD_RPC_URL: config.rpc.url,
          AZAD_RPC_USER: config.rpc.user,
          AZAD_RPC_PASSWORD: config.rpc.password,
          AZAD_POLL_MS: '500',
          AZAD_DEPOSIT_FEE_SATS: config.depositFeeSats.toString(),
          // The chain makes a block every LOCAL_BLOCK_TIME_SEC, so a signer can time its first nonce post.
          AZAD_BLOCK_SECONDS: String(LOCAL_BLOCK_TIME_SEC),
        },
        miners: LOCAL_MINERS,
        coins,
        pollMs: 500,
        timeoutMs: 900_000,
        log,
      },
      plan,
    );
    return { ...report, beaconBlobReads: beacon.requests.filter((path) => path.startsWith('/eth/v1/beacon/blobs/')).length };
  } finally {
    clearInterval(blocks);
    await beacon.close();
    await evm.testClient!.setAutomine(true);
    rmSync(dir, { recursive: true, force: true });
  }
}
