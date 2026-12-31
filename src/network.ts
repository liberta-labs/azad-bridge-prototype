// What a client process needs to reach the networks of a run: the two nodes, the deployed
// contracts, the relay, and its own account (SPEC.md section 7.1).
//
// Every client reads the same settings from its environment. A local run uses the regtest
// and Anvil nodes of compose.yaml and needs none of them set. A testnet run keeps them in the
// git-ignored .env file, which also holds the run's seed phrase. A client never reads that
// file itself: whoever starts it passes the settings on.
//
// Testnets only: the EVM node must be on a local Anvil chain, Sepolia or Hoodi. A local chain is
// paired with regtest, and Sepolia or Hoodi with the public signet or testnet4, as
// AZAD_BITCOIN_NETWORK names. A Bitcoin node on any other network is refused.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { p2tr } from '@scure/btc-signer';
import { pubSchnorr, type BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import type { Address } from 'viem';
import { bytesToHex } from './bytes.ts';
import { DEFAULT_CONFIG, REGTEST, SIGNET, stubOperatorSecret, stubVerifierSecret } from './config.ts';
import { ANVIL_CHAIN_ID, ANVIL_MNEMONIC, connectEvm, type Evm } from './evm.ts';
import { BitcoinRpc } from './rpc.ts';

/**
 * Which of the run's accounts plays which part. The same on every network, so the header
 * relayer's address is known before the contracts are deployed.
 */
export const ROLES = {
  /** Holds the run's ETH and tops up the other accounts. Deploys the contracts on a local chain. */
  funder: 0,
  /** Sends the calls anyone may send. */
  helper: 1,
  /** Posts deposit requests and receives the test token. */
  depositor: 2,
  /** STUB: the one address the header source trusts for Bitcoin block headers. */
  headerRelayer: 3,
  /** The first miner. Miner i has the account at this index plus i. */
  firstMiner: 4,
  /**
   * STUB: the first operator. Operator i has the account at this index plus i. The index
   * leaves room for six miners before it.
   */
  firstOperator: 10,
  /** Stage 2's challenger: it sends its calls to the portal and is named in its challenges. */
  challenger: 30,
  /** Stage 2's checker of operators' circuits. */
  checker: 31,
  /** STUB: the one address the stand-in mismatch judge takes a rebuild's values from. */
  judgeRelayer: 32,
  /** STUB: the one address the stand-in light client takes Celestia's data roots from. */
  celestiaRelayer: 33,
  /**
   * The helper's second account, which sends the helper's calls while the node holds the committee's
   * word for a batch in a call of the helper's own account (AZAD_HELPER_SECOND_ACCOUNT in
   * src/bin/helper.ts). Its name starts with "helper", which the helper takes for its own.
   */
  helperSecond: 35,
  /** The first of the accounts that deposit and withdraw in stage 2's runs. Depositor i has the account at this index plus i. */
  firstDepositor: 40,
  /**
   * The first of the accounts of stage 2 step 7a's testnet run, which src/bin/testnet-step7a.ts
   * lists in their order. They are apart from every other run's, so that run can go on beside them.
   */
  firstStep7a: 100,
} as const;

/**
 * The BIP-86 path of the depositor's Bitcoin key at an index on a test network. Index 0 is the
 * depositor's wallet.
 */
const depositorBitcoinPath = (index: number): string => `m/86'/1'/0'/0/${index}`;
/** STUB: the BIP-86 path of operator i's Bitcoin key on a test network. The operators share an account of their own. */
const operatorBitcoinPath = (index: number): string => `m/86'/1'/1'/0/${index}`;
/** STUB: the BIP-86 path of the stub verifier's key on a test network. */
const VERIFIER_BITCOIN_PATH = "m/86'/1'/2'/0/0";
/** The BIP-86 path of the challenger's Bitcoin key on a test network. */
const CHALLENGER_BITCOIN_PATH = "m/86'/1'/3'/0/0";

/** The addresses and deployment block a run's clients need. The contracts say the rest themselves. */
export type Deployment = {
  network: string;
  chainId: number;
  /** The block the contracts were deployed in. Event logs are read from here. */
  fromBlock: number;
  ceremony: Address;
  portal: Address;
};

export function readDeployment(path: string): Deployment {
  let json: Partial<Deployment>;
  try {
    json = JSON.parse(readFileSync(path, 'utf8')) as Partial<Deployment>;
  } catch {
    throw new Error(`No deployment record at ${path}. Deploy first: see contracts/README.md.`);
  }
  if (!json.ceremony || !json.portal || json.chainId === undefined || json.fromBlock === undefined) {
    throw new Error(`The deployment record at ${path} does not name the ceremony contract, the portal, the chain and the deployment block`);
  }
  return { network: json.network ?? 'unknown', chainId: Number(json.chainId), fromBlock: Number(json.fromBlock), ceremony: json.ceremony, portal: json.portal };
}

export function writeDeployment(path: string, deployment: Deployment): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/** Where the deploy script records a chain's deployment. */
export function deploymentPath(chainId: number): string {
  return fileURLToPath(new URL(`../contracts/deployments/${chainId}.json`, import.meta.url));
}

/** The settings a client process starts from, as they are named in its environment. */
export type ClientEnv = {
  /** JSON-RPC URL of the EVM node. */
  AZAD_EVM_URL?: string;
  /** The seed phrase the run's accounts come from. Unused on Anvil. */
  AZAD_SEED_PHRASE?: string;
  /** Path of the deployment record. Defaults to the deploy script's record for the node's chain. */
  AZAD_DEPLOYMENT?: string;
  /** The public Bitcoin network Hoodi or Sepolia is paired with: "signet", the default, or "testnet4". */
  AZAD_BITCOIN_NETWORK?: string;
  /** Bitcoin Core JSON-RPC. */
  AZAD_RPC_URL?: string;
  AZAD_RPC_USER?: string;
  AZAD_RPC_PASSWORD?: string;
  /** The relay server the seats sign over. */
  AZAD_RELAY_URL?: string;
  /** How often a client looks at the chains, in milliseconds. */
  AZAD_POLL_MS?: string;
  /** The most blocks to ask the EVM node's event log for in one request. */
  AZAD_LOG_CHUNK?: string;
  /**
   * The HTTP API of a beacon node of a public chain, which blobs are read from: one URL, or several
   * apart by commas or white space, which are asked in turn.
   */
  AZAD_BEACON_URL?: string;
  /**
   * The folder the client keeps the blob of each batch's signatures in once it has checked it, so that
   * the blob outlasts the beacon nodes' copy (`Evm.blobFolder`). Unset, the client keeps no blob past
   * its run, unless it keeps a folder of its own.
   */
  AZAD_BLOB_FOLDER?: string;
};

/** Where the relay entrypoint listens when it is not told otherwise. */
export const LOCAL_RELAY_URL = 'http://127.0.0.1:8787';

/** Everything a client works with once it has connected. */
export type ClientNetwork = {
  evm: Evm;
  /** The Bitcoin network the EVM chain is paired with. Transactions are built for it. */
  bitcoinNetwork: BTC_NETWORK;
  deployment: Deployment;
  relayUrl: string;
  /** How often the client looks at the chains, in milliseconds. */
  pollMs: number;
};

/** The Bitcoin networks a run can use, by the name Bitcoin Core reports for its chain. */
export type BitcoinNetworkName = 'regtest' | 'signet' | 'testnet4';

/**
 * A local Anvil chain is paired with Bitcoin regtest. Hoodi and Sepolia are paired with the public signet, or
 * with testnet4 when AZAD_BITCOIN_NETWORK says so: testnet4's miners take a proof transaction with
 * the child that pays for it, which signet's do not (SPEC.md section 12, stage 2 build order step
 * 7f). Signet and testnet4 share testnet's address parameters.
 */
export function bitcoinNetworkOf(evm: Evm, env: ClientEnv = process.env): { name: BitcoinNetworkName; params: BTC_NETWORK } {
  if (evm.chain.id === ANVIL_CHAIN_ID) return { name: 'regtest', params: REGTEST };
  return { name: publicBitcoinNetwork(env), params: SIGNET };
}

/** The public Bitcoin network AZAD_BITCOIN_NETWORK names, signet where it is unset. */
export function publicBitcoinNetwork(env: ClientEnv = process.env): 'signet' | 'testnet4' {
  const named = env.AZAD_BITCOIN_NETWORK?.trim() || 'signet';
  if (named !== 'signet' && named !== 'testnet4') {
    throw new Error(`AZAD_BITCOIN_NETWORK is "${named}". It can be "signet" or "testnet4".`);
  }
  return named;
}

/**
 * How to start the project's own nodes of the networks named: with the npm scripts from a checkout, or
 * from the host where the commands run in the run image's workbench, which has no Docker
 * (docker/run/compose.yaml). Each network's name is the npm script's and the compose profile's.
 */
export function howToStart(...networks: ('signet' | 'testnet4' | 'mocha')[]): string {
  const scripts = networks.map((name) => `"npm run ${name}:up"`).join(' and ');
  const profiles = networks.map((name) => `--profile ${name}`).join(' ');
  return `From a checkout: ${scripts}. For the run image's workbench, on the host: "docker compose -f docker/run/compose.yaml ${profiles} up -d".`;
}

/**
 * Where a testnet run's settings are kept: .env in the project root, or the file AZAD_ENV_FILE names,
 * relative to the root, as step 7f's run on testnet4 keeps its own (.env.testnet4). Git ignores both.
 */
export function envFilePath(): string {
  const chosen = process.env.AZAD_ENV_FILE?.trim();
  const root = fileURLToPath(new URL('..', import.meta.url));
  return chosen ? resolve(root, chosen) : resolve(root, '.env');
}

/** Reads the .env file in the project root into the process's environment, when there is one. */
export function loadEnvFile(): void {
  if (existsSync(envFilePath())) process.loadEnvFile(envFilePath());
}

/** Connects to the EVM node named in the environment and reads the deployment record for its chain. */
export async function connectFromEnv(env: ClientEnv = process.env): Promise<{ evm: Evm; deployment: Deployment }> {
  const url = env.AZAD_EVM_URL ?? DEFAULT_CONFIG.evm.url;
  // The deployment block is needed to connect, and the chain is needed to find the record.
  const probe = await connectEvm({ url, seedPhrase: env.AZAD_SEED_PHRASE, fromBlock: 0n });
  const deployment = readDeployment(env.AZAD_DEPLOYMENT ?? deploymentPath(probe.chain.id));
  if (deployment.chainId !== probe.chain.id) {
    throw new Error(`The deployment record is for chain ${deployment.chainId}, but the node is on chain ${probe.chain.id}`);
  }
  const evm = await connectEvm({
    url,
    seedPhrase: env.AZAD_SEED_PHRASE,
    fromBlock: BigInt(deployment.fromBlock),
    logChunk: env.AZAD_LOG_CHUNK ? BigInt(env.AZAD_LOG_CHUNK) : undefined,
    beaconUrl: env.AZAD_BEACON_URL || undefined,
    blobFolder: env.AZAD_BLOB_FOLDER?.trim() || undefined,
  });
  return { evm, deployment };
}

/**
 * Connects to the Bitcoin node named in the environment, and checks it is on the network the
 * EVM chain is paired with. The signers and the helper need no Bitcoin node.
 */
export async function connectBitcoin(evm: Evm, env: ClientEnv = process.env): Promise<BitcoinRpc> {
  const bitcoin = new BitcoinRpc({
    url: env.AZAD_RPC_URL ?? DEFAULT_CONFIG.rpc.url,
    user: env.AZAD_RPC_USER ?? DEFAULT_CONFIG.rpc.user,
    password: env.AZAD_RPC_PASSWORD ?? DEFAULT_CONFIG.rpc.password,
  });
  const expected = bitcoinNetworkOf(evm, env).name;
  const { chain } = await bitcoin.call<{ chain: string }>('getblockchaininfo');
  if (chain !== expected) {
    throw new Error(`The Bitcoin node is on "${chain}", but ${evm.chain.name} is paired with ${expected} here. AZAD_BITCOIN_NETWORK names the network.`);
  }
  return bitcoin;
}

/** Connects a client to the EVM chain and reads the rest of its settings. */
export async function connectClient(env: ClientEnv = process.env): Promise<ClientNetwork> {
  const { evm, deployment } = await connectFromEnv(env);
  return {
    evm,
    bitcoinNetwork: bitcoinNetworkOf(evm, env).params,
    deployment,
    relayUrl: env.AZAD_RELAY_URL ?? LOCAL_RELAY_URL,
    pollMs: env.AZAD_POLL_MS ? Number(env.AZAD_POLL_MS) : defaultPollMs(evm),
  };
}

/** A local chain is run at a block a second. Hoodi and Sepolia make one every 12 seconds. */
export function defaultPollMs(evm: Evm): number {
  return evm.chain.id === ANVIL_CHAIN_ID ? 500 : 4_000;
}

/**
 * The depositor's Bitcoin key, from the seed phrase the run's accounts come from. It is a
 * key for test networks only: the path's coin type is the one BIP-44 keeps for them.
 */
export function depositorBitcoinKey(evm: Evm, env: ClientEnv = process.env): Uint8Array {
  const seedPhrase = evm.chain.id === ANVIL_CHAIN_ID ? ANVIL_MNEMONIC : env.AZAD_SEED_PHRASE;
  if (!seedPhrase) throw new Error('A seed phrase is needed off a local chain: set AZAD_SEED_PHRASE');
  return depositorKeyOf(seedPhrase);
}

/**
 * The depositor's Bitcoin key for a seed phrase, at the BIP-86 path of a test network. Index 0,
 * the default, is the depositor's wallet. The keys after it give addresses that faucets can pay,
 * and that stage 2's testnet run gathers into the wallet.
 */
export function depositorKeyOf(seedPhrase: string, index = 0): Uint8Array {
  return keyAt(seedPhrase, depositorBitcoinPath(index));
}

/**
 * STUB: operator i's Bitcoin key. On a local chain it is the stand-in key anyone can derive,
 * which the local deployment's operator list is made from. Elsewhere it comes from the seed
 * phrase, as the testnet operator list does.
 */
export function operatorBitcoinKey(evm: Evm, index: number, env: ClientEnv = process.env): Uint8Array {
  if (evm.chain.id === ANVIL_CHAIN_ID) return stubOperatorSecret(index);
  return keyAt(seedPhraseOf(env), operatorBitcoinPath(index));
}

/**
 * The key of the challenger's own Bitcoin coins, which pay its challenges and cancels. It comes
 * from the seed phrase, which is Anvil's on a local chain. It is a key for test networks only.
 */
export function challengerBitcoinKey(evm: Evm, env: ClientEnv = process.env): Uint8Array {
  return keyAt(evm.chain.id === ANVIL_CHAIN_ID ? ANVIL_MNEMONIC : seedPhraseOf(env), CHALLENGER_BITCOIN_PATH);
}

/**
 * The key of the Bitcoin coins of the challenger that operator i runs in its own process, apart from
 * the operator's wallet and from the challenger's key, at a BIP-86 path of its own. It comes from the
 * seed phrase, which is Anvil's on a local chain. It is a key for test networks only.
 */
export function operatorChallengerBitcoinKey(evm: Evm, index: number, env: ClientEnv = process.env): Uint8Array {
  return keyAt(evm.chain.id === ANVIL_CHAIN_ID ? ANVIL_MNEMONIC : seedPhraseOf(env), `m/86'/1'/4'/0/${index}`);
}

/** STUB: the stub verifier's key, which is the stand-in key on a local chain and comes from the seed phrase elsewhere. */
export function verifierBitcoinKey(evm: Evm, env: ClientEnv = process.env): Uint8Array {
  if (evm.chain.id === ANVIL_CHAIN_ID) return stubVerifierSecret();
  return keyAt(seedPhraseOf(env), VERIFIER_BITCOIN_PATH);
}

/**
 * STUB: the operators and the stub verifier of a testnet run, as the deploy script reads them
 * from contracts/script/config/testnet-operators.json: each operator's Taproot script and
 * Ethereum address, and the verifier's x-only key. All of them come from the seed phrase.
 */
export function testnetOperatorsOf(seedPhrase: string, count: number): { operatorScripts: string[]; operatorAddresses: Address[]; verifierKey: string } {
  // A Taproot output script is the same on every network.
  const scriptOf = (secret: Uint8Array): string => `0x${bytesToHex(p2tr(pubSchnorr(secret), undefined, SIGNET).script)}`;
  return {
    operatorScripts: Array.from({ length: count }, (_, i) => scriptOf(keyAt(seedPhrase, operatorBitcoinPath(i)))),
    operatorAddresses: Array.from({ length: count }, (_, i) => mnemonicToAccount(seedPhrase, { addressIndex: ROLES.firstOperator + i }).address),
    verifierKey: `0x${bytesToHex(pubSchnorr(keyAt(seedPhrase, VERIFIER_BITCOIN_PATH)))}`,
  };
}

/** STUB: the operators' Ethereum accounts, in the order of the transaction set's operators. */
export function operatorAccounts(evm: Evm, count: number): HDAccount[] {
  return Array.from({ length: count }, (_, i) => evm.account(ROLES.firstOperator + i));
}

/** Where the deploy script reads a testnet run's operators from. */
export function testnetOperatorsPath(): string {
  return fileURLToPath(new URL('../contracts/script/config/testnet-operators.json', import.meta.url));
}

function seedPhraseOf(env: ClientEnv): string {
  if (!env.AZAD_SEED_PHRASE) throw new Error('A seed phrase is needed off a local chain: set AZAD_SEED_PHRASE');
  return env.AZAD_SEED_PHRASE;
}

/** The private key at a BIP-32 path of a seed phrase. */
function keyAt(seedPhrase: string, path: string): Uint8Array {
  // viem types a path as an Ethereum one, and derives any BIP-32 path.
  const account: HDAccount = mnemonicToAccount(seedPhrase, { path: path as `m/44'/60'/${string}` });
  const key = account.getHdKey().privateKey;
  if (!key) throw new Error(`The seed phrase gave no key at ${path}`);
  return key;
}
