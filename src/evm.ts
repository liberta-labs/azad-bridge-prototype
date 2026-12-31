// The connection to an EVM chain that every client works through: the node, the run's
// accounts, sending a call, and reading event logs.
//
// Testnets only. A connection is refused on any chain but a local Anvil chain, Sepolia and Hoodi.
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeFunctionData,
  ExecutionRevertedError,
  http,
  HttpRequestError,
  keccak256,
  RpcRequestError,
  TransactionNotFoundError,
  type Abi,
  type Address,
  type Chain,
  type Hex,
  type Log,
} from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { foundry, hoodi, sepolia } from 'viem/chains';
import {
  anvilBlobSource,
  beaconBlobSources,
  beaconUrlsOf,
  blobSourcesInTurn,
  versionedHash,
  viemKzg,
  withCellProofs,
  type BlobProver,
  type BlobSource,
  type CellProvenBlob,
} from './blobs.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { redactUrls } from './clients/common.ts';
import type { EvmConfig } from './config.ts';

/** The chain ID of a local Anvil chain. */
export const ANVIL_CHAIN_ID: number = foundry.id;

/** Anvil's published development mnemonic. Never use it on a chain where funds matter. */
export const ANVIL_MNEMONIC = 'test test test test test test test test test test test junk';

export type Evm = {
  /** JSON-RPC URL of the node. */
  url: string;
  /** The chain the node is on. Transactions are signed for it. */
  chain: Chain;
  publicClient: ReturnType<typeof createPublicClient>;
  /** Moves the clock and mines blocks. Only a local test chain has one. */
  testClient?: ReturnType<typeof createTestClient>;
  /** One of this run's accounts, by index. */
  account(index: number): HDAccount;
  /** The block event logs are read from: no contract of this run is older. */
  fromBlock: bigint;
  /** Every event log an address has emitted since `fromBlock`, oldest first. */
  logs(address: Address): Promise<Log[]>;
  /**
   * Where the chain's blobs are read from: one source, or several that are asked in turn. What it
   * serves is not checked (`checkedBlobSource`).
   */
  blobs: BlobSource;
  /** The folder the client keeps the blobs it has checked in, where it has one (`blobStore` in src/blobStore.ts). */
  blobFolder?: string;
  /**
   * Whether the chain runs the rules of Ethereum's Fusaka upgrade, or later ones. Its nodes then take a
   * blob transaction with a proof for each cell of its blobs (EIP-7594), where they took one proof a blob
   * before, and it charges three times as much for a modular exponentiation (EIP-7883).
   */
  fusaka: boolean;
};

/** How a local Anvil chain makes blocks: one per transaction, or one every few seconds like a public chain. */
export type AnvilMining = 'auto' | { blockTimeSec: number };

/**
 * How often a client asks a local node whether a transaction has landed. A local node
 * mines at once, so waiting the library's default of several seconds would be most of a run.
 */
const LOCAL_POLLING_MS = 100;

/** A slot on Hoodi or Sepolia is 12 seconds, so asking more often than this finds nothing new. */
const TESTNET_POLLING_MS = 3_000;

type Artifact = { abi: Abi; bytecode: Hex };

/**
 * Reads a contract's ABI and bytecode from the Foundry build output. `file` names the source file, for a
 * contract that does not have one of its own name.
 */
export function loadArtifact(name: string, file: string = name): Artifact {
  const path = new URL(`../contracts/out/${file}.sol/${name}.json`, import.meta.url);
  let json: { abi: Abi; bytecode: { object: Hex } };
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`No build output for ${name}. Build the contracts first: run "make build" in contracts/.`);
  }
  return { abi: json.abi, bytecode: json.bytecode.object };
}

/**
 * Whether a contract has a view function, by calling it: a contract without the function reverts
 * or returns nothing. Any other failure, such as a node that cannot be reached, is thrown, so it
 * is never taken for the function's absence.
 */
export async function hasFunction(evm: Evm, address: Address, contract: string, functionName: string): Promise<boolean> {
  try {
    await evm.publicClient.readContract({ address, abi: loadArtifact(contract).abi, functionName });
    return true;
  } catch (err) {
    if (isRevert(err)) return false;
    throw err;
  }
}

/** Whether a call failed because the contract reverted. Nodes report a revert with different error codes, so it is known by any of the forms viem gives it. */
function isRevert(err: unknown): boolean {
  const reverted = (e: unknown): boolean => e instanceof ContractFunctionRevertedError || e instanceof ContractFunctionZeroDataError || e instanceof ExecutionRevertedError;
  return err instanceof BaseError && err.walk(reverted) !== null;
}

/** Whether a call failed because the contract reverted with the custom error named `errorName`. */
export function revertedWith(err: unknown, errorName: string): boolean {
  // A call refused before it was sent names the refusal as its cause.
  if (err instanceof NotSentError) return revertedWith(err.cause, errorName);
  if (!(err instanceof BaseError)) return false;
  const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
  return reverted instanceof ContractFunctionRevertedError && reverted.data?.errorName === errorName;
}

/** The forks before Fusaka that have blobs, by the names a local node gives them. */
const FORKS_BEFORE_FUSAKA = ['cancun', 'prague'];

/** Whether a local Anvil node runs Fusaka's rules or later ones, by the fork it says it runs. */
async function anvilRunsFusaka(publicClient: Pick<Evm['publicClient'], 'request'>): Promise<boolean> {
  const { hardFork } = (await publicClient.request({ method: 'anvil_nodeInfo' } as never)) as { hardFork?: string };
  return !FORKS_BEFORE_FUSAKA.includes(String(hardFork).toLowerCase());
}

/** Whether a URL names this machine. */
function isLocalUrl(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The error for an EVM node that does not answer at `url`, with what to do about it. A provider's URL
 * carries its API key, so only the origin is named.
 */
export function unreachable(url: string, err: unknown): Error {
  const what = isLocalUrl(url) ? '; run "npm run regtest:up" first.' : ': the URL in AZAD_EVM_URL did not answer.';
  return new Error(`EVM node is not reachable at ${redactUrls(url)}${what} (${redactUrls((err as Error).message)})`);
}

/**
 * How long a test harness waits for one answer from the local node. An accusation of a post in a blob
 * opens dozens of its elements, which takes the node many seconds to run while a full-size run's
 * signers use every core.
 */
const ANVIL_TIMEOUT_MS = 180_000;

/**
 * Connects a test harness to the local Anvil node, checks it really is a local test chain, and
 * sets how it makes blocks. The accounts are Anvil's published development keys.
 */
export async function connectAnvil(config: EvmConfig, mining: AnvilMining = 'auto'): Promise<Evm> {
  const transport = http(config.url, { timeout: ANVIL_TIMEOUT_MS });
  const publicClient = createPublicClient({ chain: foundry, transport, pollingInterval: LOCAL_POLLING_MS });
  let chainId: number;
  try {
    chainId = await publicClient.getChainId();
  } catch (err) {
    throw unreachable(config.url, err);
  }
  if (chainId !== foundry.id) throw new Error(`Refusing to use chain ${chainId}: this is not a local Anvil chain.`);
  const testClient = createTestClient({ chain: foundry, mode: 'anvil', transport });
  // The node keeps the mode an earlier run left it in, so every run sets its own.
  if (mining === 'auto') await testClient.setAutomine(true);
  else await testClient.setIntervalMining({ interval: mining.blockTimeSec });
  // A run deploys its own contracts after it connects.
  const fromBlock = await publicClient.getBlockNumber();
  return {
    url: config.url,
    chain: foundry,
    publicClient,
    testClient,
    account: (index) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }),
    fromBlock,
    logs: logReader(publicClient, fromBlock, undefined),
    blobs: anvilBlobSource(publicClient),
    fusaka: await anvilRunsFusaka(publicClient),
  };
}

export type EvmConnection = {
  url: string;
  /** The seed phrase the run's accounts are derived from. Not needed on Anvil, which has its own. */
  seedPhrase?: string;
  /** The block the run's contracts were deployed in. */
  fromBlock: bigint;
  /** The most blocks to ask a node's event log for in one request. Unset means no limit. */
  logChunk?: bigint;
  /**
   * The HTTP API of a beacon node, which the chain's blobs are read from: one URL, or several apart by
   * commas or white space, which are asked in turn. A local Anvil chain serves its own where none is named.
   */
  beaconUrl?: string;
  /** More beacon nodes, one URL each, asked after those of `beaconUrl`. */
  beaconUrls?: string[];
  /** The folder the client keeps the blobs it has checked in. Unset means it keeps none past its run. */
  blobFolder?: string;
};

/**
 * Connects a client to a chain that is already running: a local Anvil chain, Hoodi or Sepolia. The
 * client cannot move the clock or change how blocks are made.
 */
export async function connectEvm(connection: EvmConnection): Promise<Evm> {
  const transport = http(connection.url);
  let chainId: number;
  try {
    chainId = await createPublicClient({ transport }).getChainId();
  } catch (err) {
    throw unreachable(connection.url, err);
  }
  let chain: Chain;
  let seedPhrase: string;
  let pollingInterval: number;
  if (chainId === foundry.id) {
    chain = foundry;
    seedPhrase = ANVIL_MNEMONIC;
    pollingInterval = LOCAL_POLLING_MS;
  } else if (chainId === hoodi.id || chainId === sepolia.id) {
    const testnet = chainId === hoodi.id ? hoodi : sepolia;
    if (!connection.seedPhrase) throw new Error(`A seed phrase is needed on ${testnet.name}: set AZAD_SEED_PHRASE in .env`);
    if (connection.seedPhrase === ANVIL_MNEMONIC) throw new Error('Refusing to use the published Anvil seed phrase on a public network');
    // The clients' own posts fill blocks during a phase and push the price up while they
    // land, so a transaction offers twice the base fee it was priced at.
    chain = { ...testnet, fees: { baseFeeMultiplier: 2 } };
    seedPhrase = connection.seedPhrase;
    pollingInterval = TESTNET_POLLING_MS;
  } else {
    throw new Error(`Refusing to use chain ${chainId}: only a local Anvil chain, Hoodi and Sepolia are supported.`);
  }
  const publicClient = createPublicClient({ chain, transport, pollingInterval });
  const beaconUrls = [...beaconUrlsOf(connection.beaconUrl), ...(connection.beaconUrls ?? [])];
  return {
    url: connection.url,
    chain,
    publicClient,
    account: (index) => mnemonicToAccount(seedPhrase, { addressIndex: index }),
    fromBlock: connection.fromBlock,
    logs: logReader(publicClient, connection.fromBlock, connection.logChunk),
    blobs:
      beaconUrls.length > 0
        ? blobSourcesInTurn(beaconBlobSources(publicClient, beaconUrls))
        : chainId === foundry.id
          ? anvilBlobSource(publicClient)
          : { blob: () => Promise.reject(new Error(`Reading a blob on ${chain.name} takes a beacon node: set AZAD_BEACON_URL`)) },
    ...(connection.blobFolder ? { blobFolder: connection.blobFolder } : {}),
    // Hoodi and Sepolia are past the upgrade.
    fusaka: chainId !== foundry.id || (await anvilRunsFusaka(publicClient)),
  };
}

/**
 * Blocks at the tip that are read again on every call. A short reorganization can still
 * replace them, and a signer that worked from a replaced post would sign for the wrong data.
 */
const UNSETTLED_BLOCKS = 8n;
/** How many times in a row a chunk is asked for again after the endpoint refuses it for coming too often. */
const RATE_LIMIT_RETRIES = 6;
/** The first pause before a refused chunk is asked for again. Each pause after it is one longer. */
const RATE_LIMIT_PAUSE_MS = 2_000;

/**
 * Reads an address's event logs from `fromBlock` on. Logs in settled blocks are kept, so a
 * client that asks every few seconds only fetches the blocks at the tip.
 */
export function logReader(
  publicClient: ReturnType<typeof createPublicClient>,
  fromBlock: bigint,
  chunk: bigint | undefined,
  rateLimitPauseMs = RATE_LIMIT_PAUSE_MS,
): (address: Address) => Promise<Log[]> {
  const settled = new Map<string, { next: bigint; logs: Log[] }>();
  return async (address) => {
    const key = address.toLowerCase();
    const kept = settled.get(key) ?? { next: fromBlock, logs: [] };
    // Read past the client's cache, which can hold a tip from before a block that has since
    // landed: the logs of a post the caller just waited for would be missing.
    let tip = await publicClient.getBlockNumber({ cacheTime: 0 });
    const fresh: Log[] = [];
    let refused = 0;
    for (let from = kept.next; from <= tip; ) {
      const to = chunk !== undefined && from + chunk - 1n < tip ? from + chunk - 1n : tip;
      try {
        fresh.push(...(await publicClient.getLogs({ address, fromBlock: from, toBlock: to })));
      } catch (err) {
        // A reader far behind the tip asks for many chunks in a row, which a public endpoint can
        // refuse for coming too often. Only the refused chunk is asked for again, after a pause:
        // reading from the first block again would send the same burst.
        if (isRateLimited(err) && refused < RATE_LIMIT_RETRIES) {
          refused += 1;
          await sleep(rateLimitPauseMs * refused);
          continue;
        }
        // A public endpoint can answer the tip from one node and the logs from another a block or
        // two behind it, which refuses a range past its own head. The read then stops a block short.
        if (to !== tip || tip <= from || !/beyond current head/i.test((err as Error).message)) throw err;
        tip -= 1n;
        continue;
      }
      refused = 0;
      from = to + 1n;
    }
    const settledTo = tip - UNSETTLED_BLOCKS;
    // Two reads can overlap. Only the one that started from what is kept now adds to it.
    if (settledTo >= kept.next && (settled.get(key)?.next ?? fromBlock) === kept.next) {
      const newlySettled = fresh.filter((log) => log.blockNumber !== null && log.blockNumber <= settledTo);
      settled.set(key, { next: settledTo + 1n, logs: [...kept.logs, ...newlySettled] });
    }
    return [...kept.logs, ...fresh];
  };
}

/**
 * Whether an endpoint refused a request for coming too often: HTTP status 429, or JSON-RPC's
 * limit-exceeded code -32005, anywhere in the error's causes.
 */
function isRateLimited(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    const { status, code } = e as { status?: unknown; code?: unknown };
    if (status === 429 || code === -32005) return true;
  }
  return false;
}

/** A blob a transaction carries (EIP-4844), and what makes its commitment and proofs. */
export type CarriedBlob = { data: Hex; prover: BlobProver };

export type ContractCall = {
  address: Address;
  abi: Abi;
  functionName: string;
  args: unknown[];
  /** A blob the transaction carries. */
  blob?: CarriedBlob;
};

/** What a blob transaction offers for its blob gas: twice the current blob base fee, as viem offers for the execution fee. */
async function blobFeeOffer(evm: Evm): Promise<bigint> {
  return 2n * (await evm.publicClient.getBlobBaseFee()) + 1n;
}

/** A carried blob with its commitment and cell proofs. */
export function cellProven(blob: CarriedBlob): CellProvenBlob {
  const bytes = hexToBytes(blob.data.slice(2));
  return { blob: bytes, commitment: blob.prover.commitment(bytes), cellProofs: blob.prover.cellProofs(bytes) };
}

/**
 * What a blob transaction offers, in wei: the most it pays for a unit of gas, the part of that its
 * block's builder keeps (the tip), and the most it pays for a unit of blob gas.
 */
export type BlobFees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxFeePerBlobGas: bigint };

/**
 * Signs a transaction that carries one blob and hands it to the node, in the form the chain's nodes
 * take (Evm.fusaka). Returns its hash, without waiting for its block.
 * @param request Whom it calls and with what, and its nonce, its gas and its fees where the caller has
 *        set them. A fee that is left out is the one the node's prices give at the moment it is sent.
 * @param timeoutMs How long to wait for the node's answers, where the default is too short
 * @param proven The blob with its cell proofs, where the caller has made them already
 */
export async function sendBlob(
  evm: Evm,
  from: HDAccount,
  request: { to: Address; data?: Hex; nonce?: number; gas?: bigint } & Partial<BlobFees>,
  blob: CarriedBlob,
  timeoutMs?: number,
  proven?: CellProvenBlob,
): Promise<Hex> {
  const transport = http(evm.url, timeoutMs === undefined ? {} : { timeout: timeoutMs });
  const wallet = createWalletClient({ account: from, chain: evm.chain, transport });
  if (!evm.fusaka) {
    return wallet.sendTransaction({ ...request, blobs: [blob.data], kzg: viemKzg(blob.prover), maxFeePerBlobGas: request.maxFeePerBlobGas ?? (await blobFeeOffer(evm)) });
  }
  // The proofs are made before the fees are read, so the fees are those of the moment it is sent.
  const carried = proven ?? cellProven(blob);
  const blobVersionedHashes: Hex[] = [`0x${bytesToHex(versionedHash(carried.commitment))}`];
  // The fields are signed as a block holds them, and the blob goes beside them with its cell proofs.
  const maxFeePerBlobGas = request.maxFeePerBlobGas ?? (await blobFeeOffer(evm));
  const prepared = await wallet.prepareTransactionRequest({ ...request, blobVersionedHashes, maxFeePerBlobGas, type: 'eip4844' });
  const signed = await from.signTransaction(prepared as Parameters<HDAccount['signTransaction']>[0]);
  return createPublicClient({ chain: evm.chain, transport }).sendRawTransaction({ serializedTransaction: withCellProofs(signed, [carried]) });
}

/** The most gas one transaction may ask for on Ethereum. */
const TRANSACTION_GAS_CAP = 1n << 24n;

/**
 * The gas limit a call is sent with whose estimate is `estimate`: half as much again and a margin, up to
 * what one transaction may ask for. The call can land after a deadline it was estimated before, and then
 * also stores the ceremony's next phase.
 */
export function gasLimitFor(estimate: bigint): bigint {
  const padded = (estimate * 3n) / 2n + 100_000n;
  return padded < TRANSACTION_GAS_CAP ? padded : estimate > TRANSACTION_GAS_CAP ? estimate : TRANSACTION_GAS_CAP;
}

/**
 * What nodes answer a transaction they are handed and do not take, by what their texts say of it, matched
 * whatever their case. These are the texts geth, Nethermind, Besu, Reth and Erigon use as far as known. A
 * text none of these matches says nothing of where the transaction is, and counts as an answer that never
 * came (`handOverOf`).
 */
const NODE_TEXTS = {
  /** The node holds the transaction already. */
  known: /already ?known|\bknown transaction|already imported|existing tx with same hash/i,
  /**
   * Another transaction holds the nonce, in a block or in the node's pool. The node does not hold this
   * one, and one that holds the nonce can be an earlier version of the same call.
   */
  nonceTaken: /nonce too low|old ?nonce|own ?nonce ?already ?used|replacement transaction underpriced|replacement ?not ?allowed|could not replace existing tx|tries to replace pending/i,
  /**
   * The transaction cannot be valid, or its sender cannot pay for it: no node takes it as it is, and the
   * node it was handed to does not hold it.
   */
  invalid: new RegExp(
    [
      'insufficient ?funds',
      'upfront cost exceeds',
      'intrinsic ?gas ?too ?low',
      'intrinsic gas exceeds',
      'floor data gas',
      'max fee per gas less than block base fee',
      'fee cap less than block base fee',
      'max fee per blob gas less than block blob gas fee',
      'below current (blob )?base fee',
      'max priority fee per gas (higher than|exceeds) max fee per gas',
      'tip higher than fee cap',
      'gas ?limit ?too ?high',
      'exceeds block gas limit',
      'invalid sender',
      'invalid chain ?id',
      'transaction type not (supported|valid)',
      'oversized data',
      '\\brlp:',
      'failed to decode',
      'sidecar',
      'blob commitments',
      'invalid blob',
    ].join('|'),
    'i',
  ),
};

/**
 * Where a transaction is after a node was asked to take it and the ask failed:
 * - `not sent`: it is with no node. The connection to the node was refused, the endpoint refused the
 *   request with an HTTP error of the 4xx class, or the node refused it for what it is (`NODE_TEXTS.invalid`).
 * - `taken`: the node holds it already.
 * - `nonce taken`: the node refused it because another transaction holds its nonce.
 * - `unknown`: anything else. No answer came, or an answer that says nothing of it, such as an HTTP error of
 *   the 5xx class: a gateway answers one also where the node behind it took the request and did not answer
 *   in time.
 * The node's own words decide first, wherever they come in an HTTP answer.
 */
export function handOverOf(err: unknown): 'not sent' | 'taken' | 'nonce taken' | 'unknown' {
  if (err instanceof BaseError) {
    const answered = err.walk((e) => e instanceof RpcRequestError);
    if (answered instanceof RpcRequestError) {
      if (NODE_TEXTS.known.test(answered.details)) return 'taken';
      if (NODE_TEXTS.nonceTaken.test(answered.details)) return 'nonce taken';
      if (NODE_TEXTS.invalid.test(answered.details)) return 'not sent';
    }
    const http = err.walk((e) => (e instanceof RpcRequestError || e instanceof HttpRequestError) && e.status !== undefined);
    const status = (http as RpcRequestError | HttpRequestError | null)?.status;
    if (status !== undefined && status >= 400 && status < 500) return 'not sent';
  }
  // A refused connection carried no request: the refusal comes before anything is sent.
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if ((e as { code?: unknown }).code === 'ECONNREFUSED') return 'not sent';
  }
  return 'unknown';
}

/**
 * How many times, and how far apart, a call whose estimate reverts on a public chain is estimated
 * again before the revert counts: two Ethereum slots, as far as such an endpoint's nodes were seen to
 * trail each other.
 */
const REVERT_RECHECKS = 2;
const REVERT_RECHECK_MS = 12_000;

/** A nonce handed out this recently is trusted over the node's count, which may not include it yet. */
const NONCE_MEMORY_MS = 60_000;

const sendQueues = new Map<string, Promise<unknown>>();
const lastNonces = new Map<string, { nonce: number; at: number }>();
/** Each sender's calls that may not be in a block yet, which are all of one kind, and when they are. */
const waiting = new Map<string, { carriesBlob: boolean; landed: Promise<unknown> }>();

/** The blob gas one blob takes (EIP-4844). */
const BLOB_GAS = 1n << 17n;

/** The ladder's steps where a caller names none: a sixteenth of the cap, a quarter of it, and the cap. */
export const LADDER_STEPS: readonly bigint[] = [16n, 4n, 1n];
/** How long before its deadline a call offers the cap where a caller does not say, in seconds: two slots of Hoodi or Sepolia. */
export const CAP_LEAD_SECONDS = 24n;
/**
 * The least a version of a call that carries a blob raises each fee over the one it replaces where a
 * caller does not say, in percent. A node refuses a replacement that raises any of its fees by less than
 * its own rule asks, and for a transaction that carries a blob that rule is commonly a doubling.
 */
export const MIN_RAISE_PERCENT = 100n;
/**
 * The same for a call that carries no blob, whose replacement nodes take at a smaller raise: a tenth is
 * the default of geth's pool for such a transaction. That figure is from memory, not checked against the
 * source of geth or of any other node.
 */
export const MIN_PLAIN_RAISE_PERCENT = 10n;
/**
 * How long a call waits for its receipt once nothing more is sent, where a caller does not say, in
 * milliseconds: as long as a call with no ladder waits.
 */
export const RECEIPT_WAIT_MS = 180_000;

/**
 * How a call is priced again while it waits for a block: its ladder. Whoever fills every block with
 * transactions that tip more, its blob space where the call carries a blob and its gas where it does
 * not, keeps out a call that never raises its tip, at a price the call's first tip sets. A call with a
 * ladder is sent again under the same nonce at a higher tip, step by step up to a cap, so the price of
 * keeping it out rises with the cap.
 */
export type Repricing = {
  /**
   * The chain time, in seconds, by which the call should be in a block: for most calls the time of the
   * last block that may still hold it. Once the chain's latest block has that time or a later one, no
   * version is sent: one sent then would land after it.
   */
  deadline: bigint;
  /**
   * The most the call may pay the builder of its block, in wei: no version's tip per gas times the
   * call's gas limit is above it. What the chain burns for the call, at the base fees of its block,
   * comes on top of it.
   */
  cap: bigint;
  /** The ladder's steps in the order they are due: each is the cap divided by one of these. Unset means `LADDER_STEPS`. */
  steps?: readonly bigint[];
  /** How long before the deadline the last step is due, in seconds. Unset means `CAP_LEAD_SECONDS`. */
  capLeadSeconds?: bigint;
  /**
   * The least a version raises each of its fees over the version it replaces, in percent. Unset means
   * `MIN_RAISE_PERCENT` for a call that carries a blob, and `MIN_PLAIN_RAISE_PERCENT` for one that does not.
   */
  minRaisePercent?: bigint;
  /**
   * A tip per gas, in wei, that the first version offers at least, as far as the cap allows: what an
   * earlier call of the same kind needed to get into a block.
   */
  startTip?: bigint;
  /** How long the call waits for its receipt once nothing more is sent, in milliseconds. Unset means `RECEIPT_WAIT_MS`. */
  receiptWaitMs?: number;
  /** Told the tip per gas of the version a block took, once the call has succeeded. */
  landed?: (tip: bigint) => void;
};

/** What a caller may set about the way a call is sent. */
export type SendOptions = {
  /**
   * The call's gas limit. The call is then not estimated first, so one that would revert is sent all
   * the same and reverts in its block.
   */
  gas?: bigint;
  /** The call's ladder. */
  reprice?: Repricing;
};

/** A step of a ladder: the tip per gas a version offers, in wei, and the chain time from which it is due. */
export type LadderStep = { tip: bigint; at: bigint };

/** A fee raised by `percent` of itself, rounded up. */
function raised(fee: bigint, percent: bigint): bigint {
  return fee + (fee * percent + 99n) / 100n;
}

/**
 * Plans the ladder of a call handed over at chain time `start`, down from the cap: the tip its first
 * version offers, and the steps that may follow.
 *
 * The steps are the cap's tip divided by each of `reprice.steps`. The last is due `capLeadSeconds`
 * before the deadline, and the ones before it are spread evenly between the hand-over and that time.
 * A call handed over when steps are already due starts at the highest of them, unless its deadline
 * has passed. Otherwise the first version offers what the node suggests, or `startTip` where that is
 * more. It never offers more than the cap's tip.
 *
 * A node takes a replacement only if it raises the tip by `minRaisePercent` at least, which is taken
 * to be a blob's, `MIN_RAISE_PERCENT`, where `reprice` does not say: `sendCall` says for a call that
 * carries no blob. So the last step is kept, an earlier one is kept only where that raise above it still
 * fits under the step kept after it, and of those the ones that raise the first version by as much are
 * left.
 * @param capTip The most a version may tip for a unit of gas: the cap divided by the call's gas limit
 * @param suggested The tip per gas the node suggests at the hand-over
 */
export function ladderPlan(reprice: Repricing, capTip: bigint, suggested: bigint, start: bigint): { tip: bigint; later: LadderStep[] } {
  const divisors = reprice.steps ?? LADDER_STEPS;
  if (divisors.some((divisor) => divisor < 1n)) throw new Error('A step of a ladder is the cap divided by one or more');
  const raise = reprice.minRaisePercent ?? MIN_RAISE_PERCENT;
  const capAt = reprice.deadline - (reprice.capLeadSeconds ?? CAP_LEAD_SECONDS);
  const span = capAt > start ? capAt - start : 0n;
  const steps = divisors.map((divisor, i) => ({ tip: capTip / divisor, at: start + (span * BigInt(i + 1)) / BigInt(divisors.length) }));
  const due = start < reprice.deadline ? steps.filter((step) => step.at <= start) : [];
  const wanted = [suggested, reprice.startTip ?? 0n, ...due.map((step) => step.tip)].reduce((most, each) => (each > most ? each : most));
  const tip = wanted < capTip ? wanted : capTip;
  const later: LadderStep[] = [];
  for (const step of steps.filter((each) => each.at > start).reverse()) {
    if (later.length === 0 || raised(step.tip, raise) <= later[0]!.tip) later.unshift(step);
  }
  return { tip, later: later.filter((step) => step.tip >= raised(tip, raise)) };
}

/** The receipt of a transaction that is in a block. */
type Receipt = Awaited<ReturnType<Evm['publicClient']['waitForTransactionReceipt']>>;

/**
 * What a version of a call with a ladder offers, in wei: the fees of `BlobFees`, of which a call that
 * carries no blob has no blob fee.
 */
type CallFees = Omit<BlobFees, 'maxFeePerBlobGas'> & { maxFeePerBlobGas?: bigint };

/** A call that waits for its block with a ladder, and every version of it the node was handed, all under one nonce. */
type RepricedPost = {
  nonce: number;
  gas: bigint;
  /**
   * Every version handed over that is watched, oldest first: its hash, the tip per gas it offers, and the
   * bytes it was handed over in where they are known. A block can take any of them.
   */
  versions: { hash: Hex; tip: bigint; raw?: Hex }[];
  /** What the latest of `versions` offers. */
  fees: CallFees;
  /** The steps still to come, in the order they are due. */
  later: LadderStep[];
  deadline: bigint;
  raisePercent: bigint;
  receiptWaitMs: number;
  /** The time by this machine's clock, in milliseconds, at which the wait for a receipt ends. */
  giveUpAt: number;
  /**
   * The number of the latest block the call was looked at in, at first the block its first version was
   * handed over in. The watcher looks at it again only in a later block: the block of its hand-over can
   * hold no version of it, and a node not yet showing a version it was just handed is no reason to hand
   * it over again.
   */
  lookedAt: bigint;
  /**
   * Hands the node a version of the call that offers `fees`. Throws where the version is known not to be
   * with the node: it never reached it, or the node refused it for what it is or because another
   * transaction holds its nonce (`handOverOf`).
   */
  hand(fees: CallFees): Promise<void>;
  /** Settles when a block has taken a version, or when the wait has ended without one. */
  landing: Promise<Receipt>;
  landed(receipt: Receipt): void;
  lost(reason: Error): void;
};

/** Each sender's calls that wait with a ladder. One watcher looks after all of a sender's. */
const repriced = new Map<string, RepricedPost[]>();

/** The most a version of a call can cost its sender, in wei: its gas, and its one blob's gas where it carries one. */
function mostCost(gas: bigint, fees: CallFees): bigint {
  return gas * fees.maxFeePerGas + BLOB_GAS * (fees.maxFeePerBlobGas ?? 0n);
}

/** Whether the node answers that it holds no transaction with this hash, neither waiting nor in a block. */
async function unknownToNode(evm: Evm, hash: Hex): Promise<boolean> {
  try {
    await evm.publicClient.getTransaction({ hash });
    return false;
  } catch (err) {
    return err instanceof TransactionNotFoundError;
  }
}

/**
 * Hands the node the first version of a call with a ladder, and returns what its later versions are
 * made from. The call data, the nonce and the gas limit come in once, with `same`, and so do the blob
 * and the blob's proofs, with `blob` and `proven`, where the call carries a blob. Every version signs
 * those: a version differs from the one before it in its fees and nothing else. So whatever the blob
 * holds, such as a signer's nonces, goes on chain as one post however often the call is priced again. A
 * call that carries no blob goes as an EIP-1559 transaction, which has no blob fee, and where its caller
 * names no least raise its ladder takes `MIN_PLAIN_RAISE_PERCENT`.
 *
 * What the node answers decides what becomes of the call (`handOverOf`). One that is with no node, which
 * the node refused for what it is or which never reached it, has not been taken, and the answer is thrown.
 * Wherever else it may be, the call is returned as if the node had taken it: it is watched, raised under
 * its nonce, and waited for as any other. That is so where the node holds it already, and where no answer
 * came or one that says nothing of it: the node may hold the version all the same, and the sender's next
 * call under that nonce would be refused, or one under the next nonce would wait behind a version nobody
 * raises. It is so too where the node refused it because another transaction holds its nonce: that one
 * can leave the node's pool, and a version the node does not hold is handed over again while it waits
 * (`lookAt`). A call that carries a blob, on a chain whose nodes take one proof a blob, is handed over by
 * the library itself, and its hash comes only with the node's answer, so there any failure but one that
 * leaves the call with no node is thrown as it came.
 *
 * The wait for a receipt ends `receiptWaitMs` after the deadline by this machine's clock, counted from
 * the chain time left at the hand-over, so it also ends when the node stops answering.
 * @param handingOver Called once the first version is signed, just before the node is asked to take it:
 *        a failure before then, such as a read of the fees, left nothing of the call with the node
 */
async function firstVersion(
  evm: Evm,
  from: HDAccount,
  same: { to: Address; data: Hex; nonce: number; gas: bigint },
  blob: CarriedBlob | undefined,
  proven: CellProvenBlob | undefined,
  reprice: Repricing,
  handingOver: () => void,
): Promise<RepricedPost> {
  const raisePercent = reprice.minRaisePercent ?? (blob ? MIN_RAISE_PERCENT : MIN_PLAIN_RAISE_PERCENT);
  const [block, offered] = await Promise.all([evm.publicClient.getBlock(), evm.publicClient.estimateFeesPerGas()]);
  const { tip, later } = ladderPlan({ ...reprice, minRaisePercent: raisePercent }, reprice.cap / same.gas, offered.maxPriorityFeePerGas, block.timestamp);
  const fees: CallFees = {
    maxPriorityFeePerGas: tip,
    // Above its tip, what a call with no ladder offers.
    maxFeePerGas: offered.maxFeePerGas - offered.maxPriorityFeePerGas + tip,
    ...(blob ? { maxFeePerBlobGas: await blobFeeOffer(evm) } : {}),
  };
  const versions: RepricedPost['versions'] = [];
  const blobVersionedHashes: Hex[] | undefined = proven && [`0x${bytesToHex(versionedHash(proven.commitment))}`];
  /**
   * Hands the node a version that offers `offer`, and calls `before` just before the node is asked:
   * `before` is given for the first version alone. Returns where the version is to be watched: the node
   * holds it or may, or it is the first and another transaction holds its nonce. Otherwise it takes the
   * version off the list and throws the answer.
   */
  const hand = async (offer: CallFees, before?: () => void): Promise<void> => {
    if (blob && !proven) {
      before?.();
      // The chain's nodes take one proof a blob, which the library makes from the same blob each time.
      versions.push({ hash: await sendBlob(evm, from, { ...same, ...offer }, blob), tip: offer.maxPriorityFeePerGas });
      return;
    }
    // A blob's versioned hash and its blob fee are signed where the call carries one.
    const signed = blobVersionedHashes
      ? await from.signTransaction({
          type: 'eip4844',
          chainId: evm.chain.id,
          to: same.to,
          data: same.data,
          nonce: same.nonce,
          gas: same.gas,
          maxFeePerGas: offer.maxFeePerGas,
          maxPriorityFeePerGas: offer.maxPriorityFeePerGas,
          maxFeePerBlobGas: offer.maxFeePerBlobGas!,
          blobVersionedHashes,
        })
      : await from.signTransaction({
          type: 'eip1559',
          chainId: evm.chain.id,
          to: same.to,
          data: same.data,
          nonce: same.nonce,
          gas: same.gas,
          maxFeePerGas: offer.maxFeePerGas,
          maxPriorityFeePerGas: offer.maxPriorityFeePerGas,
        });
    // The hash is noted before the node is asked: a version the node took is then watched even when
    // its answer never came.
    const version = { hash: keccak256(signed), tip: offer.maxPriorityFeePerGas, raw: proven ? withCellProofs(signed, [proven]) : signed };
    const known = versions.some((each) => each.hash === version.hash);
    if (!known) versions.push(version);
    before?.();
    try {
      await evm.publicClient.sendRawTransaction({ serializedTransaction: version.raw });
    } catch (err) {
      const answer = handOverOf(err);
      // The node holds it, or may: it stays on the list.
      if (answer === 'taken' || answer === 'unknown') return;
      // A first version whose nonce another transaction holds is watched all the same. A later one leaves
      // the call with the versions before it, one of which can hold the nonce.
      if (answer === 'nonce taken' && before) return;
      if (!known) versions.splice(versions.indexOf(version), 1);
      throw err;
    }
  };
  // A first version the node does not hold leaves nothing of the call with it.
  await hand(fees, handingOver);
  let landed!: RepricedPost['landed'];
  let lost!: RepricedPost['lost'];
  const landing = new Promise<Receipt>((resolve, reject) => {
    landed = resolve;
    lost = reject;
  });
  const leftMs = reprice.deadline > block.timestamp ? Number(reprice.deadline - block.timestamp) * 1000 : 0;
  const receiptWaitMs = reprice.receiptWaitMs ?? RECEIPT_WAIT_MS;
  return {
    nonce: same.nonce,
    gas: same.gas,
    versions,
    fees,
    later,
    deadline: reprice.deadline,
    raisePercent,
    receiptWaitMs,
    giveUpAt: Date.now() + leftMs + receiptWaitMs,
    lookedAt: block.number,
    hand,
    landing,
    landed,
    lost,
  };
}

/**
 * Looks at a waiting call once a new block is there. Returns the receipt of the version a block took,
 * if one did. Otherwise, before the deadline, it hands the node the latest version again where the node
 * does not know it, and takes the highest step of the ladder that is due, where `mayRaise` allows: the
 * same call again under the same nonce, with every fee raised by what a replacement must offer at least,
 * and by more where the step or the chain's base fees ask for more. Throws when a step that is due could
 * not be taken, and the next block tries it again.
 */
async function lookAt(
  evm: Evm,
  from: Address,
  posts: readonly RepricedPost[],
  post: RepricedPost,
  block: { timestamp: bigint; baseFeePerGas: bigint | null },
  mayRaise: boolean,
): Promise<Receipt | undefined> {
  // A node can drop a replaced version before anyone reads it, and a block can still take an earlier
  // version than the last, so each one is asked for by its own hash.
  const receipts = await Promise.all(post.versions.map(({ hash }) => evm.publicClient.getTransactionReceipt({ hash }).catch(() => undefined)));
  const receipt = receipts.find((each) => each !== undefined);
  if (receipt) return receipt;
  if (block.timestamp >= post.deadline) {
    // The last version is left to land, late as it is, which frees its nonce for the sender's other calls.
    post.later.length = 0;
    post.giveUpAt = Math.min(post.giveUpAt, Date.now() + post.receiptWaitMs);
    return undefined;
  }
  // A version the node does not know can land in no block: one whose hand-over never reached the node,
  // or one the node refused while another transaction held its nonce, or let go. The latest is handed
  // over again, the same bytes under the same hash, so a node that holds it already changes nothing.
  const latest = post.versions.at(-1);
  if (latest?.raw && (await unknownToNode(evm, latest.hash))) {
    await evm.publicClient.sendRawTransaction({ serializedTransaction: latest.raw }).catch(() => undefined);
  }
  let due = 0;
  while (due < post.later.length && post.later[due]!.at <= block.timestamp) due++;
  if (due === 0 || !mayRaise) return undefined;
  const { tip } = post.later[due - 1]!;
  const larger = (a: bigint, b: bigint): bigint => (a > b ? a : b);
  // A call that carries no blob has no blob fee to raise.
  const blobFee = post.fees.maxFeePerBlobGas;
  const fees: CallFees = {
    maxPriorityFeePerGas: tip,
    maxFeePerGas: larger(raised(post.fees.maxFeePerGas, post.raisePercent), 2n * (block.baseFeePerGas ?? 0n) + tip),
    ...(blobFee === undefined ? {} : { maxFeePerBlobGas: larger(raised(blobFee, post.raisePercent), await blobFeeOffer(evm)) }),
  };
  // A node keeps a sender's waiting transactions only while the most they can cost together fits the
  // sender's balance.
  const others = posts.filter((other) => other !== post).reduce((sum, other) => sum + mostCost(other.gas, other.fees), 0n);
  if ((await evm.publicClient.getBalance({ address: from })) < others + mostCost(post.gas, fees)) throw new Error('The balance does not cover the step');
  await post.hand(fees);
  post.fees = fees;
  post.later.splice(0, due);
  return undefined;
}

/**
 * Looks after a sender's calls that wait with a ladder, at every new block, until none is left. A
 * call leaves when a block has taken one of its versions, or when its wait has ended.
 */
async function watchPosts(evm: Evm, from: Address, sender: string): Promise<void> {
  const posts = repriced.get(sender)!;
  let seen: bigint | undefined;
  while (posts.length > 0) {
    const latest = await evm.publicClient.getBlock().catch(() => undefined);
    const block = latest && latest.number !== seen ? latest : undefined;
    if (block) seen = block.number;
    // A block takes a sender's transactions in the order of their nonces. So the call under the
    // lowest nonce is looked at first, and while a step of its ladder could not be taken, no call
    // after it is raised: its higher fees would wait behind the lower one and weigh on the balance.
    let held = false;
    for (const post of [...posts].sort((a, b) => a.nonce - b.nonce)) {
      let receipt: Receipt | undefined;
      if (block && block.number > post.lookedAt) {
        post.lookedAt = block.number;
        try {
          receipt = await lookAt(evm, from, posts, post, block, !held);
        } catch {
          held = true;
        }
      }
      if (!receipt && Date.now() < post.giveUpAt) continue;
      posts.splice(posts.indexOf(post), 1);
      if (receipt) post.landed(receipt);
      else post.lost(new Error('no block took a version of it in the time it was given'));
    }
    if (posts.length > 0) await sleep(evm.publicClient.pollingInterval);
  }
  repriced.delete(sender);
}

/** Has the sender's watcher look after a call with a ladder, and starts the watcher when none runs. */
function watch(evm: Evm, from: Address, sender: string, post: RepricedPost): void {
  const posts = repriced.get(sender);
  if (posts) {
    posts.push(post);
    return;
  }
  repriced.set(sender, [post]);
  void watchPosts(evm, from, sender);
}

/**
 * Sends a contract call and returns its transaction hash once it is in a block. Throws when
 * the call would revert, and when it reverts in its block, which is a `RevertedCallError` that says
 * what the call used. A `NotSentError` among what it throws says that no transaction of the call is
 * with any node: none was handed over, or the one handed over never reached the node or was refused for
 * what it is (`handOverOf`).
 *
 * One address's calls are handed to the node one at a time, each with the next nonce, and
 * then wait for their blocks together. So a miner that holds several places can post for all
 * of them in the same block. A call that carries a blob and one that carries none never wait for
 * their blocks together: a node takes no transaction of one kind from an address that has one of the
 * other kind waiting.
 *
 * With `options.reprice`, a call is priced again while it waits (`Repricing`): the same call with the
 * same gas limit, and the same blob and proofs where it carries a blob, under the same nonce, at the
 * fees of the ladder's next step. A call that carries no blob goes as an EIP-1559 transaction, with no
 * blob fee. No version tips more than the cap allows. A step is not sent while the sender's balance does
 * not cover it, and none is sent once the deadline has come. A first version is watched and raised unless
 * the node's answer leaves it with no node (`firstVersion`), and until the deadline its latest version is
 * handed over again at each new block while the node does not know it. The hash returned is that of the
 * version a block took. Without `options`, a call is sent once, at the fees the node's prices give, and
 * any failure of its hand-over but one that leaves it with no node is thrown as it came.
 */
export async function sendCall(evm: Evm, from: HDAccount, contractCall: ContractCall, options: SendOptions = {}): Promise<Hex> {
  const sender = `${evm.chain.id}/${from.address.toLowerCase()}`;
  const { blob, ...call } = contractCall;
  const carriesBlob = blob !== undefined;
  const { reprice } = options;
  let post: RepricedPost | undefined;
  /** Whether the call got as far as being signed and handed to the node. */
  let handingOver = false;
  const handOver = async (): Promise<Hex> => {
    const before = waiting.get(sender);
    if (before && before.carriesBlob !== carriesBlob) await before.landed;
    // A phase can end while the cell proofs are made. They are made first, so that the estimate below
    // refuses a call that has become late before anything is sent.
    const proven = blob && evm.fusaka ? cellProven(blob) : undefined;
    let gas = options.gas;
    if (gas === undefined) {
      // The estimate runs the call with the blob's hash where the contract reads it.
      const carried = blob ? { blobs: [blob.data], kzg: viemKzg(blob.prover), maxFeePerBlobGas: await blobFeeOffer(evm) } : {};
      // A call that would revert throws here, before it takes a nonce. A public endpoint can answer
      // the estimate from a node a block or two behind the one that confirmed the call this one
      // follows, where that call's effect is missing and this one seems to revert. There a revert is
      // checked again a slot later before it counts. Anvil answers from one node, so there it counts
      // at once.
      let estimate: bigint;
      for (let rechecks = evm.chain.id === ANVIL_CHAIN_ID ? 0 : REVERT_RECHECKS; ; rechecks--) {
        try {
          estimate = await evm.publicClient.estimateContractGas({ ...call, ...carried, account: from });
          break;
        } catch (err) {
          if (rechecks === 0 || !isRevert(err)) throw err;
          await new Promise((resolve) => setTimeout(resolve, REVERT_RECHECK_MS));
        }
      }
      gas = gasLimitFor(estimate);
    }
    const counted = await evm.publicClient.getTransactionCount({ address: from.address, blockTag: 'pending' });
    const last = lastNonces.get(sender);
    const nonce = last && Date.now() - last.at < NONCE_MEMORY_MS && last.nonce >= counted ? last.nonce + 1 : counted;
    let hash: Hex;
    if (reprice) {
      // The first version's fees are read after this, so its hand-over sets the mark itself, just before
      // the node is asked.
      const first = await firstVersion(evm, from, { to: call.address, data: encodeFunctionData(call), nonce, gas }, blob, proven, reprice, () => {
        handingOver = true;
      });
      post = first;
      hash = first.versions[0]!.hash;
    } else {
      // From here on a signed transaction may reach the node, whatever is thrown.
      handingOver = true;
      hash = blob
        ? await sendBlob(evm, from, { to: call.address, data: encodeFunctionData(call), nonce, gas }, blob, undefined, proven)
        : await createWalletClient({ account: from, chain: evm.chain, transport: http(evm.url) }).writeContract({ ...call, nonce, gas });
    }
    // Only a first version takes a nonce, and it holds it also where the node's answer never came: the
    // node may hold the version. A later one is sent under the nonce of the version it replaces.
    lastNonces.set(sender, { nonce, at: Date.now() });
    return hash;
  };
  const receiptOf = async (hash: Hex): Promise<Awaited<ReturnType<typeof evm.publicClient.waitForTransactionReceipt>>> => evm.publicClient.waitForTransactionReceipt({ hash });
  let landing: ReturnType<typeof receiptOf> | undefined;
  /** The call's ladder and versions, where it has a ladder and its first version has been handed over. */
  const ladderOf = (): RepricedPost | undefined => post;
  const send = async (): Promise<Hex> => {
    const sent = await handOver();
    const ladder = ladderOf();
    if (ladder) watch(evm, from.address, sender, ladder);
    landing = ladder ? ladder.landing : receiptOf(sent);
    const before = waiting.get(sender);
    // Nothing of the answers is kept, so the chain of them does not grow with the calls sent.
    const landed = Promise.allSettled([landing, ...(before?.carriesBlob === carriesBlob ? [before.landed] : [])]).then(() => undefined);
    waiting.set(sender, { carriesBlob, landed });
    return sent;
  };
  const queued = (sendQueues.get(sender) ?? Promise.resolve()).then(send, send);
  sendQueues.set(sender, queued.catch(() => undefined));
  const hash = await queued.catch((err: unknown) => {
    // What failed before the hand-over (the blob's proofs, the estimate, the nonce, the fees of a
    // ladder's first version) left nothing with the node, and so did a hand-over that never reached the
    // node or that the node refused for what the transaction is. Any other failure in it may have: an
    // answer that never came says nothing of the request.
    throw !handingOver || handOverOf(err) === 'not sent' ? new NotSentError(call.functionName, err) : err;
  });
  const ladder = ladderOf();
  let receipt: Awaited<ReturnType<typeof receiptOf>>;
  try {
    receipt = await landing!;
  } catch (err) {
    const hashes = ladder ? ladder.versions.map((version) => version.hash) : [hash];
    throw new UnconfirmedCallError(call.functionName, hashes.at(-1)!, err, hashes);
  }
  // A block took one version of the call, which need not be the first.
  const took = receipt.transactionHash.toLowerCase();
  const version = ladder?.versions.find((each) => each.hash.toLowerCase() === took);
  if (receipt.status !== 'success') throw new RevertedCallError(call.functionName, receipt, version?.tip);
  if (!ladder) return hash;
  if (version) reprice?.landed?.(version.tip);
  return receipt.transactionHash;
}

/**
 * A call that a block took and that reverted there, with the message "<call> reverted in block <number>".
 * The call paid for the gas it used all the same: `receipt` says how much, and `tip`, where the call had a
 * ladder, is the tip for each unit of gas that the version the block took offered, the most the call paid
 * its block's builder for each.
 */
export class RevertedCallError extends Error {
  constructor(
    readonly functionName: string,
    readonly receipt: Receipt,
    readonly tip?: bigint,
  ) {
    super(`${functionName} reverted in block ${receipt.blockNumber}`);
    this.name = 'RevertedCallError';
  }
}

/**
 * A call of which no transaction is with any node: it failed before one was signed and handed to the
 * node, as where its estimate reverted or a read it needed first failed, or the one handed over never
 * reached the node or was refused for what it is (`handOverOf`). It can never land, and whatever was
 * kept for it alone can go. Any other error of a call leaves that open. `cause` is what failed, and the
 * message carries the cause's own, with every URL in it cut down to its origin. Where the cause has the
 * client library's summary and the node's own words, as `reason` reports them (src/clients/common.ts),
 * this error has them too.
 */
export class NotSentError extends Error {
  readonly shortMessage?: string;
  readonly details?: string;

  constructor(
    readonly functionName: string,
    cause: unknown,
  ) {
    super(`${functionName} was not sent: ${redactUrls(cause instanceof Error ? cause.message : String(cause))}`, { cause });
    this.name = 'NotSentError';
    const { shortMessage, details } = (cause ?? {}) as { shortMessage?: unknown; details?: unknown };
    if (typeof shortMessage === 'string') this.shortMessage = `${functionName} was not sent: ${shortMessage}`;
    if (typeof details === 'string') this.details = details;
  }
}

/**
 * A call that was sent but whose receipt never came: the wait timed out, or the node stopped
 * answering. The transaction can still land, so whatever it depends on has to be kept.
 */
export class UnconfirmedCallError extends Error {
  /** Every version of the call the node was handed, oldest first. `hash` is the last, and any of them can still land. */
  readonly hashes: readonly Hex[];

  constructor(
    readonly functionName: string,
    readonly hash: Hex,
    cause: unknown,
    hashes: readonly Hex[] = [hash],
  ) {
    super(`${functionName} was sent as ${hashes.join(', ')}, and no receipt came: ${redactUrls(cause instanceof Error ? cause.message.split('\n')[0]! : String(cause))}`);
    this.name = 'UnconfirmedCallError';
    this.hashes = hashes;
  }
}
