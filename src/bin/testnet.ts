// The testnet runs of build steps 4 and 5 (SPEC.md sections 7.1 and 7.2): Sepolia, or Hoodi, and the
// public signet.
//
//   npm run testnet -- init      make .env with a new seed phrase unless there is one, write the
//                                STUB operator list the deploy script reads, and show which
//                                addresses to fund
//   npm run testnet -- node      show how far the signet node has synced
//   npm run testnet -- status    show the run's balances, coins and contracts
//   npm run testnet -- fund      hand ETH from the funded address to the clients' accounts and,
//                                once the contracts are deployed, pay out the depositor's signet
//                                coin: one coin for each deposit, and the operators' coins
//   npm run testnet -- run       run the three epochs of step 4
//   npm run testnet -- run heartbeat
//                                run one epoch with an empty batch, which signs a heartbeat
//   npm run testnet -- run withdrawals
//                                run the operator cases of step 5
//   npm run testnet -- finish ID carry deposit request ID through to its mint, when its run
//                                stopped after the request was queued
//
//   AZAD_FUND_DIVISOR            what "fund" divides each account's ETH target by, a whole number of
//                                1 or more. Default 20 on Sepolia, whose fees have been a small
//                                fraction of Hoodi's, and 1 on Hoodi (src/funding.ts).
//
// Testnets only. The seed phrase is made here and kept in .env, which git ignores. It is never
// printed, and a phrase that has held real funds must never be put there. The deployer's key
// is not in .env at all: it lives in Foundry's encrypted keystore.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr } from '@scure/btc-signer/utils.js';
import { createWalletClient, formatEther, http, parseEther, type Address } from 'viem';
import { english, generateMnemonic, mnemonicToAccount } from 'viem/accounts';
import { hoodi } from 'viem/chains';
import { bytesToHex, equalBytes } from '../bytes.ts';
import { CeremonyClient, requireBeaconNode, Status } from '../ceremonyClient.ts';
import { DepositorClient } from '../clients/depositorClient.ts';
import { DEFAULT_CONFIG, SIGNET } from '../config.ts';
import { Depositor } from '../depositor.ts';
import { ANVIL_CHAIN_ID, connectEvm, type Evm } from '../evm.ts';
import { funderShort, targetWei } from '../funding.ts';
import { signerKeyFile } from '../keyStore.ts';
import {
  connectBitcoin,
  connectClient,
  depositorBitcoinKey,
  depositorKeyOf,
  deploymentPath,
  envFilePath,
  howToStart,
  loadEnvFile,
  operatorBitcoinKey,
  publicBitcoinNetwork,
  ROLES,
  testnetOperatorsOf,
  testnetOperatorsPath,
  verifierBitcoinKey,
  type ClientNetwork,
} from '../network.ts';
import { OperatorWallet } from '../operatorWallet.ts';
import { PortalClient } from '../portalClient.ts';
import { BitcoinRpc } from '../rpc.ts';
import { redactUrls, stopSignal } from '../clients/common.ts';
import { runStep4, STEP4_PLAN, type Step4EpochPlan } from '../step4.ts';
import { runStep5, STEP5_DEPOSITS, STEP5_OPERATORS, step5Summary } from '../step5.ts';

/** Signer clients in the run. Each is one miner address. */
const MINERS = 3;
/** STUB operators in the run. The deployment's operator list is made for this many. */
const OPERATORS = 3;
/**
 * What each account is topped up to, in ETH, when it holds less than half of it, divided for the chain
 * and by AZAD_FUND_DIVISOR as src/funding.ts says. A run spends a small part of it.
 */
const TARGET_ETH = { miner: '0.05', helper: '0.05', depositor: '0.02', headerRelayer: '0.02', operator: '0.02', deployer: '0.05' };
/**
 * The least a miner or the helper is topped up to by default. One of their calls that others outbid
 * offers up to DEFAULT_POST_TIP_CAP (src/clients/signerClient.ts), 0.002 ETH, in tips, and is not raised
 * past what the account holds. Half of this amount, under which an account is topped up, holds two such
 * calls.
 */
const LEAST_POSTING_ETH = '0.01';
/** What the funder keeps after the top-ups, for the fees of its transfers. It is divided as the targets are. */
const FUNDER_KEEPS_ETH = '0.01';
/** The fee of the transaction that pays out the depositor's coin, in satoshis. */
const SPLIT_FEE_SATS = 1_000n;
const DEPOSIT_FEE_SATS = BigInt(process.env.AZAD_DEPOSIT_FEE_SATS ?? 1000);
/**
 * The coins each operator's wallet needs for the step 5 run, in satoshis. The operator that
 * serves both withdrawals pays the first from a coin of its own. The second only opens once
 * the offline operator's hour has run out, and by then the first payout has repaid it, so it
 * pays the second from that. If the payout is late, the operator waits for it before it
 * reserves. Every operator that claims pays the claim's fee from a small coin.
 */
const OPERATOR_COINS_SATS: Record<number, bigint[]> = {
  [STEP5_OPERATORS.offline]: [],
  [STEP5_OPERATORS.honest]: [1_001_000n, 10_000n],
  [STEP5_OPERATORS.claimsWithoutPaying]: [10_000n, 10_000n],
};
/** Signet makes a block about every ten minutes, and three epochs take at least thirty. */
const RUN_TIMEOUT_MS = 3 * 60 * 60 * 1000;
/**
 * The step 5 run waits out a reservation of an hour, and then a payment's confirmation, a
 * claim's and the waiting period on signet.
 */
const WITHDRAWALS_TIMEOUT_MS = 5 * 60 * 60 * 1000;

const print = (line = ''): void => console.log(line);

/** A run's accounts, by the part each plays. `at` gives the address of the account at an index. */
function accountsOf(at: (index: number) => Address): { role: string; address: Address }[] {
  return [
    { role: 'funder', address: at(ROLES.funder) },
    { role: 'helper', address: at(ROLES.helper) },
    { role: 'depositor', address: at(ROLES.depositor) },
    { role: 'header relayer (STUB)', address: at(ROLES.headerRelayer) },
    ...Array.from({ length: MINERS }, (_, i) => ({ role: `miner ${i}`, address: at(ROLES.firstMiner + i) })),
    ...Array.from({ length: OPERATORS }, (_, i) => ({ role: `operator ${i} (STUB)`, address: at(ROLES.firstOperator + i) })),
  ];
}

/**
 * Makes .env from .env.example with a new seed phrase, unless there is one already, and writes
 * the STUB operator list the deploy script reads from that seed phrase.
 */
function init(): void {
  const path = envFilePath();
  if (!existsSync(path)) {
    const example = readFileSync(fileURLToPath(new URL('../../.env.example', import.meta.url)), 'utf8');
    const seedPhrase = generateMnemonic(english);
    const headerRelayer = mnemonicToAccount(seedPhrase, { addressIndex: ROLES.headerRelayer }).address;
    writeFileSync(
      path,
      example.replace(/^AZAD_SEED_PHRASE=.*$/m, `AZAD_SEED_PHRASE=${seedPhrase}`).replace(/^HEADER_RELAYER=.*$/m, `HEADER_RELAYER=${headerRelayer}`),
    );
    print('Made .env with a new seed phrase. Git ignores the file. Keep it off any machine you do not trust.');
  } else {
    print('.env already exists. It was left as it is.');
  }
  loadEnvFile();
  const seedPhrase = process.env.AZAD_SEED_PHRASE;
  if (!seedPhrase) throw new Error('.env has no AZAD_SEED_PHRASE. Delete the file and run init again, or add one.');
  // STUB: the operators and the verifier are the seed phrase's own, and the deploy script
  // reads them from this file. It holds public keys and addresses only.
  const operators = testnetOperatorsOf(seedPhrase, OPERATORS);
  writeFileSync(testnetOperatorsPath(), `${JSON.stringify(operators, null, 2)}\n`);
  print(`Wrote the operator list the deploy script reads to ${testnetOperatorsPath()}.`);
  const accounts = accountsOf((index) => mnemonicToAccount(seedPhrase, { addressIndex: index }).address);
  const depositorKey = depositorKeyOf(seedPhrase);
  print();
  print('Fund these two addresses. Testnet coins only:');
  print(`  Sepolia ETH ${accounts[0]!.address}   (about 0.05 ETH covers these runs. On Hoodi, about 0.4)`);
  print(`  signet BTC  ${p2tr(pubSchnorr(depositorKey), undefined, SIGNET).address}   (the step 5 run needs a little over 0.03 BTC)`);
  print();
  print('The run\'s accounts:');
  for (const { role, address } of accounts) print(`  ${role.padEnd(22)} ${address}`);
  print();
  print('Next:');
  print('  1. .env names a public Sepolia endpoint as AZAD_EVM_URL. A Hoodi RPC URL there runs on Hoodi instead.');
  const network = publicBitcoinNetwork();
  print(`  2. Start the ${network} node and let it sync, which "npm run testnet -- node" shows.`);
  print(`     ${howToStart(network)}`);
  print('  3. In contracts/, run "make import-deployer" once, and put the deployer\'s address in .env as DEPLOYER_ADDRESS.');
  print('  4. npm run testnet -- fund, which also sends the deployer its ETH.');
  print('  5. In contracts/, run "make deploy-sepolia", or "make deploy-hoodi GAS_MULTIPLIER=130" on Hoodi.');
  print('  6. npm run testnet -- fund again, to pay out the signet coin. Then npm run testnet -- run withdrawals');
}

/** Shows how far the signet node has synced. It needs no deployment and no EVM node. */
async function node(): Promise<void> {
  loadEnvFile();
  const rpc = new BitcoinRpc({
    url: process.env.AZAD_RPC_URL ?? DEFAULT_CONFIG.rpc.url,
    user: process.env.AZAD_RPC_USER ?? DEFAULT_CONFIG.rpc.user,
    password: process.env.AZAD_RPC_PASSWORD ?? DEFAULT_CONFIG.rpc.password,
  });
  type Info = { chain: string; blocks: number; headers: number; initialblockdownload: boolean; verificationprogress: number };
  const info = await rpc.call<Info>('getblockchaininfo').catch((err: Error) => {
    const at = redactUrls(process.env.AZAD_RPC_URL ?? DEFAULT_CONFIG.rpc.url);
    const network = publicBitcoinNetwork();
    throw new Error(`The ${network} node does not answer at ${at} (${err.message}). Start it.\n${howToStart(network)}`);
  });
  print(`Bitcoin node on ${info.chain}: block ${info.blocks} of ${info.headers}, ${(info.verificationprogress * 100).toFixed(1)}% verified`);
  print(info.initialblockdownload ? 'Still syncing. The run needs it to finish.' : 'Synced.');
}

/**
 * The make command that deploys stage 1 on chain `chainId`. Hoodi takes forge's own gas limits, and
 * higher ones only make the deployer hold more ETH for each transaction (contracts/Makefile,
 * GAS_MULTIPLIER).
 */
function deployCommand(chainId: number): string {
  return chainId === hoodi.id ? 'make deploy-hoodi GAS_MULTIPLIER=130' : 'make deploy-sepolia';
}

type Run = { net: ClientNetwork; ceremony: CeremonyClient; portal: PortalClient; depositor: DepositorClient };

/** Reads .env and returns the EVM node it names. */
function evmUrl(): string {
  loadEnvFile();
  const url = process.env.AZAD_EVM_URL;
  if (!url) throw new Error('Set AZAD_EVM_URL in .env to a Sepolia or Hoodi RPC URL. Run "npm run testnet -- init" first.');
  return url;
}

async function connect(): Promise<Run> {
  evmUrl();
  const net = await connectClient();
  const ceremony = await CeremonyClient.attach(net.evm, net.deployment.ceremony);
  const portal = await PortalClient.attach(net.evm, net.deployment.portal);
  const depositor = new DepositorClient({
    ceremony,
    portal,
    bitcoin: await connectBitcoin(net.evm),
    network: net.bitcoinNetwork,
    depositor: new Depositor(depositorBitcoinKey(net.evm)),
    account: net.evm.account(ROLES.depositor),
    depositFeeSats: DEPOSIT_FEE_SATS,
    pollMs: net.pollMs,
    log: (event, details) => print(`  ${event} ${JSON.stringify(details ?? {}, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`),
  });
  return { net, ceremony, portal, depositor };
}

/** The contract's name for where a ceremony stands. */
function statusName(status: number): string {
  return Object.entries(Status).find(([, value]) => value === status)?.[0] ?? String(status);
}

/** The coins of the depositor's wallet that can each fund one deposit. */
async function depositCoins(depositor: DepositorClient, dustLimitSats: bigint): Promise<{ txid: string; vout: number }[]> {
  const cost = await depositor.coinCost();
  return (await depositor.coins()).filter((coin) => BigInt(coin.amountSats) === cost || BigInt(coin.amountSats) >= cost + dustLimitSats);
}

async function status({ net, ceremony, portal, depositor }: Run): Promise<void> {
  const { evm } = net;
  print(`${evm.chain.name}, contracts deployed in block ${net.deployment.fromBlock}`);
  print(`  ceremony ${ceremony.address}`);
  print(`  portal   ${portal.address} (STUB), test token ${portal.token}`);
  const relayer = await portal.relayer();
  const ours = evm.account(ROLES.headerRelayer).address;
  print(`  header relayer ${relayer} (STUB)${relayer.toLowerCase() === ours.toLowerCase() ? '' : `  <-- not this seed phrase's relayer, ${ours}: redeploy with HEADER_RELAYER from .env`}`);
  const epoch = await ceremony.ceremonyEpoch();
  const stage = epoch === 0n ? '' : ` (${statusName((await ceremony.stateOf(epoch)).status)})`;
  print(`  started: ${await ceremony.started()}, epoch being signed: ${epoch}${stage}, epoch being mined: ${await ceremony.selection.miningEpoch()}`);
  print();
  for (const { role, address } of accountsOf((index) => evm.account(index).address)) {
    print(`  ${role.padEnd(22)} ${address}  ${formatEther(await evm.publicClient.getBalance({ address }))} ETH`);
  }
  print();
  if (!(await readsAsThisVersion({ net, ceremony, portal, depositor }))) return;
  const coins = await depositor.coins();
  const total = coins.reduce((sum, coin) => sum + BigInt(coin.amountSats), 0n);
  const ready = await depositCoins(depositor, (await ceremony.protocol()).dustLimitSats);
  print(`  depositor wallet ${depositor.address}: ${coins.length} coin(s), ${total} sats, ${ready.length} ready for a deposit, ${await depositor.coinCost()} sats each`);
  const bitcoin = await connectBitcoin(evm);
  for (let i = 0; i < OPERATORS; i++) {
    const wallet = operatorWallet(net, i);
    const held = await wallet.coins(bitcoin);
    print(`  operator ${i} wallet ${wallet.address}: ${held.length} coin(s), ${held.reduce((sum, c) => sum + c.amountSats, 0n)} sats (STUB)`);
  }
  const withdrawals = await portal.withdrawalCount();
  if (withdrawals > 0n) print(`  withdrawals requested: ${withdrawals}, test token supply ${await portal.totalSupply()} sats`);
}

/** STUB: operator i's Bitcoin wallet, from the seed phrase. */
function operatorWallet(net: ClientNetwork, index: number): OperatorWallet {
  return new OperatorWallet(operatorBitcoinKey(net.evm, index), net.bitcoinNetwork);
}

/**
 * Checks the deployment names this seed phrase's operators and verifier. The deploy script
 * reads them from the file "init" writes, so a deployment made before that, or with another
 * seed phrase, has others, and a step 5 run against it could never claim or cancel.
 */
async function checkOperators({ net, ceremony, portal }: Run): Promise<void> {
  const protocol = await ceremony.protocol();
  const addresses = await portal.operatorAddresses();
  if (protocol.operatorScripts.length !== OPERATORS || addresses.length !== OPERATORS) {
    throw new Error(`The deployment has ${protocol.operatorScripts.length} operators, and the run is made for ${OPERATORS}. Redeploy after "npm run testnet -- init".`);
  }
  for (let i = 0; i < OPERATORS; i++) {
    if (!equalBytes(protocol.operatorScripts[i]!, operatorWallet(net, i).script) || addresses[i]!.toLowerCase() !== net.evm.account(ROLES.firstOperator + i).address.toLowerCase()) {
      throw new Error(`The deployment's operator ${i} is not this seed phrase's. Run "npm run testnet -- init", then redeploy with "${deployCommand(net.evm.chain.id)}".`);
    }
  }
  if (bytesToHex(protocol.verifierKey) !== bytesToHex(pubSchnorr(verifierBitcoinKey(net.evm)))) {
    throw new Error(`The deployment's stub verifier key is not this seed phrase's. Run "npm run testnet -- init", then redeploy with "${deployCommand(net.evm.chain.id)}".`);
  }
}

/**
 * Whether the recorded deployment's transaction set is this version's. One deployed before
 * build step 5 has another, which pays no tickets, so its settings cannot be read.
 */
async function readsAsThisVersion({ net, ceremony }: Run): Promise<boolean> {
  try {
    await ceremony.protocol();
    return true;
  } catch (err) {
    print(`The recorded deployment is not this version's contracts: ${(err as Error).message.split('\n')[0]}`);
    print(`Deploy again from contracts/ with "${deployCommand(net.evm.chain.id)}", then run this again.`);
    return false;
  }
}

/** An account `fund` tops up, with its target in ETH and the least that target is divided to. */
type TopUp = { role: string; address: Address; target: string; least?: string };

/**
 * Tops each account up to its target when it holds less than half of it. Returns whether the funder
 * could: where it holds too little for all of them, it sends nothing.
 */
async function topUp(evm: Evm, accounts: TopUp[]): Promise<boolean> {
  const wanted: { role: string; address: Address; target: bigint; value: bigint }[] = [];
  for (const { role, address, target: targetEth, least } of accounts) {
    const target = targetWei(targetEth, evm.chain.id, least);
    const balance = await evm.publicClient.getBalance({ address });
    if (balance >= target / 2n) print(`  ${role.padEnd(22)} has ${formatEther(balance)} ETH`);
    else wanted.push({ role, address, target, value: target - balance });
  }
  if (wanted.length === 0) return true;
  const funder = evm.account(ROLES.funder);
  const held = await evm.publicClient.getBalance({ address: funder.address });
  const total = wanted.reduce((sum, w) => sum + w.value, 0n);
  const short = funderShort(funder.address, evm.chain.name, held, total, targetWei(FUNDER_KEEPS_ETH, evm.chain.id));
  if (short) {
    for (const line of short) print(`  ${line}`);
    return false;
  }
  const client = createWalletClient({ account: funder, chain: evm.chain, transport: http(evm.url) });
  for (const w of wanted) {
    const hash = await client.sendTransaction({ to: w.address, value: w.value });
    await evm.publicClient.waitForTransactionReceipt({ hash });
    print(`  ${w.role.padEnd(22)} topped up to ${formatEther(w.target)} ETH`);
  }
  return true;
}

async function fund(): Promise<void> {
  // Handing out ETH needs no contracts, and the deployer needs its ETH before there are any.
  const evm = await connectEvm({ url: evmUrl(), seedPhrase: process.env.AZAD_SEED_PHRASE, fromBlock: 0n });
  print('ETH, from the funder:');
  const at = (index: number): Address => evm.account(index).address;
  const accounts: TopUp[] = [
    { role: 'helper', address: at(ROLES.helper), target: TARGET_ETH.helper, least: LEAST_POSTING_ETH },
    { role: 'depositor', address: at(ROLES.depositor), target: TARGET_ETH.depositor },
    { role: 'header relayer (STUB)', address: at(ROLES.headerRelayer), target: TARGET_ETH.headerRelayer },
    ...Array.from({ length: MINERS }, (_, i) => ({ role: `miner ${i}`, address: at(ROLES.firstMiner + i), target: TARGET_ETH.miner, least: LEAST_POSTING_ETH })),
    ...Array.from({ length: OPERATORS }, (_, i) => ({ role: `operator ${i} (STUB)`, address: at(ROLES.firstOperator + i), target: TARGET_ETH.operator })),
  ];
  const deployer = process.env.DEPLOYER_ADDRESS?.trim();
  if (!deployer) print('  deployer               not topped up: DEPLOYER_ADDRESS is not set in .env');
  else {
    // The deployer may be one of the run's own accounts, which is then topped up once, to the larger target.
    const same = accounts.find((a) => a.address.toLowerCase() === deployer.toLowerCase());
    if (!same) accounts.push({ role: 'deployer', address: deployer as Address, target: TARGET_ETH.deployer });
    else {
      same.role = `${same.role} and deployer`;
      if (parseEther(TARGET_ETH.deployer) > parseEther(same.target)) same.target = TARGET_ETH.deployer;
    }
  }
  // A funder that is short of ETH keeps no Bitcoin test coin from being paid out below.
  if (!(await topUp(evm, accounts))) process.exitCode = 1;

  if (!existsSync(deploymentPath(evm.chain.id))) {
    print('The contracts are not deployed yet. Deploy them, then run this again to pay out the depositor\'s signet coin.');
    return;
  }
  const context = await connect();
  if (!(await readsAsThisVersion(context))) return;
  const { net, depositor } = context;
  const bitcoin = await connectBitcoin(net.evm);
  print('Bitcoin test coins, from the depositor\'s wallet:');
  // Each waiting request names its own coin of exactly one deposit's coin cost. Both plans make the same number of deposits.
  const cost = await depositor.coinCost();
  const coins = await depositor.coins();
  const kept = coins.filter((c) => BigInt(c.amountSats) === cost).slice(0, STEP5_DEPOSITS);
  const owner = new Depositor(depositorBitcoinKey(net.evm));
  const outputs: { script: Uint8Array; amountSats: bigint }[] = [];
  for (let d = kept.length; d < STEP5_DEPOSITS; d++) outputs.push({ script: owner.wallet(net.bitcoinNetwork).script, amountSats: cost });
  print(`  ${kept.length} of the ${STEP5_DEPOSITS} deposit coins are ready`);
  for (const [index, wanted] of Object.entries(OPERATOR_COINS_SATS)) {
    if (wanted.length === 0) continue;
    const wallet = operatorWallet(net, Number(index));
    const held = (await wallet.coins(bitcoin)).reduce((sum, c) => sum + c.amountSats, 0n);
    const needed = wanted.reduce((sum, sats) => sum + sats, 0n);
    print(`  operator ${index} (STUB) holds ${held} sats${held >= needed ? '' : `, and the step 5 run needs ${needed}`}`);
    if (held < needed) for (const sats of wanted) outputs.push({ script: wallet.script, amountSats: sats });
  }
  if (outputs.length === 0) {
    print('  Every coin the runs need is ready.');
    return;
  }
  const keep = new Set(kept.map((c) => `${c.txid}:${c.vout}`));
  const spendable = coins.filter((c) => !keep.has(`${c.txid}:${c.vout}`));
  const held = spendable.reduce((sum, c) => sum + BigInt(c.amountSats), 0n);
  const wanted = outputs.reduce((sum, o) => sum + o.amountSats, 0n) + SPLIT_FEE_SATS;
  if (held < wanted) {
    print(`  The wallet ${depositor.address} holds ${held} sats in confirmed coins to pay out, and the coins still missing take ${wanted}.`);
    print('  Send it coins, and run this again once they have confirmed.');
    return;
  }
  const { raw, txid } = owner.send(spendable, outputs, SPLIT_FEE_SATS, net.bitcoinNetwork);
  await bitcoin.call<string>('sendrawtransaction', [bytesToHex(raw)]);
  print(`  Sent ${outputs.length} coin(s) in ${txid}. It has to confirm before a run, which takes about ten minutes on signet. Check with "npm run testnet -- status".`);
}

/** The epochs a run plans: all three, or only the heartbeat. */
function planOf(name: string | undefined): Step4EpochPlan[] {
  if (name === undefined) return STEP4_PLAN;
  if (name === 'heartbeat') return STEP4_PLAN.filter((p) => !p.deposit);
  throw new Error(`No plan called "${name}". Leave it out for the three epochs of step 4, or say "heartbeat" or "withdrawals".`);
}

/** Checks the run is on a public testnet whose header source trusts this seed phrase's relayer. */
async function checkTestnet({ net, portal }: Run, localRun: string): Promise<void> {
  const { evm } = net;
  // A local chain and regtest make no blocks on their own, which the local run takes care of.
  if (evm.chain.id === ANVIL_CHAIN_ID) throw new Error(`AZAD_EVM_URL points at a local chain. The local run is "${localRun}".`);
  const relayer = await portal.relayer();
  if (relayer.toLowerCase() !== evm.account(ROLES.headerRelayer).address.toLowerCase()) {
    throw new Error(`The header source trusts ${relayer}, which is not this seed phrase's header relayer. Redeploy with HEADER_RELAYER from .env.`);
  }
  requireBeaconNode(evm, process.env.AZAD_BEACON_URL);
}

/** The folder a deployment's runs keep what outlives them in: the signers' keys, and the payments the operators have sent. */
function stateFolder({ net, portal }: Run): string {
  const folder = fileURLToPath(new URL(`../../.state/${net.evm.chain.id}-${portal.address.toLowerCase()}`, import.meta.url));
  mkdirSync(folder, { recursive: true });
  return folder;
}

async function run(context: Run, plan: Step4EpochPlan[]): Promise<void> {
  const { net, ceremony, portal, depositor } = context;
  const { evm } = net;
  await checkTestnet(context, 'npm run demo:clients');
  const needed = plan.filter((p) => p.deposit).length;
  const coins = needed === 0 ? [] : await depositCoins(depositor, (await ceremony.protocol()).dustLimitSats);
  if (coins.length < needed) throw new Error(`The run needs ${needed} coins in the depositor's wallet and ${coins.length} are ready. Run "npm run testnet -- fund".`);

  const stateDir = stateFolder(context);
  const keyFile = (miner: number): string => signerKeyFile(stateDir, miner);
  // The clients get this process's environment, which now holds the settings of .env.
  const setup = { evm, ceremony, portal, clientEnv: {}, keyFile, miners: MINERS, coins: coins.slice(0, needed), pollMs: net.pollMs, timeoutMs: RUN_TIMEOUT_MS, log: print };
  const report = await runStep4(setup, plan);
  print();
  for (const e of report.epochs) {
    const how = !e.completed ? 'FAILED' : e.round === 0 ? 'signed off-chain' : `signed on-chain in round ${e.round}`;
    print(`Epoch ${e.epoch}: ${e.title}. ${how}, committee ranks ${e.committee.join(', ')}${e.removed.length > 0 ? `, removed ${e.removed.join(', ')}` : ''}`);
  }
  for (const d of report.deposits) print(`Request ${d.requestId}: deposit ${d.depositTxid}${inBlock(d.blockHash)}, ${d.mintedSats} sats of the test token minted to ${d.recipient}`);
  print(`Test token supply: ${report.tokenSupply} sats`);
  if (report.epochs.some((e) => !e.completed)) process.exitCode = 1;
}

/** The operator cases of step 5, with two new deposits. */
async function runWithdrawals(context: Run): Promise<void> {
  const { net, ceremony, portal, depositor } = context;
  await checkTestnet(context, 'npm run demo:withdrawals');
  await checkOperators(context);
  const coins = await depositCoins(depositor, (await ceremony.protocol()).dustLimitSats);
  if (coins.length < STEP5_DEPOSITS) throw new Error(`The run needs ${STEP5_DEPOSITS} coins in the depositor's wallet and ${coins.length} are ready. Run "npm run testnet -- fund".`);
  const bitcoin = await connectBitcoin(net.evm);
  for (const [index, wanted] of Object.entries(OPERATOR_COINS_SATS)) {
    const held = (await operatorWallet(net, Number(index)).coins(bitcoin)).reduce((sum, c) => sum + c.amountSats, 0n);
    if (held < wanted.reduce((sum, sats) => sum + sats, 0n)) throw new Error(`Operator ${index}'s wallet holds ${held} sats, too few for the run. Run "npm run testnet -- fund".`);
  }
  // The operators keep the payments they send in a folder of their own for this deployment, so
  // a run that is started again never pays a withdrawal twice.
  const stateDir = stateFolder(context);
  const report = await runStep5({
    evm: net.evm,
    ceremony,
    portal,
    bitcoin,
    clientEnv: { AZAD_STATE_DIR: stateDir },
    keyFile: (miner) => signerKeyFile(stateDir, miner),
    miners: MINERS,
    coins: coins.slice(0, STEP5_DEPOSITS),
    pollMs: net.pollMs,
    timeoutMs: WITHDRAWALS_TIMEOUT_MS,
    log: print,
  });
  print();
  for (const line of step5Summary(report)) print(line);
}

/**
 * Carries one request through to its mint. The header relayer must be running, or must
 * already have reported the deposit's block with enough confirmations.
 */
async function finish({ depositor }: Run, id: string | undefined): Promise<void> {
  if (id === undefined || !/^\d+$/.test(id)) throw new Error('Name the request by its queue ID, which "request queued" logs: npm run testnet -- finish 0');
  const result = await depositor.resume(BigInt(id), stopSignal());
  print(`Request ${result.requestId}: deposit ${result.depositTxid}${inBlock(result.blockHash)}, ${result.mintedSats} sats of the test token minted to ${result.recipient}`);
}

/** Where a deposit is, for a line of the report: nothing where it minted before the tool looked and the node does not find its block. */
function inBlock(blockHash: string | undefined): string {
  return blockHash === undefined ? '' : ` in block ${blockHash}`;
}

const command = process.argv[2];
try {
  if (command === 'init') init();
  else if (command === 'node') await node();
  else if (command === 'status') await status(await connect());
  else if (command === 'fund') await fund();
  else if (command === 'run' && process.argv[3] === 'withdrawals') await runWithdrawals(await connect());
  else if (command === 'run') await run(await connect(), planOf(process.argv[3]));
  else if (command === 'finish') await finish(await connect(), process.argv[3]);
  else {
    print('Usage: npm run testnet -- init | node | status | fund | run [heartbeat | withdrawals] | finish <request id>');
    process.exitCode = 1;
  }
} catch (err) {
  // The whole message, with every URL cut down to its origin: a provider's URL carries its API key.
  console.error(`\nFailed: ${redactUrls((err as Error).message)}`);
  process.exitCode = 1;
}
