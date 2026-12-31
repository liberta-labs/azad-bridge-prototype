// Stage 2 build order step 7a on Sepolia or Hoodi (SPEC.md section 12): the run of src/stage2Step7a.ts
// on the chain's own clock and blocks, with contracts of its own. One epoch is mined with the four
// cases in it, then signed, and every place is paid.
//
//   npm run testnet:step7a -- status   show the run's accounts and the ETH each holds
//   npm run testnet:step7a -- fund     send what the run's accounts lack from the funder to the
//                                      run's deployer, which hands each of the others its part
//   npm run testnet:step7a -- run      deploy the run's contracts and run the epoch
//
// It reads .env, which "npm run testnet -- init" makes: AZAD_EVM_URL, AZAD_SEED_PHRASE, and
// AZAD_LOG_CHUNK where the node limits how many blocks one log request covers. The run's
// accounts are the seed phrase's from ROLES.firstStep7a on. The seed phrase is never printed.
// Testnets only.
//
//   AZAD_FUND_DIVISOR   what every command divides each account's ETH target by, a whole number of 1
//                       or more. Default 20 on Sepolia, whose fees have been a small fraction of
//                       Hoodi's, and 1 on Hoodi (src/funding.ts).
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, formatEther, formatGwei, http, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { redactUrls } from '../clients/common.ts';
import { DEFAULT_CONFIG, makeConfig, REAL_CLOCK_SELECTION, type CeremonyParams, type SelectionParams } from '../config.ts';
import { ANVIL_CHAIN_ID, connectEvm, type Evm } from '../evm.ts';
import { funderShort, targetWei } from '../funding.ts';
import { loadEnvFile, ROLES } from '../network.ts';
import { runStage2Step7aOn, stage2Step7aSummary, type Stage2Step7aAccounts } from '../stage2Step7a.ts';

type Sender = Exclude<keyof Stage2Step7aAccounts, 'pool'>;

/** The run's accounts that send, in the order of their indices from ROLES.firstStep7a. The pool's address is the index after them. */
const SENDERS: readonly Sender[] = ['deployer', 'finder', 'copier', 'other', 'signer', 'miner', 'watcher'];

/**
 * What each sending account is topped up to, in ETH, when it holds less than half of it, sized for
 * Hoodi's fees and divided for the chain and by AZAD_FUND_DIVISOR as src/funding.ts says. A
 * call offers twice the base fee, and the account must hold that for its whole gas limit. The
 * deployer's pays for the five contracts, most of what a run costs, with room for the last and
 * largest of them if the base fee doubles meanwhile. Every other account's covers its calls as
 * many times over. The miner sends the fillers' claims together and then their reveals, and the
 * other miner's reveal in case 3 offers more than the usual fee.
 */
const TARGET_ETH: Record<Sender, string> = {
  deployer: '0.04',
  finder: '0.004',
  copier: '0.003',
  other: '0.005',
  signer: '0.004',
  miner: '0.01',
  watcher: '0.005',
};

/** What the funder keeps after it sends, divided as the targets are: other runs top their own accounts up from it. */
const FUNDER_KEEPS_ETH = '0.3';

/** An account's target in wei on `evm`'s chain. */
const targetOf = (evm: Evm, role: Sender): bigint => targetWei(TARGET_ETH[role], evm.chain.id);

/**
 * The default times, which leave room on Sepolia's and Hoodi's blocks of 12 seconds: the cases take some
 * minutes of blocks before mining closes, and the reveal in the window a block or two. The
 * difficulty is the real-clock runs', low enough for the run to mine every solution itself in
 * a moment.
 */
const TESTNET_SELECTION: SelectionParams = { ...DEFAULT_CONFIG.selection, initialDifficulty: REAL_CLOCK_SELECTION.initialDifficulty };

/**
 * The default ceremony, whose signature phase is ten of Sepolia's and Hoodi's blocks of 12 seconds, so a
 * post that full blocks keep out has blocks left to land in.
 */
const TESTNET_CEREMONY: CeremonyParams = DEFAULT_CONFIG.ceremony;

const ROLE_WIDTH = 9;
const print = (line = ''): void => console.log(line);
const bigints = (_: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);

/** Connects to the chain .env names. A run reads event logs from `fromBlock` on. */
async function connect(fromBlock = 0n): Promise<Evm> {
  loadEnvFile();
  const url = process.env.AZAD_EVM_URL;
  if (!url) throw new Error('Set AZAD_EVM_URL in .env to a Sepolia or Hoodi RPC URL. Run "npm run testnet -- init" first.');
  const logChunk = process.env.AZAD_LOG_CHUNK ? BigInt(process.env.AZAD_LOG_CHUNK) : undefined;
  return connectEvm({ url, seedPhrase: process.env.AZAD_SEED_PHRASE, fromBlock, logChunk });
}

/** The run's accounts in their roles. */
function accountsOf(evm: Evm): Stage2Step7aAccounts {
  const senders = Object.fromEntries(SENDERS.map((role, i) => [role, evm.account(ROLES.firstStep7a + i)])) as Record<Sender, HDAccount>;
  return { ...senders, pool: evm.account(ROLES.firstStep7a + SENDERS.length).address };
}

/** Where a run's report is kept: in the git-ignored state folder, by chain and ceremony contract. */
function reportPath(chainId: number, ceremony: Address): string {
  return fileURLToPath(new URL(`../../.state/${chainId}-step7a-${ceremony.toLowerCase()}.json`, import.meta.url));
}

const balanceOf = (evm: Evm, address: Address): Promise<bigint> => evm.publicClient.getBalance({ address });

async function status(): Promise<void> {
  const evm = await connect();
  const block = await evm.publicClient.getBlock();
  print(`${evm.chain.name}, block ${block.number}, base fee ${formatGwei(block.baseFeePerGas ?? 0n)} gwei`);
  const line = (role: string, index: number, address: Address, balance: bigint, note = ''): void =>
    print(`  ${role.padEnd(ROLE_WIDTH)} index ${String(index).padStart(3)}  ${address}  ${formatEther(balance)} ETH${note}`);
  const funder = evm.account(ROLES.funder).address;
  line('funder', ROLES.funder, funder, await balanceOf(evm, funder));
  const accounts = accountsOf(evm);
  for (const [i, role] of SENDERS.entries()) {
    const { address } = accounts[role];
    const balance = await balanceOf(evm, address);
    line(role, ROLES.firstStep7a + i, address, balance, balance < targetOf(evm, role) / 2n ? '  <-- low: run "fund"' : '');
  }
  line('pool', ROLES.firstStep7a + SENDERS.length, accounts.pool, await balanceOf(evm, accounts.pool), '  (never sends)');
}

/** Sends `value` from `from` to `to`, with `nonce` when one is given, and returns the transaction's hash. */
async function transfer(evm: Evm, from: HDAccount, to: Address, value: bigint, nonce?: number): Promise<Hex> {
  const wallet = createWalletClient({ account: from, chain: evm.chain, transport: http(evm.url) });
  return wallet.sendTransaction({ to, value, nonce });
}

/** Waits for a transaction to land, and throws when it failed. */
async function landed(evm: Evm, hash: Hex, what: string): Promise<void> {
  const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${what} failed in block ${receipt.blockNumber}`);
}

async function fund(): Promise<void> {
  const evm = await connect();
  const accounts = accountsOf(evm);
  const wanted: { role: Sender; address: Address; value: bigint }[] = [];
  for (const role of SENDERS) {
    const { address } = accounts[role];
    const balance = await balanceOf(evm, address);
    const target = targetOf(evm, role);
    if (balance >= target / 2n) print(`  ${role.padEnd(ROLE_WIDTH)} has ${formatEther(balance)} ETH`);
    else wanted.push({ role, address, value: target - balance });
  }
  if (wanted.length === 0) {
    print('Every account holds enough ETH for a run.');
    return;
  }
  // The funder sends once, to the deployer, which pays for handing the others their parts.
  const passedOn = wanted.filter((w) => w.role !== 'deployer');
  const { maxFeePerGas } = await evm.publicClient.estimateFeesPerGas();
  const total = wanted.reduce((sum, w) => sum + w.value, 0n) + 21_000n * maxFeePerGas * BigInt(passedOn.length);
  const funder = evm.account(ROLES.funder);
  const held = await balanceOf(evm, funder.address);
  const short = funderShort(funder.address, evm.chain.name, held, total, targetWei(FUNDER_KEEPS_ETH, evm.chain.id));
  if (short) {
    for (const line of short) print(line);
    process.exitCode = 1;
    return;
  }
  await landed(evm, await transfer(evm, funder, accounts.deployer.address, total), 'The funder\'s transfer to the deployer');
  print(`  ${'deployer'.padEnd(ROLE_WIDTH)} received ${formatEther(total)} ETH from the funder`);
  // One nonce read for all the transfers: a node's count can lag a transfer that has just landed.
  let nonce = await evm.publicClient.getTransactionCount({ address: accounts.deployer.address, blockTag: 'pending' });
  const hashes: Hex[] = [];
  for (const w of passedOn) hashes.push(await transfer(evm, accounts.deployer, w.address, w.value, nonce++));
  for (const [i, hash] of hashes.entries()) {
    const { role } = passedOn[i]!;
    await landed(evm, hash, `The deployer's transfer to the ${role}`);
    print(`  ${role.padEnd(ROLE_WIDTH)} topped up to ${formatEther(targetOf(evm, role))} ETH`);
  }
}

async function run(): Promise<void> {
  const probe = await connect();
  // A local chain makes no blocks of its own unless told to, which the local run does itself.
  if (probe.chain.id === ANVIL_CHAIN_ID) throw new Error('AZAD_EVM_URL points at a local chain. The local run is "npx vitest run test/regtest/stage2-step7a.test.ts".');
  const fromBlock = await probe.publicClient.getBlockNumber();
  const evm = await connect(fromBlock);
  const accounts = accountsOf(evm);
  for (const role of SENDERS) {
    const balance = await balanceOf(evm, accounts[role].address);
    if (balance < targetOf(evm, role) / 2n) {
      throw new Error(`The ${role} holds ${formatEther(balance)} ETH, too little for a run. Run "npm run testnet:step7a -- fund".`);
    }
  }
  const config = makeConfig({ evm: { url: evm.url }, selection: TESTNET_SELECTION, ceremony: TESTNET_CEREMONY });
  const { minEpochTimeSec, revealWindowSec } = config.selection;
  print(`Stage 2 step 7a on ${evm.chain.name} from block ${fromBlock}: mining stays open ${minEpochTimeSec} s, and reveals are taken ${revealWindowSec} s more.`);
  const started = Date.now();
  const report = await runStage2Step7aOn(evm, accounts, config, (line) => print(`${new Date().toISOString().slice(11, 19)} ${line}`));
  const minutes = ((Date.now() - started) / 60_000).toFixed(1);
  const summary = stage2Step7aSummary(report, config);
  const path = reportPath(evm.chain.id, report.ceremony);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ chainId: evm.chain.id, fromBlock, minutes, summary, ...report }, bigints, 2)}\n`);
  print();
  for (const { line, held } of summary) print(`${held ? 'held  ' : 'FAILED'} ${line}`);
  print();
  print(`The run took ${minutes} minutes. Its report is in ${path}.`);
  if (summary.some((s) => !s.held)) process.exitCode = 1;
}

const command = process.argv[2];
try {
  if (command === 'status') await status();
  else if (command === 'fund') await fund();
  else if (command === 'run') await run();
  else {
    print('Usage: npm run testnet:step7a -- status | fund | run');
    process.exitCode = 1;
  }
} catch (err) {
  // The whole message, with every URL cut down to its origin: a provider's URL carries its API key.
  console.error(`\nFailed: ${redactUrls((err as Error).message)}`);
  process.exitCode = 1;
}
