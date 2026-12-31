// Client for the ceremony contract and the contracts deployed with it. Testnets only: it
// works through a connection from evm.ts.
import {
  createWalletClient,
  getContractAddress,
  http,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import type { HDAccount } from 'viem/accounts';
import type { BatchWord } from './batchRecords.ts';
import { sharedBlobProver, warmUpBlobs } from './blobKzg.ts';
import { beaconUrlsOf, blobData, checkedBlobSource, encodeBlob, versionedHash, type BlobProver, type BlobSource } from './blobs.ts';
import { blobStore } from './blobStore.ts';
import { bytesToHex, equalBytes, hexToBytes } from './bytes.ts';
import { DUST_LIMIT_SATS, type Config } from './config.ts';
import { ANVIL_CHAIN_ID, hasFunction, loadArtifact, sendCall, type CarriedBlob, type Evm, type SendOptions } from './evm.ts';
import { NONCE_SIZE, PARTIAL_SIG_SIZE } from './hints.ts';
import { entryArg, SelectionClient, selectionParamsArg, type DrawnPlace, type RankedEntry, type ShownKey } from './selection.ts';

/** Where an epoch's ceremony stands. The numbers are the contract's. */
export const Status = { None: 0, Offchain: 1, Nonce: 2, Signature: 3, Finish: 4, Complete: 5, Failed: 6 } as const;

/** One epoch's ceremony. The six sets are bitmaps over ranks: bit r is the signer ranked r. */
export type CeremonyState = {
  openedAt: bigint;
  phaseEnd: bigint;
  /** The ID of the batch's first request. A batch's requests have consecutive IDs, the kept queue's first. */
  batchStart: number;
  batchCount: number;
  round: number;
  status: number;
  roundVoid: boolean;
  removed: bigint;
  nonces: bigint;
  members: bigint;
  signed: bigint;
  /** Where the batch's requests come from: the kept queue at `keptFirst`, then the open queue at `openFirst`. */
  keptFirst: number;
  keptCount: number;
  openFirst: number;
  /** Signers asked to post nonces in any of the epoch's on-chain rounds. */
  called: bigint;
};

/** What a completed epoch's committee signed for, and its ranks, as the event log keeps it. */
export type CompletedEpoch = {
  /** Zero when the seats signed off-chain, otherwise the on-chain round that completed. */
  round: number;
  /** The committee, as a bitmap over ranks. */
  members: bigint;
} & Pick<SignedBatch, 'end' | 'outputKeyX' | 'root' | 'blobHash'>;

/**
 * What the event log keeps for good of an epoch that has opened: its batch, and what it signed once it
 * has completed. The contract's own records of an epoch go to a later one.
 */
export type EpochRecord = Pick<CeremonyState, 'batchStart' | 'batchCount' | 'keptFirst' | 'keptCount' | 'openFirst'> & {
  epoch: bigint;
  /** Undefined while the epoch runs, and for one that failed. */
  completed?: CompletedEpoch;
};

export type CommitteeKey = { outputKeyX: Hex; internalKeyX: Hex; members: bigint };

/** What a completed epoch's committee signed. Everything but `end` is zero for an epoch with no deposits. */
export type SignedBatch = {
  /** The ID of the batch's first request, and how many the batch has. */
  first: bigint;
  count: number;
  /** When the epoch ended. */
  end: bigint;
  /** The committee's key. */
  outputKeyX: Hex;
  /**
   * The root of the records the committee gave its word for, and the versioned hash of the blob with
   * the batch's signatures (batchRecords.ts). Both are zero for an epoch whose signatures the ceremony
   * contract checked itself, and which it logged (`finalItems`).
   */
  root: Hex;
  blobHash: Hex;
};

/**
 * A queued deposit request. `queueId` is its position in its queue, with KEPT_QUEUE set for the
 * kept queue. `id` is the ID its batch gave it, which the transactions and the portal know it by,
 * and is absent until its batch opens.
 */
export type QueuedRequest = { id?: bigint; queueId: bigint; depositor: Address; claim: Hex; data: Uint8Array };

/** The bit a queue ID carries for the ceremony's kept queue. */
export const KEPT_QUEUE = 1n << 63n;

/** A request its batch has given an ID. */
export type BatchedRequest = QueuedRequest & { id: bigint };

/** The request a batch gave ID `id`, when the log holds it. */
export function batchedRequest(queued: QueuedRequest[], id: bigint): BatchedRequest | undefined {
  return queued.find((r): r is BatchedRequest => r.id === id);
}

/** The ID the batch `state` gives the request with queue ID `queueId`, or undefined when the batch does not hold it. */
export function batchIdOf(
  state: Pick<CeremonyState, 'batchStart' | 'batchCount' | 'keptFirst' | 'keptCount' | 'openFirst'>,
  queueId: bigint,
): bigint | undefined {
  if ((queueId & KEPT_QUEUE) !== 0n) {
    const at = Number(queueId ^ KEPT_QUEUE) - state.keptFirst;
    return at >= 0 && at < state.keptCount ? BigInt(state.batchStart + at) : undefined;
  }
  const at = Number(queueId) - state.openFirst;
  return at >= 0 && at < state.batchCount - state.keptCount ? BigInt(state.batchStart + state.keptCount + at) : undefined;
}

/** The queue ID of the request at place `index` of a batch. */
export function queueIdAt(state: Pick<CeremonyState, 'keptFirst' | 'keptCount' | 'openFirst'>, index: number): bigint {
  return index < state.keptCount ? KEPT_QUEUE | BigInt(state.keptFirst + index) : BigInt(state.openFirst + index - state.keptCount);
}

/**
 * One signer's post of nonces or partial signatures. `data` is its items, back to back, and `blob`
 * the whole blob they were posted in, which an accusation opens items from.
 */
export type Post = { round: number; rank: number; data: Uint8Array; blob: Uint8Array; blobHash: Hex };

/** An epoch's nonce posts and partial-signature posts, each oldest first, as one read of the event log shows them (`CeremonyClient.posts`). */
export type EpochPosts = { nonces: Post[]; partials: Post[] };

/**
 * A post's blob with its versioned hash, and with its commitment and proofs made already
 * (`CeremonyClient.readyPost`): sending it takes no time for them.
 */
export type ReadyPost = { blob: CarriedBlob; blobHash: Hex };

/**
 * Refuses a chain whose blobs the client could not read. Every round's posts and every batch's
 * signatures are in blobs, and off a local chain only a beacon node serves them. A client that reads
 * none of them misses every on-chain round, so it is told as it starts and not at its first deadline.
 * @param setting The beacon URLs the client was given, as AZAD_BEACON_URL holds them
 */
export function requireBeaconNode(evm: Pick<Evm, 'chain'>, setting: string | undefined): void {
  if (evm.chain.id !== ANVIL_CHAIN_ID && beaconUrlsOf(setting).length === 0) {
    throw new Error(`Reading a blob on ${evm.chain.name} takes a beacon node: set AZAD_BEACON_URL, and check the node with "npm run testnet:beacon"`);
  }
}

/** What the deployed contracts fix for every epoch. */
export type Protocol = {
  chainId: bigint;
  ceremony: Address;
  seats: number;
  standbys: number;
  depositUnitSats: bigint;
  /** The value of each operator's ticket, and of the connector its claim makes. */
  ticketSats: bigint;
  dustLimitSats: bigint;
  /**
   * STUB: the stand-in operators' output scripts, in their fixed order. Empty in stage 2, where
   * operators register over time and a request's operators are read with its batch.
   */
  operatorScripts: Uint8Array[];
  /** STUB: the stub verifier's x-only key. */
  verifierKey: Uint8Array;
  /** How many blocks a claim waits before its payout may be mined. */
  waitingBlocks: number;
  /** How many signatures the committee makes for each deposit request. */
  signaturesPerRequest: number;
  /**
   * The bridge version's stage: 1 for the stub transaction set, 2 for the one whose claims are
   * cancelled by garbled circuits (ChallengeSet).
   */
  stage: 1 | 2;
  /** How many operators' tickets a deposit pays: every operator in stage 1, the request's drawn operators in stage 2. */
  ticketsPerDeposit: number;
};

/** Whether a transaction-set contract is stage 2's: only ChallengeSet answers `OPERATORS_PER_REQUEST`. */
export function isStage2Set(evm: Evm, transactions: Address): Promise<boolean> {
  return hasFunction(evm, transactions, 'ChallengeSet', 'OPERATORS_PER_REQUEST');
}

/** What a deposit costs its depositor besides the fee: the deposit unit and the tickets it pays. */
export function protocolDepositCost(protocol: Pick<Protocol, 'depositUnitSats' | 'ticketSats' | 'ticketsPerDeposit'>): bigint {
  return protocol.depositUnitSats + protocol.ticketSats * BigInt(protocol.ticketsPerDeposit);
}

/**
 * An accusation that the nonce `rank` posted for message `index` is not two curve points, with the
 * opening that shows it in the signer's blob (src/blobs.ts).
 */
export type NonceAccusation = { rank: number; index: number; nonce: Uint8Array; opening: Uint8Array };

/**
 * What `accusePartialSignature` takes. Byte fields are raw bytes here. Each posted item comes with the
 * opening that shows it in its signer's blob (src/blobs.ts).
 */
export type PartialAccusation = {
  rank: number;
  index: number;
  s: Uint8Array;
  signatureOpening: Uint8Array;
  nonces: Uint8Array;
  nonceOpenings: Uint8Array[];
  depositor: Address;
  claim: Hex;
  request: Uint8Array;
  /** What the bridge version needs besides the request to work the message out. Empty when omitted. */
  context?: Uint8Array;
};

const hex =(b: Uint8Array): Hex => `0x${bytesToHex(b)}`;

/** The ranks in a bitmap, best first. */
export function ranksOf(set: bigint): number[] {
  const ranks: number[] = [];
  for (let rank = 0; set >> BigInt(rank) !== 0n; rank++) {
    if ((set >> BigInt(rank)) & 1n) ranks.push(rank);
  }
  return ranks;
}

export class CeremonyClient {
  readonly #abi = loadArtifact('Ceremony').abi;
  readonly #emitterAbi = loadArtifact('StubEmitter').abi;
  readonly #transactionsAbi = loadArtifact('StubWithdrawalSet').abi;
  #protocol: Promise<Protocol> | undefined;
  #offchainTime: Promise<bigint> | undefined;
  #nonceTime: Promise<bigint> | undefined;
  #finishTime: Promise<bigint> | undefined;
  #readyPool: Promise<number> | undefined;
  #wordFirst: Promise<boolean> | undefined;
  /** Each opened epoch's places, by epoch. */
  readonly #signers = new Map<bigint, DrawnPlace[]>();
  /** Makes the commitments and proofs of the blobs this client sends and opens. */
  readonly prover: BlobProver = sharedBlobProver();
  /**
   * Where the rounds' posts are read from. Each blob is checked against its versioned hash, and kept in
   * memory alone: a round's posts are many and are needed only while the round lasts, and a round
   * anyone can force on chain must not fill a client's disk.
   */
  readonly blobs: BlobSource;
  /**
   * Where a batch's blob is read from, checked the same way: through the client's folder of blobs where
   * it has one (`Evm.blobFolder`), so the signatures a deposit mints and is challenged with outlast the
   * beacon nodes' copy of them.
   */
  readonly #batchBlobs: BlobSource;

  private constructor(
    readonly evm: Evm,
    readonly address: Address,
    /** The selection contract this ceremony controls. */
    readonly selection: SelectionClient,
    /** STUB: tallies rewards and nothing else. */
    readonly emitter: Address,
    /** STUB withdrawal path: each operator's claim, delayed payout and cancel. */
    readonly transactions: Address,
  ) {
    this.blobs = checkedBlobSource(evm.blobs, this.prover);
    this.#batchBlobs = blobStore({ source: evm.blobs, prover: this.prover, folder: evm.blobFolder });
  }

  /**
   * Deploys the signature checks, the stub transaction set, the stub emitter, the selection
   * contract and the ceremony contract. The selection contract and the emitter name the
   * ceremony contract when they are built, so its address is worked out before it exists. Then
   * readies the local chain for the blobs the signers post in.
   */
  static async deploy(evm: Evm, deployer: HDAccount, config: Config): Promise<CeremonyClient> {
    const wallet = createWalletClient({ account: deployer, chain: evm.chain, transport: http(evm.url) });
    // Five deployments in a row, each with the next nonce: the ceremony contract is the fifth.
    // A node's count can lag a deployment that has just landed, so it is read once, here.
    const first = await evm.publicClient.getTransactionCount({ address: deployer.address, blockTag: 'pending' });
    const ceremonyAddress = getContractAddress({ from: deployer.address, nonce: BigInt(first + 4) });
    let nonce = first;
    const deployOne = async (name: string, args: unknown[]): Promise<Address> => {
      const { abi, bytecode } = loadArtifact(name);
      const hash = await wallet.deployContract({ abi, bytecode, args, nonce: nonce++ });
      const receipt = await evm.publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed`);
      return receipt.contractAddress;
    };

    const checks = await deployOne('SignatureChecks', []);
    const transactions = await deployOne('StubWithdrawalSet', [
      config.depositUnitSats,
      config.ticketSats,
      DUST_LIMIT_SATS,
      config.operatorScripts.map(hex),
      hex(config.verifierKey),
      config.waitingBlocks,
    ]);
    const emitter = await deployOne('StubEmitter', [ceremonyAddress]);
    const s = config.selection;
    const selection = await deployOne('Selection', [
      ceremonyAddress,
      selectionParamsArg(s),
      // Stage 1 has no operator list: its operators are the stub's fixed ones.
      { register: zeroAddress, places: 0, initialDifficulty: 0n },
    ]);
    const c = config.ceremony;
    const ceremony = await deployOne('Ceremony', [
      {
        selection,
        checks,
        transactions,
        emitter,
        seats: config.seats,
        standbys: config.standbys,
        offchainTime: BigInt(c.offchainTimeSec),
        nonceTime: BigInt(c.nonceTimeSec),
        signatureTime: BigInt(c.signatureTimeSec),
        finishTime: BigInt(c.finishTimeSec),
        batchCap: c.batchCap,
        openGas: BigInt(c.openGas),
        seatReward: c.seatReward,
        poolReward: c.poolReward,
        standbyReward: c.standbyReward,
        readyPool: c.readyPool,
        keptShareBps: c.keptShareBps,
        recordEpochs: c.recordEpochs,
        // Stage 1's committees give no word for a batch, so its signatures wait for none.
        wordFirst: false,
      },
    ]);
    if (ceremony.toLowerCase() !== ceremonyAddress.toLowerCase()) {
      throw new Error('The ceremony contract did not land at the address the other contracts were given');
    }
    await warmUpBlobs(evm, deployer, sharedBlobProver());
    return new CeremonyClient(evm, ceremony, SelectionClient.attach(evm, ceremony, selection), emitter, transactions);
  }

  /** Connects to a deployed ceremony contract and reads which contracts it was built with. */
  static async attach(evm: Evm, address: Address): Promise<CeremonyClient> {
    const abi = loadArtifact('Ceremony').abi;
    const read = (functionName: string): Promise<unknown> => evm.publicClient.readContract({ address, abi, functionName });
    const [selection, emitter, transactions] = (await Promise.all([read('SELECTION'), read('EMITTER'), read('TRANSACTIONS')])) as Address[];
    return new CeremonyClient(evm, address, SelectionClient.attach(evm, address, selection!), emitter!, transactions!);
  }

  /** What the deployed contracts fix for every epoch. Read from the chain once, and again after a read that failed. */
  protocol(): Promise<Protocol> {
    this.#protocol ??= this.#readProtocol();
    this.#protocol.catch(() => (this.#protocol = undefined));
    return this.#protocol;
  }

  /** How long the seats have to sign off-chain, in seconds. Read from the chain once, and again after a read that failed. */
  offchainTime(): Promise<bigint> {
    this.#offchainTime ??= this.#read('OFFCHAIN_TIME', []) as Promise<bigint>;
    this.#offchainTime.catch(() => (this.#offchainTime = undefined));
    return this.#offchainTime;
  }

  /** The length of a nonce phase, in seconds. Read from the chain once, and again after a read that failed. */
  nonceTime(): Promise<bigint> {
    this.#nonceTime ??= this.#read('NONCE_TIME', []) as Promise<bigint>;
    this.#nonceTime.catch(() => (this.#nonceTime = undefined));
    return this.#nonceTime;
  }

  /**
   * The length of a finish window, in seconds, which is also how long after an epoch failed its
   * last round's posts can still be accused. Read from the chain once, and again after a read that failed.
   */
  finishTime(): Promise<bigint> {
    this.#finishTime ??= this.#read('FINISH_TIME', []) as Promise<bigint>;
    this.#finishTime.catch(() => (this.#finishTime = undefined));
    return this.#finishTime;
  }

  /**
   * How many standbys post nonces beside the seats in a round's first nonce phase: the contract's ready
   * pool. Read from the chain once, and again after a read that failed.
   */
  readyPool(): Promise<number> {
    this.#readyPool ??= (this.#read('READY_POOL', []) as Promise<number | bigint>).then(Number);
    this.#readyPool.catch(() => (this.#readyPool = undefined));
    return this.#readyPool;
  }

  /**
   * Whether the contract takes a batch's final signatures only once its committee's word has had its
   * time (`submitFinal`). Read from the chain once, and again after a read that failed.
   */
  wordFirst(): Promise<boolean> {
    this.#wordFirst ??= this.#read('WORD_FIRST', []) as Promise<boolean>;
    this.#wordFirst.catch(() => (this.#wordFirst = undefined));
    return this.#wordFirst;
  }

  async #readProtocol(): Promise<Protocol> {
    if (await isStage2Set(this.evm, this.transactions)) return this.#readStage2Protocol();
    const set = (functionName: string, args: unknown[] = []): Promise<unknown> =>
      this.evm.publicClient.readContract({ address: this.transactions, abi: this.#transactionsAbi, functionName, args });
    const [chainId, seats, standbys, depositUnit, ticket, dustLimit, operators, verifierKey, waitingBlocks, perRequest] = await Promise.all([
      this.evm.publicClient.getChainId(),
      this.#read('SEATS', []),
      this.#read('STANDBYS', []),
      set('DEPOSIT_UNIT'),
      set('TICKET'),
      set('DUST_LIMIT'),
      set('operatorCount'),
      set('VERIFIER_KEY'),
      set('WAITING_BLOCKS'),
      set('signaturesPerRequest'),
    ]);
    const scripts = await Promise.all(Array.from({ length: Number(operators) }, (_, i) => set('operatorScript', [BigInt(i)])));
    return {
      chainId: BigInt(chainId),
      ceremony: this.address,
      seats: Number(seats),
      standbys: Number(standbys),
      depositUnitSats: BigInt(depositUnit as bigint),
      ticketSats: BigInt(ticket as bigint),
      dustLimitSats: BigInt(dustLimit as bigint),
      operatorScripts: (scripts as Hex[]).map((script) => hexToBytes(script.slice(2))),
      verifierKey: hexToBytes((verifierKey as Hex).slice(2)),
      waitingBlocks: Number(waitingBlocks),
      signaturesPerRequest: Number(perRequest),
      stage: 1,
      ticketsPerDeposit: Number(operators),
    };
  }

  /**
   * Stage 2's transaction set (ChallengeSet): a request pays a ticket to each of its drawn
   * operators, and there is no stub verifier. The waiting period is the claim connector's.
   */
  async #readStage2Protocol(): Promise<Protocol> {
    const abi = loadArtifact('ChallengeSet').abi;
    const set = (functionName: string, args: unknown[] = []): Promise<unknown> =>
      this.evm.publicClient.readContract({ address: this.transactions, abi, functionName, args });
    const [chainId, seats, standbys, depositUnit, ticket, dustLimit, firstWait, perRequest, perDeposit] = await Promise.all([
      this.evm.publicClient.getChainId(),
      this.#read('SEATS', []),
      this.#read('STANDBYS', []),
      set('DEPOSIT_UNIT'),
      set('TICKET'),
      set('DUST_LIMIT'),
      set('FIRST_WAIT_BLOCKS'),
      set('signaturesPerRequest'),
      set('OPERATORS_PER_REQUEST'),
    ]);
    return {
      chainId: BigInt(chainId),
      ceremony: this.address,
      seats: Number(seats),
      standbys: Number(standbys),
      depositUnitSats: BigInt(depositUnit as bigint),
      ticketSats: BigInt(ticket as bigint),
      dustLimitSats: BigInt(dustLimit as bigint),
      operatorScripts: [],
      verifierKey: new Uint8Array(0),
      waitingBlocks: Number(firstWait),
      signaturesPerRequest: Number(perRequest),
      stage: 2,
      ticketsPerDeposit: Number(perDeposit),
    };
  }

  /** The connector key the transaction-set contract holds for a committee key, or zero when it holds none. */
  async connectorKey(outputKeyX: Hex): Promise<Hex> {
    return (await this.evm.publicClient.readContract({
      address: this.transactions,
      abi: this.#transactionsAbi,
      functionName: 'connectorKey',
      args: [outputKeyX],
    })) as Hex;
  }

  /**
   * Shows the transaction-set contract a committee's connector key, which it needs to work out
   * the payout and cancel messages. Anyone may send it; the contract checks the hint itself.
   */
  registerConnector(from: HDAccount, outputKeyX: Hex, hintX: bigint, hintY: bigint): Promise<Hex> {
    return sendCall(this.evm, from, {
      address: this.transactions,
      abi: this.#transactionsAbi,
      functionName: 'registerConnector',
      args: [outputKeyX, hintX, hintY],
    });
  }

  // -------------------- epoch --------------------

  /** Whether mining for the first epoch has been opened. */
  async started(): Promise<boolean> {
    return (await this.#read('started', [])) as boolean;
  }

  start(from: HDAccount): Promise<Hex> {
    return this.#send(from, 'start', []);
  }

  /** Ends the current epoch, whether it completed or failed, and opens the next one's ceremony. */
  advance(from: HDAccount): Promise<Hex> {
    return this.#send(from, 'advance', []);
  }

  // -------------------- depositor --------------------

  /** Queues a deposit request and returns its queue ID. Its batch gives it its ID when it opens. */
  async request(from: HDAccount, claim: Hex, data: Uint8Array): Promise<bigint> {
    const hash = await this.#send(from, 'request', [claim, hex(data)]);
    const receipt = await this.evm.publicClient.getTransactionReceipt({ hash });
    const [log] = parseEventLogs({ abi: this.#abi, logs: receipt.logs, eventName: 'DepositRequested' }) as unknown as {
      args: { queueId: bigint };
    }[];
    if (!log) throw new Error('The request was not queued');
    return log.args.queueId;
  }

  // -------------------- signers --------------------

  /**
   * Makes a post's blob with its commitment and the proofs its transaction carries, ahead of the moment
   * it is sent. They take seconds to make, which a post that must land in a phase's first block does
   * not have once the phase has opened.
   */
  readyPost(items: Uint8Array): ReadyPost {
    const made = this.prover;
    const encoded = encodeBlob(items);
    const commitment = made.commitment(encoded);
    // A chain's nodes take a proof for each cell, or one proof a blob that the send makes itself.
    const cellProofs = this.evm.fusaka ? made.cellProofs(encoded) : undefined;
    // The send asks its blob's prover for both again, and is given what was made here.
    const prover: BlobProver = {
      commitment: (blob) => (equalBytes(blob, encoded) ? commitment : made.commitment(blob)),
      blobProof: (blob, of) => made.blobProof(blob, of),
      cellProofs: (blob) => (cellProofs && equalBytes(blob, encoded) ? cellProofs : made.cellProofs(blob)),
      pointProof: (blob, point) => made.pointProof(blob, point),
    };
    return { blob: { data: hex(encoded), prover }, blobHash: hex(versionedHash(commitment)) };
  }

  /**
   * Posts a signer's nonces in a blob, from the account that holds its place.
   * @param nonces The nonces, or the post made ready from them (`readyPost`)
   * @param options How the call is sent: its ladder, and its gas limit where it is sent before its phase opens and cannot be estimated
   */
  postNonces(from: HDAccount, epoch: bigint, round: number, rank: number, nonces: Uint8Array | ReadyPost, options?: SendOptions): Promise<Hex> {
    return this.#sendInBlob(from, 'postNonces', [epoch, round, rank], nonces, options);
  }

  /**
   * Posts a committee member's partial signatures in a blob, from the account that holds its place.
   * @param options How the call is sent: its ladder
   */
  postPartialSignatures(from: HDAccount, epoch: bigint, round: number, rank: number, signatures: Uint8Array, options?: SendOptions): Promise<Hex> {
    return this.#sendInBlob(from, 'postPartialSignatures', [epoch, round, rank], signatures, options);
  }

  /**
   * Aggregates the committee's key from its members' keys for the epoch, with the entries behind
   * their places, in `sortedRanks`'s order.
   */
  async aggregateKey(from: HDAccount, epoch: bigint, sortedRanks: number[], hints: bigint[]): Promise<Hex> {
    return this.#send(from, 'aggregateKey', [epoch, await this.#committeeKeys(epoch, sortedRanks, hints)]);
  }

  /**
   * Completes an epoch with no deposits with the heartbeat signatures of its members' miners, in the
   * order of their ranks, 64 bytes each (`heartbeatSignature`).
   */
  completeIdle(from: HDAccount, epoch: bigint, signatures: Uint8Array[]): Promise<Hex> {
    const halves = signatures.map((s) => [hex(s.subarray(0, 32)), hex(s.subarray(32, 64))]);
    return this.#send(from, 'completeIdle', [epoch, halves]);
  }

  /**
   * Completes an epoch with deposits on its committee's word, in the transaction that carries the
   * batch's blob. The key data is as for `submitFinal`.
   * @param signature The committee's signature of `batchMessage` under its internal key, the aggregate
   *        of its members' keys before the Taproot tweak: r, s and the y coordinate of R, which follow
   *        the message in what `finalSignatureItem` gives
   * @param options How the call is sent: its ladder
   */
  async completeBatch(
    from: HDAccount,
    epoch: bigint,
    word: BatchWord,
    signature: Uint8Array,
    sortedRanks: number[] = [],
    hints: bigint[] = [],
    options?: SendOptions,
  ): Promise<Hex> {
    const parts = [0, 32, 64].map((at) => hex(signature.subarray(at, at + 32)));
    const committee = await this.#committeeKeys(epoch, sortedRanks, hints);
    const blob = { data: hex(word.blob), prover: this.prover };
    return sendCall(
      this.evm,
      from,
      {
        address: this.address,
        abi: this.#abi,
        functionName: 'completeBatch',
        args: [epoch, word.root, word.blobHash, parts, committee],
        blob,
      },
      options,
    );
  }

  /**
   * Posts the final signatures, which the contract takes in increasing order of message
   * (`finalSignatureItems`). When the contract does not hold the committee's key yet, it
   * aggregates it in the same transaction from `sortedRanks` and `hints`; when it does, both
   * are ignored and can be left out.
   */
  async submitFinal(from: HDAccount, epoch: bigint, items: Uint8Array, sortedRanks: number[] = [], hints: bigint[] = []): Promise<Hex> {
    return this.#send(from, 'submitFinal', [epoch, hex(items), await this.#committeeKeys(epoch, sortedRanks, hints)]);
  }

  /** Accuses a signer of one nonce that is not two curve points. */
  accuseNonce(from: HDAccount, epoch: bigint, accusation: NonceAccusation): Promise<Hex> {
    const { rank, index, nonce, opening } = accusation;
    return this.#send(from, 'accuseNonce', [epoch, { rank, index: BigInt(index), nonce: hex(nonce), opening: hex(opening) }]);
  }

  async accusePartialSignature(from: HDAccount, epoch: bigint, accusation: PartialAccusation): Promise<Hex> {
    const place = await this.#place(epoch, accusation.rank);
    return this.#send(from, 'accusePartialSignature', [
      epoch,
      {
        rank: accusation.rank,
        index: BigInt(accusation.index),
        s: hex(accusation.s),
        signatureOpening: hex(accusation.signatureOpening),
        nonces: hex(accusation.nonces),
        nonceOpenings: accusation.nonceOpenings.map(hex),
        depositor: accusation.depositor,
        claim: accusation.claim,
        request: hex(accusation.request),
        context: hex(accusation.context ?? new Uint8Array(0)),
        signer: entryArg(place),
        key: place.shown,
      },
    ]);
  }

  /** Pays the rewards of the places `ranks` names, each to the miner that holds it. */
  claimRewards(from: HDAccount, epoch: bigint, ranks: number[]): Promise<Hex> {
    return this.#send(from, 'claimRewards', [epoch, ranks.reduce((set, rank) => set | (1n << BigInt(rank)), 0n)]);
  }

  // -------------------- views --------------------

  async ceremonyEpoch(): Promise<bigint> {
    return (await this.#read('ceremonyEpoch', [])) as bigint;
  }

  /**
   * An epoch's ceremony as it stands by the chain's clock now. The contract keeps it until a later epoch
   * takes its storage, and this view and the others of an epoch then revert. `epochRecord` gives what
   * the log keeps for good.
   *
   * With `block` it is the ceremony as it stood in that block, by that block's time. A client that acts
   * on a state and on `nonceBlob` reads both at one block: a public endpoint can answer one call from a
   * node a phase behind the one that answered another, and the two answers would then describe two
   * rounds.
   */
  async stateOf(epoch: bigint, block?: bigint): Promise<CeremonyState> {
    return (await this.#read('stateOf', [epoch], block)) as CeremonyState;
  }

  /** What the event log keeps of an epoch, or undefined for one it does not show open. */
  async epochRecord(epoch: bigint): Promise<EpochRecord | undefined> {
    return (await this.epochRecords()).find((r) => r.epoch === epoch);
  }

  /** What the event log keeps of every epoch that has opened, oldest first. */
  async epochRecords(): Promise<EpochRecord[]> {
    type Opened = { epoch: bigint; batchStart: bigint; batchCount: bigint; keptFirst: bigint; keptCount: bigint; openFirst: bigint };
    const records = ((await this.#events('EpochOpened')) as { args: Opened }[]).map(
      ({ args }): EpochRecord => ({
        epoch: args.epoch,
        batchStart: Number(args.batchStart),
        batchCount: Number(args.batchCount),
        keptFirst: Number(args.keptFirst),
        keptCount: Number(args.keptCount),
        openFirst: Number(args.openFirst),
      }),
    );
    const byEpoch = new Map(records.map((r) => [r.epoch, r]));
    const words = new Map(
      ((await this.#events('BatchSigned')) as { args: { epoch: bigint; root: Hex; blobHash: Hex } }[]).map(({ args }) => [args.epoch, args]),
    );
    const completions = (await this.#events('CeremonyCompleted')) as {
      args: { epoch: bigint; round: number; members: bigint; outputKeyX: Hex; epochEnd: bigint };
    }[];
    for (const { args } of completions) {
      const record = byEpoch.get(args.epoch);
      const word = words.get(args.epoch);
      if (!record) continue;
      record.completed = {
        round: args.round,
        members: args.members,
        end: args.epochEnd,
        outputKeyX: args.outputKeyX,
        root: word?.root ?? zeroHash,
        blobHash: word?.blobHash ?? zeroHash,
      };
    }
    return records;
  }

  async messageCount(epoch: bigint): Promise<number> {
    return Number((await this.#read('messageCount', [epoch])) as bigint);
  }

  /** What a completed epoch's committee signed. Throws for an epoch that has not completed. */
  async signedBatch(epoch: bigint): Promise<SignedBatch> {
    const batch = (await this.#read('signedBatch', [epoch])) as Omit<SignedBatch, 'first' | 'count' | 'end'> & { first: bigint | number; count: number; end: bigint };
    return { ...batch, first: BigInt(batch.first), count: Number(batch.count) };
  }

  /** The last key stored for an accusation in an epoch, and the committee it was aggregated for. */
  async committeeKey(epoch: bigint): Promise<CommitteeKey> {
    const [key, members] = (await this.#read('committeeKey', [epoch])) as [{ outputKeyX: Hex; internalKeyX: Hex }, bigint];
    return { outputKeyX: key.outputKeyX, internalKeyX: key.internalKeyX, members };
  }

  /** How many requests each queue has ever held. */
  async queueLengths(): Promise<{ open: bigint; kept: bigint }> {
    const [open, kept] = (await this.#read('queueLengths', [])) as [bigint, bigint];
    return { open, kept };
  }

  /**
   * The versioned hash of the blob a signer last posted its nonces of an epoch in, as the contract holds
   * it: as of block `block` where one is given, and else the node's latest. Zero where the signer holds
   * no nonce that has never signed.
   */
  async nonceBlob(epoch: bigint, rank: number, block?: bigint): Promise<Hex> {
    return (await this.#read('nonceBlob', [epoch, BigInt(rank)], block)) as Hex;
  }

  /** What a rank earns in a completed epoch, and whether it has been paid. */
  async rewardOf(epoch: bigint, rank: number): Promise<{ amount: bigint; claimed: boolean }> {
    const [amount, claimed] = (await this.#read('rewardOf', [epoch, rank])) as [bigint, boolean];
    return { amount, claimed };
  }

  /** STUB: the tAZAD an address has been paid in rewards, in its smallest units, as the stand-in emitter records it. */
  async earned(account: Address): Promise<bigint> {
    return (await this.evm.publicClient.readContract({
      address: this.emitter,
      abi: this.#emitterAbi,
      functionName: 'earned',
      args: [account],
    })) as bigint;
  }

  // -------------------- what was posted --------------------

  /**
   * Every deposit request ever queued, in the order they were posted, each with the ID its batch
   * gave it once its batch opened. The IDs come from the epochs' `EpochOpened` logs, which say
   * where each batch's requests come from.
   */
  async requests(): Promise<QueuedRequest[]> {
    const logs = (await this.#events('DepositRequested')) as { args: { queueId: bigint; depositor: Address; claim: Hex; request: Hex } }[];
    const requests: QueuedRequest[] = logs.map((l) => ({
      queueId: l.args.queueId,
      depositor: l.args.depositor,
      claim: l.args.claim,
      data: hexToBytes(l.args.request.slice(2)),
    }));
    const byQueue = new Map(requests.map((r) => [r.queueId, r]));
    const opened = (await this.#events('EpochOpened')) as {
      args: { batchStart: bigint; batchCount: bigint; keptFirst: bigint; keptCount: bigint; openFirst: bigint };
    }[];
    for (const { args } of opened) {
      const batch = { keptFirst: Number(args.keptFirst), keptCount: Number(args.keptCount), openFirst: Number(args.openFirst) };
      for (let i = 0; i < Number(args.batchCount); i++) {
        const request = byQueue.get(queueIdAt(batch, i));
        if (request) request.id = args.batchStart + BigInt(i);
      }
    }
    return requests;
  }

  /** Every nonce post of an epoch, oldest first. A signer's latest post is the one that counts. */
  noncePosts(epoch: bigint): Promise<Post[]> {
    return this.#posts(epoch, 'NoncesPosted', NONCE_SIZE);
  }

  /** Every partial-signature post of an epoch, oldest first. */
  partialPosts(epoch: bigint): Promise<Post[]> {
    return this.#posts(epoch, 'PartialSignaturesPosted', PARTIAL_SIG_SIZE);
  }

  /**
   * Every nonce post and every partial-signature post of an epoch, from one read of the event log. A read
   * holds every log up to the block it ends at, so each partial-signature post it shows comes with every
   * nonce post made before it. `noncePosts` and `partialPosts` read the log once each, and the two reads
   * can end at different blocks.
   */
  async posts(epoch: bigint): Promise<EpochPosts> {
    const logs = await this.evm.logs(this.address);
    const [nonces, partials] = await Promise.all([
      this.#postsIn(logs, epoch, 'NoncesPosted', NONCE_SIZE),
      this.#postsIn(logs, epoch, 'PartialSignaturesPosted', PARTIAL_SIG_SIZE),
    ]);
    return { nonces, partials };
  }

  /**
   * The final signatures of an epoch whose signatures the contract checked itself: for each one, its
   * message, r, s, and the y coordinate of R, in increasing order of message. The contract does not
   * store them; the call that completes such an epoch logs them, and an epoch completes once.
   */
  async finalItems(epoch: bigint): Promise<Uint8Array> {
    const logs = (await this.#events('FinalSignatures')) as { args: { epoch: bigint; items: Hex } }[];
    const log = logs.find((l) => l.args.epoch === epoch);
    if (!log) throw new Error(`Epoch ${epoch} did not complete with its signatures in the log`);
    return hexToBytes(log.args.items.slice(2));
  }

  /**
   * The blob with the signatures of a batch whose epoch ended on its committee's word (batchRecords.ts).
   * A client with a folder of blobs finds it there once it has read it, and a read whose blob cannot be
   * kept in the folder fails.
   */
  async batchBlob(epoch: bigint): Promise<Uint8Array> {
    const logs = (await this.#events('BatchSigned')) as { args: { epoch: bigint; blobHash: Hex }; blockNumber: bigint }[];
    const log = logs.find((l) => l.args.epoch === epoch);
    if (!log) throw new Error(`Epoch ${epoch} did not complete on its committee's word`);
    return this.#batchBlobs.blob(log.args.blobHash, log.blockNumber);
  }

  /** Gas used by a transaction, for the measurements. */
  async gasUsed(hash: Hex): Promise<bigint> {
    return (await this.evm.publicClient.getTransactionReceipt({ hash })).gasUsed;
  }

  // -------------------- internals --------------------

  /** A view of the ceremony contract, as of block `blockNumber` where one is given and else the node's latest. */
  #read(functionName: string, args: unknown[], blockNumber?: bigint): Promise<unknown> {
    return this.evm.publicClient.readContract({ address: this.address, abi: this.#abi, functionName, args, blockNumber });
  }

  /**
   * An opened epoch's places, best first, as the selection contract's draw holds them: each with
   * its entry and the key its check-in showed. A draw does not change once its epoch has
   * opened, so they are read once.
   */
  async signersOf(epoch: bigint): Promise<DrawnPlace[]> {
    const known = this.#signers.get(epoch);
    if (known) return known;
    const places = await this.selection.openedPlaces(epoch);
    this.#signers.set(epoch, places);
    return places;
  }

  /**
   * The credits behind the places removed for a fault so far in `epoch`, the latest one opened, and in the
   * one before it. The next opening cancels those that are not cancelled yet, and takes their picks out
   * of the draw of the epoch it opens.
   */
  async faultedCredits(epoch: bigint): Promise<bigint[]> {
    const credits: bigint[] = [];
    for (const each of [epoch, epoch - 1n]) {
      if (each < 1n) continue;
      const { removed } = await this.stateOf(each);
      if (removed === 0n) continue;
      // A place that no credit held counts as removed too.
      const places = await this.signersOf(each);
      credits.push(...ranksOf(removed).flatMap((rank) => (places[rank] ? [places[rank].credit] : [])));
    }
    return credits;
  }

  async #place(epoch: bigint, rank: number): Promise<DrawnPlace> {
    const place = (await this.signersOf(epoch))[rank];
    if (!place) throw new Error(`Epoch ${epoch}'s draw has no place ${rank}`);
    return place;
  }

  /** What aggregating the key of the members in `sortedRanks` takes: their entries and keys, with the hints. */
  async #committeeKeys(
    epoch: bigint,
    sortedRanks: number[],
    hints: bigint[],
  ): Promise<{ sortedRanks: number[]; hints: bigint[]; signers: RankedEntry[]; keys: ShownKey[] }> {
    const places = await Promise.all(sortedRanks.map((rank) => this.#place(epoch, rank)));
    return { sortedRanks, hints, signers: places.map(entryArg), keys: places.map((place) => place.shown) };
  }

  async #events(eventName: string): Promise<unknown[]> {
    const logs = await this.evm.logs(this.address);
    return parseEventLogs({ abi: this.#abi as Abi, logs, eventName }) as unknown[];
  }

  #send(from: HDAccount, functionName: string, args: unknown[]): Promise<Hex> {
    return sendCall(this.evm, from, { address: this.address, abi: this.#abi, functionName, args });
  }

  /**
   * Sends a post in a blob: its items, or the post made ready from them. The call names the blob's
   * versioned hash after `args`, which the contract checks it carries.
   */
  #sendInBlob(from: HDAccount, functionName: string, args: unknown[], post: Uint8Array | ReadyPost, options?: SendOptions): Promise<Hex> {
    let ready: ReadyPost;
    if (post instanceof Uint8Array) {
      const encoded = encodeBlob(post);
      ready = { blob: { data: hex(encoded), prover: this.prover }, blobHash: hex(versionedHash(this.prover.commitment(encoded))) };
    } else {
      ready = post;
    }
    return sendCall(this.evm, from, { address: this.address, abi: this.#abi, functionName, args: [...args, ready.blobHash], blob: ready.blob }, options);
  }

  /**
   * An epoch's posts of one kind, oldest first. A post's items are the start of its blob's data, as many
   * as the epoch has messages.
   */
  async #posts(epoch: bigint, eventName: string, itemSize: number): Promise<Post[]> {
    return this.#postsIn(await this.evm.logs(this.address), epoch, eventName, itemSize);
  }

  /** An epoch's posts of one kind among `logs`, the ceremony contract's, oldest first, as `#posts` makes them. */
  async #postsIn(logs: Log[], epoch: bigint, eventName: string, itemSize: number): Promise<Post[]> {
    const parsed = parseEventLogs({ abi: this.#abi as Abi, logs, eventName }) as unknown as {
      args: { epoch: bigint; round: number; rank: number; blobHash: Hex };
      blockNumber: bigint;
    }[];
    const of = parsed.filter((l) => l.args.epoch === epoch);
    if (of.length === 0) return [];
    const size = (await this.messageCount(epoch)) * itemSize;
    return Promise.all(
      of.map(async ({ args: { round, rank, blobHash }, blockNumber }) => {
        const blob = await this.blobs.blob(blobHash, blockNumber);
        return { round, rank, data: blobData(blob).slice(0, size), blob, blobHash };
      }),
    );
  }
}
