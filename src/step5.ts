// Build step 5, end to end (SPEC.md section 7.2): the two operator cases of section 5.7, on
// real clocks, with every party as its own process.
//
//   1. Two deposits are signed for, confirmed and minted.
//   2. An operator goes offline: operator 0 reserves the first withdrawal and goes silent. Its
//      reservation runs out, the portal blocks it from that withdrawal, and operator 1 serves
//      the withdrawal instead and is repaid from a deposit.
//   3. An operator claims without paying: operator 2 claims both deposits on Bitcoin, having
//      paid nothing. The STUB verifier cancels both claims, and operator 1, which pays a second
//      withdrawal, is repaid from the deposits operator 2 tried to take.
//
// The harness starts the relay, the signer clients, the helper, the STUB header relayer and
// the STUB verifier, one depositor process for each deposit, the three STUB operators, and one
// withdrawer process for each withdrawal. It moves no clock. What differs between a local run
// and the testnet run is in the setup: who deploys, and where blocks and coins come from.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWalletClient, http, parseEther, type Address } from 'viem';
import { findBlockOf } from './bitcoinProof.ts';
import { CeremonyClient } from './ceremonyClient.ts';
import { DepositorClient } from './clients/depositorClient.ts';
import { LOCAL_RESERVATION_TIME_SEC, stubOperatorSecret, type Config } from './config.ts';
import { Depositor } from './depositor.ts';
import { connectAnvil, type Evm } from './evm.ts';
import { depositorBitcoinKey, operatorAccounts, ROLES, writeDeployment } from './network.ts';
import { OperatorWallet } from './operatorWallet.ts';
import { PortalClient, WithdrawalStatus } from './portalClient.ts';
import { Processes, type ClientEvent } from './processes.ts';
import { fundAddress, mine as mineBlock, prepareRegtest } from './regtest.ts';
import { BitcoinRpc } from './rpc.ts';
import type { Step4Deposit } from './step4.ts';

/** The roles of the three STUB operators in the plan. */
export const STEP5_OPERATORS = {
  /** Reserves the first withdrawal, then goes silent. */
  offline: 0,
  /** Serves both withdrawals and is repaid twice. */
  honest: 1,
  /** Claims every deposit without paying for any. */
  claimsWithoutPaying: 2,
} as const;

/** Deposits the plan makes, and so withdrawals. */
export const STEP5_DEPOSITS = 2;

export type Step5Setup = {
  evm: Evm;
  ceremony: CeremonyClient;
  portal: PortalClient;
  /** A Bitcoin node of the network the run is on, for the report's own checks. */
  bitcoin: BitcoinRpc;
  /** The settings every client process is started with, as network.ts names them. */
  clientEnv: Record<string, string>;
  /** Where signer client `miner` keeps its signing keys through a restart (AZAD_KEY_FILE). Unset leaves AZAD_KEY_FILE as `clientEnv` and this process's environment have it. */
  keyFile?: (miner: number) => string;
  /** How many signer clients to start. Each is one miner address. */
  miners: number;
  /** One coin of the depositor's wallet for each deposit. */
  coins: { txid: string; vout: number }[];
  /** How often the harness looks at the chains, in milliseconds. */
  pollMs: number;
  /** The longest the whole run may take, in milliseconds. */
  timeoutMs: number;
  log: (line: string) => void;
};

export type Step5Withdrawal = {
  withdrawalId: number;
  operator: number;
  paymentTxid: string;
  receivedSats: bigint;
  feeSats: bigint;
  /** The operators the portal blocked from it because their reservation ran out. */
  blocked: number[];
};

/** A payout or a cancel, as its process reported it and the report's own Bitcoin node found it. */
export type Step5Settlement = { operator: number; requestId: number; depositTxid: string; txid: string; blockHash: string };

export type Step5Report = {
  ceremony: Address;
  portal: Address;
  processes: string[];
  deposits: Step4Deposit[];
  withdrawals: Step5Withdrawal[];
  /** The payouts that repaid an operator. */
  repaid: Step5Settlement[];
  /** The cancels of claims the portal held no match for. */
  cancelled: Step5Settlement[];
  /** What each operator's payout attempt after a cancel ran into. */
  refusedPayouts: { operator: number; requestId: number; reason: string }[];
  /** The test token left, in satoshis: what was minted less what withdrawals burned. */
  tokenSupply: bigint;
};

/** Runs the plan with the processes of `setup` and reports what the chains show. */
export async function runStep5(setup: Step5Setup): Promise<Step5Report> {
  const { ceremony, portal, bitcoin, log, pollMs } = setup;
  if (setup.coins.length < STEP5_DEPOSITS) throw new Error(`The run needs ${STEP5_DEPOSITS} coins in the depositor's wallet`);
  const processes = new Processes(log);
  const finished = new AbortController();
  const deadline = sleep(setup.timeoutMs, undefined, { signal: finished.signal }).then(() => {
    throw new Error(`The run did not finish in ${Math.round(setup.timeoutMs / 1000)} seconds`);
  });
  deadline.catch(() => {});
  const race = <T>(waiting: Promise<T>): Promise<T> => Promise.race([waiting, processes.failure, deadline]);
  /** Waits for `count` events of a kind from one process. */
  const events = async (role: string, name: string, count: number): Promise<ClientEvent[]> =>
    race(
      (async () => {
        while (processes.all(role, name).length < count) await sleep(pollMs);
        return processes.all(role, name).slice(0, count);
      })(),
    );
  const operator = (index: number): string => `operator-${index}`;
  // Everything the report looks for on Bitcoin confirms after the run starts.
  const startHeight = await bitcoin.call<number>('getblockcount');

  try {
    void processes.start('relay', 'relay', { AZAD_RELAY_PORT: '0' });
    const relay = await race(processes.event('relay', 'listening', 50));
    const env = { ...setup.clientEnv, AZAD_RELAY_URL: String(relay.url) };
    for (let miner = 0; miner < setup.miners; miner++) {
      const keyFile: Record<string, string> = setup.keyFile ? { AZAD_KEY_FILE: setup.keyFile(miner) } : {};
      void processes.start(`signer-${miner}`, 'signer', { ...env, ...keyFile, AZAD_MINER: String(miner) });
    }
    void processes.start('helper', 'helper', env);
    void processes.start('header-relayer', 'header-relayer', env);
    void processes.start('verifier', 'verifier', env);

    // 1. Two deposits, minted.
    const depositors: { role: string; exit: Promise<number> }[] = [];
    for (let d = 0; d < STEP5_DEPOSITS; d++) {
      const coin = setup.coins[d]!;
      const role = `depositor-${d}`;
      depositors.push({ role, exit: processes.start(role, 'depositor', { ...env, AZAD_DEPOSIT_TOKEN: 'public', AZAD_DEPOSIT_COIN: `${coin.txid}:${coin.vout}` }, true) });
      // One account sends both requests, so the second waits for the first to land.
      await race(processes.event(role, 'request queued', pollMs));
    }
    await race(Promise.all(depositors.map((d) => d.exit)));
    const deposits = depositors.map(({ role }) => depositResult(processes, role));
    log(`Both deposits minted: requests ${deposits.map((d) => d.requestId).join(' and ')}.`);

    // 2 and 3. Operator 2 claims what it sees. Operator 0 takes the first withdrawal and goes
    //    silent, and only then does operator 1 come online, so the first withdrawal is
    //    operator 0's to let run out.
    void processes.start(operator(STEP5_OPERATORS.claimsWithoutPaying), 'operator', { ...env, AZAD_OPERATOR: String(STEP5_OPERATORS.claimsWithoutPaying), AZAD_OPERATOR_FAULT: 'claim-without-paying' });
    void processes.start(operator(STEP5_OPERATORS.offline), 'operator', { ...env, AZAD_OPERATOR: String(STEP5_OPERATORS.offline), AZAD_OPERATOR_FAULT: 'offline-after-reserve' });
    const withdrawers = [{ role: 'withdrawer-0', exit: processes.start('withdrawer-0', 'withdrawer', { ...env, AZAD_WITHDRAWAL_TOKEN: 'public' }, true) }];
    await race(processes.event(operator(STEP5_OPERATORS.offline), 'offline', pollMs));
    void processes.start(operator(STEP5_OPERATORS.honest), 'operator', { ...env, AZAD_OPERATOR: String(STEP5_OPERATORS.honest) });
    withdrawers.push({ role: 'withdrawer-1', exit: processes.start('withdrawer-1', 'withdrawer', { ...env, AZAD_WITHDRAWAL_TOKEN: 'public' }, true) });

    await race(Promise.all(withdrawers.map((w) => w.exit)));
    const repaidEvents = await events(operator(STEP5_OPERATORS.honest), 'repaid', STEP5_DEPOSITS);
    const cancelEvents = await events('verifier', 'claim cancelled', STEP5_DEPOSITS);
    const refusedEvents = await events(operator(STEP5_OPERATORS.claimsWithoutPaying), 'claim cancelled', STEP5_DEPOSITS);

    // The report checks the payouts and cancels on its own Bitcoin node.
    const settled = async (e: ClientEvent, operatorIndex: number, key: 'payoutTxid' | 'cancelTxid'): Promise<Step5Settlement> => {
      const txid = String(e[key]);
      const block = await race(
        (async () => {
          for (;;) {
            const found = await findBlockOf(bitcoin, txid, startHeight);
            if (found) return found;
            await sleep(pollMs);
          }
        })(),
      );
      return { operator: operatorIndex, requestId: Number(e.requestId), depositTxid: String(e.depositTxid), txid, blockHash: block.hash };
    };
    const repaid = await Promise.all(repaidEvents.map((e) => settled(e, STEP5_OPERATORS.honest, 'payoutTxid')));
    const cancelled = await Promise.all(cancelEvents.map((e) => settled(e, Number(e.operator), 'cancelTxid')));

    const withdrawals: Step5Withdrawal[] = [];
    for (const { role } of withdrawers) {
      const done = processes.all(role, 'withdrawal complete')[0];
      if (!done) throw new Error(`The ${role} process ended without a withdrawal`);
      const id = BigInt(String(done.withdrawalId));
      const w = await portal.withdrawal(id);
      if (w.status !== WithdrawalStatus.Paid) throw new Error(`Withdrawal ${id} is not paid on the portal`);
      withdrawals.push({
        withdrawalId: Number(id),
        operator: Number(done.operator),
        paymentTxid: String(done.paymentTxid),
        receivedSats: BigInt(String(done.receivedSats)),
        feeSats: BigInt(String(done.feeSats)),
        blocked: bitsOf(w.blocked),
      });
    }
    return {
      ceremony: ceremony.address,
      portal: portal.address,
      processes: processes.roles,
      deposits,
      withdrawals,
      repaid,
      cancelled,
      refusedPayouts: refusedEvents.map((e) => ({ operator: STEP5_OPERATORS.claimsWithoutPaying, requestId: Number(e.requestId), reason: String(e.payoutRefused) })),
      tokenSupply: await portal.totalSupply(),
    };
  } finally {
    finished.abort();
    processes.stop();
  }
}

/** What a run shows, one line per outcome. */
export function step5Summary(report: Step5Report): string[] {
  const lines: string[] = [];
  for (const d of report.deposits) lines.push(`Request ${d.requestId}: deposit ${d.depositTxid} confirmed, ${d.mintedSats} sats of the test token minted`);
  for (const w of report.withdrawals) {
    const blocked = w.blocked.length > 0 ? `, after operator ${w.blocked.join(', ')} let its reservation run out` : '';
    lines.push(`Withdrawal ${w.withdrawalId}: paid by operator ${w.operator} in ${w.paymentTxid}, ${w.receivedSats} sats received, ${w.feeSats} kept as the fee${blocked}`);
  }
  for (const c of report.cancelled) lines.push(`Request ${c.requestId}: operator ${c.operator}'s claim, which the portal held no match for, cancelled by ${c.txid}`);
  for (const r of report.refusedPayouts) lines.push(`Request ${r.requestId}: operator ${r.operator}'s payout refused: ${r.reason}`);
  for (const r of report.repaid) lines.push(`Request ${r.requestId}: operator ${r.operator} repaid by payout ${r.txid}`);
  lines.push(`Test token left: ${report.tokenSupply} sats`);
  return lines;
}

function depositResult(processes: Processes, role: string): Step4Deposit {
  const done = processes.all(role, 'deposit complete')[0];
  if (!done) throw new Error(`The ${role} process ended without a deposit`);
  const result = done as unknown as Omit<Step4Deposit, 'requestId' | 'epoch' | 'mintedSats'> & Record<'requestId' | 'epoch' | 'mintedSats', string>;
  return { ...result, requestId: Number(result.requestId), epoch: Number(result.epoch), mintedSats: BigInt(result.mintedSats) };
}

function bitsOf(set: bigint): number[] {
  const bits: number[] = [];
  for (let bit = 0; set >> BigInt(bit) !== 0n; bit++) if ((set >> BigInt(bit)) & 1n) bits.push(bit);
  return bits;
}

/** Confirmations the local run's portal asks for before a deposit or a payment counts. */
const MIN_CONFIRMATIONS = 1;
/** How often the local run mines a regtest block, which makes none on its own. */
const REGTEST_BLOCK_MS = 5_000;
/** Seconds between blocks on the local EVM chain, so its clock moves the way a public chain's does. */
const LOCAL_BLOCK_TIME_SEC = 1;
/** Signer clients in the local run. */
const LOCAL_MINERS = 3;
/**
 * What each operator's Bitcoin wallet is given in the local run: two coins that each pay a
 * withdrawal, and two small ones for the fees of its claims.
 */
const OPERATOR_COINS_SATS = [1_010_000n, 1_010_000n, 20_000n, 20_000n];
/** The ETH each operator account is given on the local chain, which funds only its first ten accounts. */
const OPERATOR_ETH = '1';

/**
 * The run on Bitcoin regtest and a local Anvil chain. It deploys the contracts, gives the
 * depositor and the operators their coins, makes both chains produce blocks on a timer, and
 * then runs the plan.
 */
export async function runStep5Local(config: Config, log: (line: string) => void = () => {}): Promise<Step5Report> {
  const evm = await connectAnvil(config.evm);
  const rt = await prepareRegtest(new BitcoinRpc(config.rpc));
  const deployer = evm.account(ROLES.funder);
  const operators = operatorAccounts(evm, config.operatorScripts.length);
  const ceremony = await CeremonyClient.deploy(evm, deployer, config);
  const portal = await PortalClient.deploy(
    evm,
    deployer,
    ceremony.address,
    evm.account(ROLES.headerRelayer).address,
    MIN_CONFIRMATIONS,
    operators.map((a) => a.address),
    LOCAL_RESERVATION_TIME_SEC,
  );
  log(`Ceremony contract at ${ceremony.address}, STUB portal at ${portal.address}`);

  const dir = mkdtempSync(join(tmpdir(), 'azad-step5-'));
  const deployment = join(dir, 'deployment.json');
  writeDeployment(deployment, { network: 'anvil', chainId: evm.chain.id, fromBlock: Number(evm.fromBlock), ceremony: ceremony.address, portal: portal.address });

  // The operators' accounts pay for their own calls, and their wallets for their own payments.
  const funder = createWalletClient({ account: deployer, chain: evm.chain, transport: http(evm.url) });
  for (const account of operators) {
    const hash = await funder.sendTransaction({ to: account.address, value: parseEther(OPERATOR_ETH) });
    await evm.publicClient.waitForTransactionReceipt({ hash });
  }
  for (let i = 0; i < operators.length; i++) {
    const wallet = new OperatorWallet(stubOperatorSecret(i), config.network);
    for (const sats of OPERATOR_COINS_SATS) await fundAddress(rt, wallet.address, sats);
  }

  // The depositor's wallet gets one coin, as from a faucet, and its tool splits it.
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
  const splitFee = 1_000n;
  await fundAddress(rt, depositor.address, BigInt(STEP5_DEPOSITS) * (await depositor.coinCost()) + splitFee);
  const coins = await depositor.split(STEP5_DEPOSITS, splitFee);
  await mineBlock(rt);

  await evm.testClient!.setIntervalMining({ interval: LOCAL_BLOCK_TIME_SEC });
  const blocks = setInterval(() => void mineBlock(rt).catch(() => {}), REGTEST_BLOCK_MS);
  try {
    return await runStep5({
      evm,
      ceremony,
      portal,
      bitcoin: rt.node,
      clientEnv: {
        AZAD_EVM_URL: config.evm.url,
        AZAD_DEPLOYMENT: deployment,
        AZAD_RPC_URL: config.rpc.url,
        AZAD_RPC_USER: config.rpc.user,
        AZAD_RPC_PASSWORD: config.rpc.password,
        AZAD_POLL_MS: '500',
        AZAD_DEPOSIT_FEE_SATS: config.depositFeeSats.toString(),
        AZAD_STATE_DIR: join(dir, 'state'),
        // The chain makes a block every LOCAL_BLOCK_TIME_SEC, so a signer can time its first nonce post.
        AZAD_BLOCK_SECONDS: String(LOCAL_BLOCK_TIME_SEC),
      },
      miners: LOCAL_MINERS,
      coins,
      pollMs: 500,
      timeoutMs: 900_000,
      log,
    });
  } finally {
    clearInterval(blocks);
    await evm.testClient!.setAutomine(true);
    rmSync(dir, { recursive: true, force: true });
  }
}
