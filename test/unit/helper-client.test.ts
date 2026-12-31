// The helper client's turns (src/clients/helperClient.ts) against made-up contracts and a made-up relay: a
// ceremony whose state a test sets block by block, a selection contract that keeps the seed of the epoch
// being mined, a portal with a check window, and calls that land, fail or wait. A batch's messages and its
// records are made up too. The committees' keys, nonces and partial signatures are real. No relay or disk
// is used, and no KZG proof is made. Where a test follows the committee's word through the send layer
// (src/evm.ts), a made-up node takes it.
import { setTimeout as sleep } from 'node:timers/promises';
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { fromRlp, keccak256, parseTransaction, toRlp, TransactionNotFoundError, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { describe, expect, it, vi } from 'vitest';
import { batchMessage } from '../../src/batchRecords.ts';
import { CELLS_PER_BLOB, elementPoint, encodeBlob, G1_SIZE, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex, concatBytes } from '../../src/bytes.ts';
import { Status, type CeremonyClient, type CeremonyState, type Post, type Protocol, type SignedBatch } from '../../src/ceremonyClient.ts';
import {
  committeeOf,
  heartbeatSignature,
  heartbeatTopic,
  offchainNonceTopic,
  offchainPartialTopic,
  placeLabel,
  wordNonceTopic,
  wordPartialTopic,
  type RankedCommittee,
} from '../../src/ceremonyParts.ts';
import { DEFAULT_HELPER_SEED_WAIT_BLOCKS, HelperClient, otherClientsRole, type HelperClientOptions } from '../../src/clients/helperClient.ts';
import { DEFAULT_POST_TIP_CAP, DEFAULT_POST_WAIT_MS } from '../../src/clients/signerClient.ts';
import { DUST_LIMIT_SATS, REGTEST } from '../../src/config.ts';
import { creditOf } from '../../src/draw.ts';
import { ANVIL_MNEMONIC, NotSentError, RevertedCallError, sendCall, UnconfirmedCallError, type Evm, type SendOptions } from '../../src/evm.ts';
import type { SigningKey } from '../../src/musigWork.ts';
import { ROLES } from '../../src/network.ts';
import type { ChannelMessage } from '../../src/relay.ts';
import { heartbeatMessage } from '../../src/requests.ts';
import type { DrawnPlace } from '../../src/selection.ts';
import type { Signer } from '../../src/signer.ts';
import { makeSigners, params } from './fixtures.ts';

/**
 * The made-up batch of the epoch being signed: its messages, whether its committee gives its word, the
 * word's root and blob, and whether its records cannot be worked out.
 */
const batch = vi.hoisted(() => ({
  messages: [] as Uint8Array[],
  givesWord: false,
  word: { root: `0x${'aa'.repeat(32)}` as `0x${string}`, blob: new Uint8Array(0), blobHash: `0x01${'bb'.repeat(31)}` as `0x${string}` },
  recordsFail: false,
}));
/** The made-up portal's check window, in seconds. */
const portal = vi.hoisted(() => ({ window: 600n }));

vi.mock('../../src/batchSource.ts', () => ({
  BatchSource: class {
    async messages(): Promise<Uint8Array[]> {
      return batch.messages;
    }
    async givesWord(state: { batchCount: number }): Promise<boolean> {
      return batch.givesWord && state.batchCount !== 0;
    }
    async records(): Promise<never[]> {
      if (batch.recordsFail) throw new Error("The event log does not hold every request of epoch 7's batch yet");
      return [];
    }
    async accusationContext(): Promise<Uint8Array> {
      return new Uint8Array(0);
    }
  },
}));
vi.mock('../../src/batchRecords.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/batchRecords.ts')>()),
  batchWord: () => batch.word,
}));
vi.mock('../../src/stage2Chain.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => ({ addresses: { portal: '0x00000000000000000000000000000000000B0B0B' } }),
}));
vi.mock('../../src/portalClient.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/portalClient.ts')>()),
  PortalClient: { attach: async () => ({ checkWindow: async () => portal.window }) },
}));

const EPOCH = 7n;
const SEPOLIA_ID = 11155111;
const CEREMONY: Address = '0x00000000000000000000000000000000000CE4E0';
const HASH: Hex = `0x${'12'.repeat(32)}`;
const GWEI = 10n ** 9n;
/** The made-up ceremony's off-chain attempt and finish window, in seconds. */
const OFFCHAIN_TIME = 400n;
const FINISH_TIME = 400n;
const helperAccount = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 1 });
const secondAccount = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 35 });
/** The miner of each place of the made-up draw. */
const minerOf = (rank: number): HDAccount => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 4 + rank });

const protocolOf = (stage: 1 | 2): Protocol => ({
  chainId: BigInt(SEPOLIA_ID),
  ceremony: CEREMONY,
  seats: 2,
  standbys: 1,
  depositUnitSats: params.depositUnitSats,
  ticketSats: params.ticketSats,
  dustLimitSats: DUST_LIMIT_SATS,
  operatorScripts: [],
  verifierKey: new Uint8Array(0),
  waitingBlocks: params.waitingBlocks,
  signaturesPerRequest: 2,
  stage,
  ticketsPerDeposit: 3,
});

const stateWith = (overrides: Partial<CeremonyState> = {}): CeremonyState => ({
  openedAt: 0n,
  phaseEnd: 1_000n,
  batchStart: 0,
  batchCount: 0,
  keptFirst: 0,
  keptCount: 0,
  openFirst: 0,
  round: 1,
  status: Status.Nonce,
  roundVoid: false,
  removed: 0n,
  nonces: 0n,
  members: 0b11n,
  signed: 0n,
  called: 0b11n,
  ...overrides,
});

/** The versioned hash the made-up contract keeps for a post's blob. */
const hashOf = (data: Uint8Array): Hex => `0x01${bytesToHex(sha256(data)).slice(2)}`;
const rootOf = (n: number): Hex => `0x${(n + 1).toString(16).padStart(64, '0')}`;
const messageOf = (label: string): Uint8Array => sha256(utf8ToBytes(`azad-test/message/${label}`));

/** The points of a blob's first elements, by element. */
const POINTS = new Map(Array.from({ length: 16 }, (_, k): [bigint, number] => [elementPoint(k), k]));
/** Opens a blob's first elements with made-up proofs: the contract that would check them is made up too. */
const PROVER: BlobProver = {
  commitment: () => new Uint8Array(G1_SIZE),
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => [],
  pointProof: (blob, point) => {
    const k = POINTS.get(point)!;
    return { proof: new Uint8Array(G1_SIZE), value: blob.slice(k * 32, (k + 1) * 32) };
  },
};

/** Waits until `ready` holds. */
async function until(ready: () => boolean): Promise<void> {
  for (const limit = Date.now() + 10_000; !ready(); ) {
    if (Date.now() > limit) throw new Error('What the test waited for never came');
    await sleep(1);
  }
}

/** A call the helper sent: which, from which account, and with what. */
type Call = { name: string; from: Address; args: unknown[] };

/**
 * The chain and the relay as the helper sees them. A test sets the latest block, its time and the
 * ceremony's state, and a turn reads them. A call the helper sends fares as `outcome` says.
 */
class World {
  block = 100n;
  time = 900n;
  /** The chain's clock, where a test sets it apart from the latest block's time. */
  clock: bigint | undefined;
  ceremonyEpoch = EPOCH;
  protocol: Protocol = protocolOf(2);
  wordFirst = true;
  /** The state of the epoch being signed, and of other epochs where a test names them. */
  state: CeremonyState = stateWith();
  readonly others = new Map<bigint, CeremonyState>();
  places: DrawnPlace[] = [];
  /** The blob the contract holds for each rank's nonces, and where it held another at a block, that one by block. */
  readonly held = new Map<number, Hex>();
  readonly heldAt = new Map<bigint, Map<number, Hex>>();
  readonly noncePosts: Post[] = [];
  readonly partialPosts: Post[] = [];
  readonly relayed: ChannelMessage[] = [];
  /** Posts the relay serves before those of whatever topic it is asked for, as a relay may. */
  readonly servedAlso: ChannelMessage[] = [];
  /** Whether a read of the relay fails, as one does while the relay is down. */
  relayDown = false;
  /** The committee whose key the contract holds, as a bitmap. */
  keyMembers = 0n;
  /** How many transactions of the helper's own account the node holds that are in no block. */
  ownHeld = 0;
  /** Each account's balance, in wei, where a test sets one. Every other account has an ether. */
  readonly balances = new Map<Address, bigint>();
  /** The reads that fail: of whether mining started, of the epoch being signed, of the latest block. */
  readonly failing = new Set<'started' | 'ceremonyEpoch' | 'getBlock'>();
  /** Each read of the state or of a nonce blob, and the block it named. */
  readonly reads: { view: string; block: bigint | undefined }[] = [];
  readonly calls: Call[] = [];
  readonly logs: { event: string; details: Record<string, unknown> }[] = [];
  outcome: (call: Call) => Promise<Hex> = async () => HASH;
  /** The selection contract's epoch being mined, its seed, and when its reveals close. */
  miningEpoch = 0n;
  seed = { seeded: true, seedBlock: 0n };
  revealsCloseAt = 0n;
  /** Whether the chain has the contract that serves old blocks' hashes. */
  history = false;
  /** What completed epochs signed, and each read of a batch's blob, which no beacon node serves here. */
  readonly signed = new Map<bigint, SignedBatch>();
  readonly blobReads: bigint[] = [];
  /** Where set, a read of a batch's blob waits for it before it fails, as a beacon node that holds the request open. */
  blobStall: Promise<void> | undefined;
  readonly ceremony: CeremonyClient;

  constructor() {
    const send =
      (name: string) =>
      (from: HDAccount, ...args: unknown[]): Promise<Hex> => {
        const call = { name, from: from.address, args };
        this.calls.push(call);
        return this.outcome(call);
      };
    const read = <T>(what: 'started' | 'ceremonyEpoch' | 'getBlock', value: () => T): T => {
      if (this.failing.has(what)) throw new Error(`The node did not answer ${what}`);
      return value();
    };
    this.ceremony = {
      evm: {
        chain: { id: SEPOLIA_ID, name: 'Sepolia' },
        publicClient: {
          getBlock: async () => read('getBlock', () => ({ number: this.block, timestamp: this.time })),
          getBlockNumber: async () => this.block,
          getCode: async () => (this.history ? '0x5f' : undefined),
          getTransactionCount: async ({ address, blockTag }: { address: Address; blockTag: string }) =>
            address === helperAccount.address && blockTag === 'pending' ? 5 + this.ownHeld : 5,
          getBalance: async ({ address }: { address: Address }) => this.balances.get(address) ?? 10n ** 18n,
          estimateFeesPerGas: async () => ({ maxFeePerGas: 2n * GWEI, maxPriorityFeePerGas: GWEI / 10n }),
        },
      },
      transactions: CEREMONY,
      prover: PROVER,
      selection: {
        miningEpoch: async () => this.miningEpoch,
        epochInfo: async () => ({ ...this.seed }),
        drawInfo: async () => ({ seedBlock: 0n, seededAt: 0n, places: 0, present: 0n, seed: zeroHash }),
        revealsCloseAt: async () => this.revealsCloseAt,
        chainTime: async () => this.clock ?? this.time,
        openedPlaces: async () => this.places,
        fixSeed: async (from: HDAccount) => {
          await send('fixSeed')(from);
          this.seed = { ...this.seed, seeded: true };
        },
        moveSeedBlock: async (from: HDAccount) => {
          await send('moveSeedBlock')(from);
          this.seed = { ...this.seed, seedBlock: this.block + 1n };
        },
      },
      started: async () => read('started', () => true),
      ceremonyEpoch: async () => read('ceremonyEpoch', () => this.ceremonyEpoch),
      protocol: async () => this.protocol,
      offchainTime: async () => OFFCHAIN_TIME,
      finishTime: async () => FINISH_TIME,
      wordFirst: async () => this.wordFirst,
      stateOf: async (epoch: bigint, block?: bigint) => {
        this.reads.push({ view: 'stateOf', block });
        return epoch === EPOCH ? this.state : (this.others.get(epoch) ?? stateWith({ status: Status.None, phaseEnd: 0n }));
      },
      nonceBlob: async (_epoch: bigint, rank: number, block?: bigint) => {
        this.reads.push({ view: 'nonceBlob', block });
        return (block === undefined ? undefined : this.heldAt.get(block)?.get(rank)) ?? this.held.get(rank) ?? zeroHash;
      },
      posts: async () => ({ nonces: [...this.noncePosts], partials: [...this.partialPosts] }),
      signersOf: async () => this.places,
      committeeKey: async () => ({ outputKeyX: zeroHash, internalKeyX: zeroHash, members: this.keyMembers }),
      requests: async () => [],
      gasUsed: async () => 100_000n,
      signedBatch: async (epoch: bigint) => {
        const signed = this.signed.get(epoch);
        if (!signed) throw new Error(`Epoch ${epoch} has not completed`);
        return signed;
      },
      batchBlob: async (epoch: bigint) => {
        this.blobReads.push(epoch);
        await this.blobStall;
        throw new Error('The beacon node of AZAD_BEACON_URL did not serve /eth/v1/beacon/blobs/9 (HTTP 503)');
      },
      claimRewards: send('claimRewards'),
      completeIdle: send('completeIdle'),
      completeBatch: send('completeBatch'),
      submitFinal: send('submitFinal'),
      aggregateKey: async (from: HDAccount, ...args: unknown[]) => {
        const hash = await send('aggregateKey')(from, ...args);
        this.keyMembers = this.state.members;
        return hash;
      },
      accuseNonce: send('accuseNonce'),
      accusePartialSignature: send('accusePartialSignature'),
      advance: send('advance'),
    } as unknown as CeremonyClient;
  }

  /** Puts a post on the made-up contract and in its log, as when its transaction lands. */
  land(kind: 'nonces' | 'partials', rank: number, round: number, data: Uint8Array): Post {
    const post: Post = { round, rank, data, blob: encodeBlob(data), blobHash: hashOf(data) };
    if (kind === 'partials') {
      this.partialPosts.push(post);
      return post;
    }
    this.noncePosts.push(post);
    this.held.set(rank, post.blobHash);
    return post;
  }

  /** Puts a message on the relay under a place's name, with the place's signature. */
  relay(signer: Signer, rank: number, topic: string, payload: Uint8Array): void {
    this.relayed.push(signer.signPost({ topic, sender: placeLabel(rank, signer.publicKey), payload: bytesToHex(payload) }));
  }

  sent(name: string): Call[] {
    return this.calls.filter((call) => call.name === name);
  }

  logged(event: string): Record<string, unknown>[] {
    return this.logs.filter((each) => each.event === event).map((each) => each.details);
  }
}

/** The epoch's places as its draw holds them, one for each signer. */
const placesOf = (signers: Signer[]): DrawnPlace[] =>
  signers.map((signer, rank) => ({
    solutionHash: rootOf(rank),
    miner: minerOf(rank).address,
    keyRoot: rootOf(rank),
    claimNumber: BigInt(rank + 1),
    credit: creditOf(EPOCH - 1n, rank),
    key: signer.publicKey,
    shown: { prefix: signer.publicKey[0]!, x: `0x${bytesToHex(signer.publicKey.subarray(1))}`, proof: [] },
  }));

/** A helper of the made-up chain that looks again at once after a failure. */
function helperOf(world: World, options: Partial<HelperClientOptions> = {}): HelperClient {
  return new HelperClient({
    ceremony: world.ceremony,
    account: helperAccount,
    channel: {
      post: async (message) => {
        world.relayed.push(message);
      },
      read: async (topic) => {
        if (world.relayDown) throw new Error('The relay could not be read: 503');
        return [...world.servedAlso, ...world.relayed.filter((message) => message.topic === topic)];
      },
    },
    network: REGTEST,
    pollMs: 0,
    log: (event, details = {}) => world.logs.push({ event, details }),
    ...options,
  });
}

/** One turn of the helper at a block, with what has changed on the chain since its last one. */
async function turn(world: World, helper: HelperClient, at: { block: bigint; time?: bigint; state?: Partial<CeremonyState> }): Promise<void> {
  world.block = at.block;
  if (at.time !== undefined) world.time = at.time;
  if (at.state) world.state = { ...world.state, ...at.state };
  await helper.tick();
}

/**
 * Round 1 of the epoch on chain for the committee `members`, as the made-up contract holds it: each
 * member's nonces for the batch's messages, and the partial signatures of each member not `silent`, in
 * their posts. Rank `badPartial` posts bytes that are no partial signature of it. Each member's nonce for
 * the committee's word is on the relay, with its part of the word made under the key `word` names, or
 * none.
 */
function onchainRound(
  world: World,
  signers: Signer[],
  members: bigint,
  options: { silent?: number[]; badPartial?: number; word?: SigningKey | 'none' } = {},
): { ranked: RankedCommittee; wordMessage: Uint8Array } {
  const ranked = committeeOf(world.places, members);
  const slot = (rank: number, j: number): string => `epoch-${EPOCH}/onchain/${rank}/1/${j}`;
  const nonces = new Map(ranked.ranks.map((rank) => [rank, batch.messages.map((_, j) => signers[rank]!.createNonce(slot(rank, j)))]));
  for (const rank of ranked.ranks) world.land('nonces', rank, 1, concatBytes(...nonces.get(rank)!));
  const aggNonces = batch.messages.map((_, j) => musig2.nonceAggregate(ranked.memberRanks.map((rank) => nonces.get(rank)![j]!)));
  for (const rank of ranked.ranks) {
    if (options.silent?.includes(rank)) continue;
    const partials = batch.messages.map((msg, j) =>
      rank === options.badPartial ? new Uint8Array(32).fill(7) : signers[rank]!.sign({ id: slot(rank, j), committee: ranked.committee, msg, under: 'output' }, aggNonces[j]!),
    );
    world.land('partials', rank, 1, concatBytes(...partials));
  }

  const wordMessage = batchMessage(world.protocol.chainId, CEREMONY, EPOCH, batch.word.root, batch.word.blobHash);
  const wordSlot = (rank: number): string => `epoch-${EPOCH}/word/${rank}/1`;
  const wordNonces = new Map(ranked.ranks.map((rank) => [rank, signers[rank]!.createNonce(wordSlot(rank))]));
  for (const rank of ranked.ranks) world.relay(signers[rank]!, rank, wordNonceTopic(world.protocol, EPOCH, 1), wordNonces.get(rank)!);
  const under = options.word ?? 'internal';
  if (under !== 'none') {
    const aggNonce = musig2.nonceAggregate(ranked.memberRanks.map((rank) => wordNonces.get(rank)!));
    for (const rank of ranked.ranks) {
      const part = signers[rank]!.sign({ id: wordSlot(rank), committee: ranked.committee, msg: wordMessage, under }, aggNonce);
      world.relay(signers[rank]!, rank, wordPartialTopic(world.protocol, EPOCH, 1), part);
    }
  }
  return { ranked, wordMessage };
}

/**
 * The off-chain attempt of the epoch for the seats `members`, on the relay: each seat's nonces for the
 * batch's messages and, last, one for the committee's word, its partial signatures, and its part of the
 * word under the committee's internal key.
 */
function offchainRound(world: World, signers: Signer[], members: bigint): { ranked: RankedCommittee; wordMessage: Uint8Array } {
  const ranked = committeeOf(world.places, members);
  const slot = (rank: number, j: number): string => `epoch-${EPOCH}/offchain/${rank}/${j}`;
  const count = batch.messages.length;
  const nonces = new Map(ranked.ranks.map((rank) => [rank, Array.from({ length: count + 1 }, (_, j) => signers[rank]!.createNonce(slot(rank, j)))]));
  for (const rank of ranked.ranks) world.relay(signers[rank]!, rank, offchainNonceTopic(world.protocol, EPOCH), concatBytes(...nonces.get(rank)!));
  const aggNonces = Array.from({ length: count + 1 }, (_, j) => musig2.nonceAggregate(ranked.memberRanks.map((rank) => nonces.get(rank)![j]!)));
  for (const rank of ranked.ranks) {
    const partials = batch.messages.map((msg, j) => signers[rank]!.sign({ id: slot(rank, j), committee: ranked.committee, msg, under: 'output' }, aggNonces[j]!));
    world.relay(signers[rank]!, rank, offchainPartialTopic(world.protocol, EPOCH), concatBytes(...partials));
  }
  const wordMessage = batchMessage(world.protocol.chainId, CEREMONY, EPOCH, batch.word.root, batch.word.blobHash);
  for (const rank of ranked.ranks) {
    const part = signers[rank]!.sign({ id: slot(rank, count), committee: ranked.committee, msg: wordMessage, under: 'internal' }, aggNonces[count]!);
    world.relay(signers[rank]!, rank, wordPartialTopic(world.protocol, EPOCH, 0), part);
  }
  return { ranked, wordMessage };
}

/** A post whose signature counts each read of it, which is each check of it. */
function counted(post: Omit<ChannelMessage, 'signature'>, checks: { count: number }, signature = '00'.repeat(64)): ChannelMessage {
  return Object.defineProperty({ topic: post.topic, sender: post.sender, payload: post.payload }, 'signature', {
    enumerable: true,
    get: () => {
      checks.count += 1;
      return signature;
    },
  }) as ChannelMessage;
}

/** The call the committee's word goes in where it goes through the send layer: a made-up one, whose blob comes with made-up proofs. */
const WORD_ABI = [{ type: 'function', name: 'completeBatch', stateMutability: 'nonpayable', inputs: [{ name: 'epoch', type: 'uint256' }], outputs: [] }] as const satisfies Abi;
const CELL_PROVER: BlobProver = {
  commitment: () => new Uint8Array(G1_SIZE).fill(7),
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => Array.from({ length: CELLS_PER_BLOB }, (_, i) => new Uint8Array(G1_SIZE).fill(i)),
  pointProof: () => {
    throw new Error('No test here opens an element');
  },
};

/**
 * A made-up node the committee's word goes to through the send layer (sendCall in src/evm.ts), on a chain
 * whose nodes take cell proofs. Its latest block is the world's. It keeps every version of the call it
 * is handed, and a block holds one only once the test lands it.
 */
class ChainNode {
  readonly versions: { hash: Hex; nonce: number; tip: bigint }[] = [];
  readonly landed = new Set<Hex>();
  /** How often the latest block was asked for, at each block number. */
  readonly polls = new Map<bigint, number>();
  readonly evm: Evm;

  constructor(readonly world: World) {
    const publicClient = {
      pollingInterval: 1,
      getBlock: async () => {
        this.polls.set(world.block, (this.polls.get(world.block) ?? 0) + 1);
        return { number: world.block, timestamp: world.time, baseFeePerGas: GWEI };
      },
      estimateContractGas: async () => 100_000n,
      getTransactionCount: async () => 7,
      estimateFeesPerGas: async () => ({ maxFeePerGas: 2n * GWEI + GWEI / 10n, maxPriorityFeePerGas: GWEI / 10n }),
      getBlobBaseFee: async () => 10n,
      getBalance: async () => 10n ** 18n,
      sendRawTransaction: async ({ serializedTransaction }: { serializedTransaction: Hex }) => {
        // The signed fields come first, and the blob with its commitment and proofs beside them.
        const [fields] = fromRlp(`0x${serializedTransaction.slice(4)}`, 'hex') as [Hex[], ...Hex[][]];
        const signed: Hex = `0x03${toRlp(fields).slice(2)}`;
        const tx = parseTransaction(signed);
        const hash = keccak256(signed);
        if (!this.versions.some((version) => version.hash === hash)) this.versions.push({ hash, nonce: tx.nonce!, tip: tx.maxPriorityFeePerGas! });
        return hash;
      },
      getTransaction: async ({ hash }: { hash: Hex }) => {
        if (!this.versions.some((version) => version.hash === hash)) throw new TransactionNotFoundError({ hash });
        return { hash };
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (!this.landed.has(hash)) throw new Error(`Transaction receipt with hash "${hash}" could not be found`);
        return { transactionHash: hash, status: 'success', blockNumber: world.block, gasUsed: 90_000n };
      },
    };
    this.evm = { url: 'http://node.test', chain: foundry, publicClient, fusaka: true } as unknown as Evm;
  }

  /** Waits until the send layer has dealt with the world's latest block: it asks for the latest block again only once it has. */
  async watched(): Promise<void> {
    await until(() => (this.polls.get(this.world.block) ?? 0) >= 2);
  }

  /** Has the world's calls of the committee's word go through the send layer to this node, and every other call land at once. */
  takesTheWord(): void {
    const blob = { data: `0x${bytesToHex(encodeBlob(new Uint8Array([1, 2, 3])))}` as Hex, prover: CELL_PROVER };
    // The made-up address is in mixed case with no valid checksum, which viem refuses to sign a
    // transaction to; in lower case it takes it.
    const address = CEREMONY.toLowerCase() as Address;
    this.world.outcome = (call) =>
      call.name === 'completeBatch'
        ? sendCall(this.evm, helperAccount, { address, abi: WORD_ABI, functionName: 'completeBatch', args: [EPOCH], blob }, call.args.at(-1) as SendOptions)
        : Promise.resolve(HASH);
  }
}

describe("the committee's word for a batch", () => {
  /**
   * A stage 2 epoch whose round 1 is in its signature phase, which ends at time 1,000: both members posted
   * their nonces and partial signatures, and the word's nonces are on the relay, with its parts made under
   * the key `word` names, or none. Its finish window would end at time 1,400, and the head start the
   * contract gives the word ends when three quarters of it are left, at time 1,100.
   */
  function signed(options: Partial<HelperClientOptions>, word: SigningKey | 'none' = 'internal') {
    batch.messages = [messageOf('a'), messageOf('b')];
    batch.givesWord = true;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'word');
    const world = new World();
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Signature, batchCount: 1, nonces: 0b11n, signed: 0b11n, phaseEnd: 1_000n });
    const { ranked, wordMessage } = onchainRound(world, signers, 0b11n, { word });
    return { world, ranked, wordMessage, helper: helperOf(world, options) };
  }

  it('goes under the internal key, is priced again step by step up to the cap before its head start ends, and the final signatures go from the second account once it has', async () => {
    const { world, ranked, wordMessage, helper } = signed({ secondAccount });
    const node = new ChainNode(world);
    node.takesTheWord();
    await turn(world, helper, { block: 100n, time: 950n });
    await until(() => node.versions.length === 1);
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['completeBatch', helperAccount.address]]);
    const [word] = world.sent('completeBatch');
    // The ladder runs until the head start the contract gives the word ends, up to the cap for one post.
    expect((word!.args.at(-1) as SendOptions).reprice).toMatchObject({ deadline: 1_100n, cap: DEFAULT_POST_TIP_CAP, receiptWaitMs: DEFAULT_POST_WAIT_MS });
    // The word holds under the committee's internal key, and not under the key the batch's signatures are under.
    const signature = (word!.args[2] as Uint8Array).subarray(0, 64);
    expect(schnorr.verify(signature, wordMessage, ranked.committee.internalKey)).toBe(true);
    expect(schnorr.verify(signature, wordMessage, ranked.committee.outputKey)).toBe(false);
    // The members' nonce posts were looked up at the block the state was read at.
    expect(world.reads).toContainEqual({ view: 'stateOf', block: 100n });
    expect(world.reads.filter((read) => read.view === 'nonceBlob').map((read) => read.block)).toEqual([100n, 100n]);

    // The call's gas limit is the made-up estimate's half again and a margin, so the cap lets it tip 8 gwei
    // for each unit of gas. The steps of a sixteenth, a quarter and all of that are due 42, 84 and 126
    // seconds after the hand-over, the last of them two slots before the head start ends.
    await turn(world, helper, { block: 101n, time: 1_000n });
    await node.watched();
    expect(node.versions.map((version) => version.tip)).toEqual([GWEI / 10n, GWEI / 2n]);
    // The finish window's first quarter is the word's: nothing else goes.
    await turn(world, helper, { block: 102n, time: 1_050n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    await node.watched();
    await turn(world, helper, { block: 103n, time: 1_090n });
    await node.watched();
    expect(node.versions.map((version) => version.tip)).toEqual([GWEI / 10n, GWEI / 2n, 2n * GWEI, 8n * GWEI]);
    expect(node.versions[3]!.tip * 250_000n).toBe(DEFAULT_POST_TIP_CAP);
    // Every version is the one call under one nonce.
    expect(new Set(node.versions.map((version) => version.nonce)).size).toBe(1);
    expect(world.calls).toHaveLength(1);

    // From the head start's end the contract takes the final signatures. The helper's own account has the
    // word waiting, so the second account sends them.
    await turn(world, helper, { block: 104n, time: 1_100n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([
      ['completeBatch', helperAccount.address],
      ['submitFinal', secondAccount.address],
    ]);
    expect(world.logged('final signatures posted')).toEqual([expect.objectContaining({ epoch: EPOCH, round: 1, sender: secondAccount.address })]);
    // No step follows the head start's end.
    await node.watched();
    expect(node.versions).toHaveLength(4);
    // A block takes the last version.
    node.landed.add(node.versions[3]!.hash);
    world.block = 105n;
    await until(() => world.logged("epoch completed on its committee's word").length === 1);
    expect(world.logged("epoch completed on its committee's word")).toEqual([expect.objectContaining({ hash: node.versions[3]!.hash })]);
  }, 60_000);

  it('first sent in the finish window is priced again up to the end of its head start there', async () => {
    const { world, helper } = signed({ secondAccount });
    world.outcome = (call) => (call.name === 'completeBatch' ? new Promise<Hex>(() => {}) : Promise.resolve(HASH));
    await turn(world, helper, { block: 100n, time: 1_050n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls.map((call) => call.name)).toEqual(['completeBatch']);
    expect((world.sent('completeBatch')[0]!.args.at(-1) as SendOptions).reprice).toMatchObject({ deadline: 1_000n + FINISH_TIME - (3n * FINISH_TIME) / 4n });
  }, 60_000);

  it('is waited for in the turn where the helper has no second account, which it says once', async () => {
    const { world, helper } = signed({});
    expect(world.logged('no second account')).toHaveLength(1);
    let land!: (hash: Hex) => void;
    let asked!: () => void;
    const sent = new Promise<void>((resolve) => {
      asked = () => resolve();
    });
    world.outcome = (call) => {
      if (call.name !== 'completeBatch') return Promise.resolve(HASH);
      asked();
      return new Promise<Hex>((resolve) => (land = resolve));
    };
    let over = false;
    const turned = turn(world, helper, { block: 100n, time: 950n }).then(() => {
      over = true;
    });
    await sent;
    await sleep(20);
    expect(over).toBe(false);
    land(HASH);
    await turned;
    expect(world.logged("epoch completed on its committee's word")).toEqual([expect.objectContaining({ epoch: EPOCH, hash: HASH, root: batch.word.root })]);
    // The word is in a block, and nothing else is sent for the round, however late it is.
    await turn(world, helper, { block: 101n, time: 1_200n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls.map((call) => call.name)).toEqual(['completeBatch']);
    expect(world.logged('no second account')).toHaveLength(1);
  }, 60_000);

  it('is not made from parts its members made under the output key', async () => {
    const { world, helper } = signed({ secondAccount }, 'output');
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls).toEqual([]);
  }, 60_000);

  it('is not made from a part on the relay whose signature does not hold', async () => {
    const { world, helper } = signed({ secondAccount });
    const topic = wordPartialTopic(world.protocol, EPOCH, 1);
    const genuine = world.relayed.filter((message) => message.topic === topic);
    world.relayed.splice(0, world.relayed.length, ...world.relayed.filter((message) => message.topic !== topic));
    // Each member's part, under its name, in a post that holds no signature of the member's.
    world.relayed.push(...genuine.map((message) => ({ ...message, signature: '00'.repeat(64) })));
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls).toEqual([]);
    world.relayed.push(...genuine);
    await turn(world, helper, { block: 101n, time: 951n });
    expect(world.calls.map((call) => call.name)).toEqual(['completeBatch']);
  }, 60_000);

  it("is priced again only while the epoch's budget has a whole cap left for it", async () => {
    const cap = 10n ** 15n;
    const { world, helper } = signed({ postTipCap: cap, epochTipBudget: cap });
    // No block takes the first call in the time it is given. It may still land, so its cap stays taken.
    world.outcome = (call) => (call.name === 'completeBatch' ? Promise.reject(new UnconfirmedCallError('completeBatch', HASH, new Error('no block took it'))) : Promise.resolve(HASH));
    await turn(world, helper, { block: 100n, time: 950n });
    await turn(world, helper, { block: 101n, time: 951n });
    const ladders = world.sent('completeBatch').map((call) => (call.args.at(-1) as SendOptions).reprice);
    expect(ladders.map((ladder) => ladder?.cap)).toEqual([cap, cap]);
    // The second goes with a ladder of no steps: once, at the node's prices.
    expect(ladders.map((ladder) => ladder?.steps)).toEqual([undefined, []]);
    expect(world.logged('tip budget used up')).toEqual([{ epoch: EPOCH, budget: cap, taken: cap }]);
  }, 60_000);

  it("gives the epoch's budget back the whole cap of a call that never reached a node", async () => {
    const cap = 10n ** 15n;
    const { world, helper } = signed({ postTipCap: cap, epochTipBudget: cap });
    let tries = 0;
    world.outcome = (call) => {
      if (call.name !== 'completeBatch') return Promise.resolve(HASH);
      tries += 1;
      return tries === 1 ? Promise.reject(new NotSentError('completeBatch', new Error('fetch failed'))) : Promise.resolve(HASH);
    };
    await turn(world, helper, { block: 100n, time: 950n });
    await turn(world, helper, { block: 101n, time: 951n });
    // The second still had a whole cap to take, and went with its ladder.
    expect(world.sent('completeBatch').map((call) => (call.args.at(-1) as SendOptions).reprice?.steps)).toEqual([undefined, undefined]);
    expect(world.logged('tip budget used up')).toEqual([]);
  }, 60_000);

  it("keeps of the epoch's budget no more than a call that reverted in its block paid", async () => {
    const cap = 10n ** 15n;
    const { world, helper } = signed({ postTipCap: cap, epochTipBudget: (3n * cap) / 2n });
    let tries = 0;
    world.outcome = (call) => {
      if (call.name !== 'completeBatch') return Promise.resolve(HASH);
      tries += 1;
      // The version a block took offered a tip that comes to half the cap for the gas it used there.
      const receipt = { blockNumber: 101n, gasUsed: 100_000n } as unknown as RevertedCallError['receipt'];
      return tries === 1 ? Promise.reject(new RevertedCallError('completeBatch', receipt, cap / 2n / 100_000n)) : Promise.resolve(HASH);
    };
    await turn(world, helper, { block: 100n, time: 950n });
    await turn(world, helper, { block: 101n, time: 951n });
    // Half a cap stayed taken, which left the second a whole one.
    expect(world.sent('completeBatch').map((call) => (call.args.at(-1) as SendOptions).reprice?.steps)).toEqual([undefined, undefined]);
    expect(world.logged('tip budget used up')).toEqual([]);
  }, 60_000);

  it("that does not come leaves the final signatures to the helper's own account, from the end of its head start by the time of the block the state was read at", async () => {
    const { world, helper } = signed({ secondAccount }, 'none');
    await turn(world, helper, { block: 100n, time: 950n });
    // The chain's clock is past the head start's end, and the block the state is read at is not.
    world.clock = 1_150n;
    await turn(world, helper, { block: 101n, time: 1_099n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls).toEqual([]);
    // The block the state is read at is at the head start's end, and the chain's clock is behind it.
    world.clock = 1_050n;
    await turn(world, helper, { block: 102n, time: 1_100n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['submitFinal', helperAccount.address]]);
  }, 60_000);

  it('that cannot be made leaves the round to its final signatures once the head start is over', async () => {
    const { world, helper } = signed({ secondAccount });
    batch.recordsFail = true;
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls).toEqual([]);
    expect(world.logged('word failed')).toEqual([{ reason: expect.stringContaining('does not hold every request') }]);
    await turn(world, helper, { block: 101n, time: 1_100n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['submitFinal', helperAccount.address]]);
    batch.recordsFail = false;
  }, 60_000);

  it("in the off-chain attempt goes under the internal key, priced again up to the attempt's last quarter, from which the final signatures go from the second account", async () => {
    batch.messages = [messageOf('a'), messageOf('b')];
    batch.givesWord = true;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'off-chain word');
    const world = new World();
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Offchain, round: 0, batchCount: 1, members: 0b11n, phaseEnd: 1_000n });
    const { ranked, wordMessage } = offchainRound(world, signers, 0b11n);
    // No block takes the word.
    world.outcome = (call) => (call.name === 'completeBatch' ? new Promise<Hex>(() => {}) : Promise.resolve(HASH));
    const helper = helperOf(world, { secondAccount });
    await turn(world, helper, { block: 100n, time: 850n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['completeBatch', helperAccount.address]]);
    const [word] = world.sent('completeBatch');
    expect((word!.args.at(-1) as SendOptions).reprice).toMatchObject({ deadline: 1_000n - OFFCHAIN_TIME / 4n });
    expect(schnorr.verify((word!.args[2] as Uint8Array).subarray(0, 64), wordMessage, ranked.committee.internalKey)).toBe(true);
    // While the word is in flight, nothing else goes until no more than a quarter of the attempt is left.
    await turn(world, helper, { block: 101n, time: 899n });
    expect(world.calls).toHaveLength(1);
    await turn(world, helper, { block: 102n, time: 900n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([
      ['completeBatch', helperAccount.address],
      ['submitFinal', secondAccount.address],
    ]);
  }, 60_000);
});

describe('a relay', () => {
  /** An on-chain round 1 with a batch, as for the committee's word, or an epoch with no deposits whose round 1 is signed on chain. */
  function onchain(deposits: boolean) {
    const signers = makeSigners(2, deposits ? 'relay down' : 'relay down idle');
    const world = new World();
    world.places = placesOf(signers);
    batch.messages = deposits ? [messageOf('a'), messageOf('b')] : [heartbeatMessage(world.protocol.chainId, CEREMONY, EPOCH)];
    batch.givesWord = deposits;
    batch.recordsFail = false;
    world.state = stateWith({ status: Status.Signature, batchCount: deposits ? 1 : 0, nonces: 0b11n, signed: 0b11n, phaseEnd: 1_000n });
    onchainRound(world, signers, 0b11n, { word: 'none' });
    world.relayDown = true;
    return { world, helper: helperOf(world, { secondAccount }) };
  }

  it('that cannot be read leaves a round with a batch to its final signatures, which go once the head start is over', async () => {
    const { world, helper } = onchain(true);
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls).toEqual([]);
    expect(world.logged('word nonces failed')).toEqual([{ reason: expect.stringContaining('could not be read') }]);
    await turn(world, helper, { block: 101n, time: 1_099n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls).toEqual([]);
    await turn(world, helper, { block: 102n, time: 1_100n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['submitFinal', helperAccount.address]]);
  }, 60_000);

  it('that cannot be read leaves an epoch with no deposits to its final signature at once', async () => {
    const { world, helper } = onchain(false);
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.logged('heartbeats failed')).toEqual([{ reason: expect.stringContaining('could not be read') }]);
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['submitFinal', helperAccount.address]]);
  }, 60_000);

  /** The off-chain attempt with a batch, whose seats' nonces, partial signatures and word are on the relay. */
  function offchain() {
    batch.messages = [messageOf('a'), messageOf('b')];
    batch.givesWord = true;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'relay filter');
    const world = new World();
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Offchain, round: 0, batchCount: 1, members: 0b11n, phaseEnd: 1_000n });
    offchainRound(world, signers, 0b11n);
    world.outcome = (call) => (call.name === 'completeBatch' ? new Promise<Hex>(() => {}) : Promise.resolve(HASH));
    return { world, signers, helper: helperOf(world, { secondAccount }) };
  }

  it('that serves a seat\'s post of another topic first has it passed over', async () => {
    const { world, signers, helper } = offchain();
    // Each seat's own post of another epoch's nonces, of the length its nonces for this one have, served for every topic.
    for (const [rank, signer] of signers.entries()) {
      world.servedAlso.push(signer.signPost({ topic: offchainNonceTopic(world.protocol, EPOCH + 1n), sender: placeLabel(rank, signer.publicKey), payload: '07'.repeat(66 * 3) }));
    }
    await turn(world, helper, { block: 100n, time: 850n });
    expect(world.calls.map((call) => call.name)).toEqual(['completeBatch']);
  }, 60_000);

  it('costs no check of a signature for a post under a name that is no seat\'s, nor for one of another topic', async () => {
    const { world, helper } = offchain();
    const checks = { count: 0 };
    const key = makeSigners(1, 'made up')[0]!.publicKey;
    const topic = offchainNonceTopic(world.protocol, EPOCH);
    // Posts under names of anyone's making, and a seat's name under another topic.
    for (let i = 0; i < 50; i++) world.relayed.push(counted({ topic, sender: placeLabel(10 + i, key), payload: '00' }, checks));
    world.servedAlso.push(counted({ topic: heartbeatTopic(world.protocol, EPOCH), sender: placeLabel(0, world.places[0]!.key), payload: '00' }, checks));
    await turn(world, helper, { block: 100n, time: 850n });
    expect(world.calls.map((call) => call.name)).toEqual(['completeBatch']);
    expect(checks.count).toBe(0);
  }, 60_000);
});

describe("the final signatures' call", () => {
  /** A stage 1 epoch, whose committee gives no word, in round 1's signature phase: both members posted their nonces and partial signatures. */
  function stage1(options: Partial<HelperClientOptions>) {
    batch.messages = [messageOf('a'), messageOf('b')];
    batch.givesWord = false;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'final');
    const world = new World();
    world.protocol = protocolOf(1);
    world.wordFirst = false;
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Signature, batchCount: 1, nonces: 0b11n, signed: 0b11n, phaseEnd: 1_000n });
    const { ranked } = onchainRound(world, signers, 0b11n, { word: 'none' });
    return { world, ranked, helper: helperOf(world, options) };
  }

  it("carries the committee's keys where the call stays within the limit", async () => {
    const { world, ranked, helper } = stage1({});
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls.map((call) => call.name)).toEqual(['submitFinal']);
    expect(world.sent('submitFinal')[0]!.args.slice(2)).toEqual([ranked.memberRanks, expect.any(Array)]);
  }, 60_000);

  it("goes without the committee's keys where they would take it past the limit, once the key is stored in a call of its own", async () => {
    const { world, ranked, helper } = stage1({ finalCallBytes: 1_000 });
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls.map((call) => call.name)).toEqual(['aggregateKey', 'submitFinal']);
    expect(world.sent('aggregateKey')[0]!.args[1]).toEqual(ranked.memberRanks);
    expect(world.sent('submitFinal')[0]!.args.slice(2)).toEqual([[], []]);
  }, 60_000);

  it("is not sent while the call that stores the committee's key first fails, and goes once that one has", async () => {
    const { world, helper } = stage1({ finalCallBytes: 1_000 });
    let refusals = 1;
    world.outcome = async (call) => {
      if (call.name === 'aggregateKey' && refusals-- > 0) throw new Error('aggregateKey reverted in block 100');
      return HASH;
    };
    await turn(world, helper, { block: 100n, time: 950n });
    expect(world.calls.map((call) => call.name)).toEqual(['aggregateKey']);
    expect(world.logged('committee key aggregated: failed')).toHaveLength(1);
    await turn(world, helper, { block: 101n, time: 951n });
    expect(world.calls.map((call) => call.name)).toEqual(['aggregateKey', 'aggregateKey', 'submitFinal']);
    expect(world.sent('submitFinal')[0]!.args.slice(2)).toEqual([[], []]);
  }, 60_000);

  it('waits for the head start a contract gives the word for a batch, though the committee gives none', async () => {
    const { world, helper } = stage1({});
    world.wordFirst = true;
    await turn(world, helper, { block: 100n, time: 950n });
    await turn(world, helper, { block: 101n, time: 1_099n, state: { status: Status.Finish, phaseEnd: 1_000n + FINISH_TIME } });
    expect(world.calls).toEqual([]);
    await turn(world, helper, { block: 102n, time: 1_100n });
    expect(world.calls.map((call) => call.name)).toEqual(['submitFinal']);
  }, 60_000);
});

describe("a failed epoch's last round", () => {
  /**
   * Epoch `epoch` failed at time 1,000 in round 1, whose committee is ranks 0 to 2: rank 1 posted a partial
   * signature that does not hold, and rank 2 posted none. Removing rank 2 left too few signers, and the
   * contract cleared the committee's nonces as it failed the epoch.
   */
  function failed(epoch: bigint, prefix: string) {
    batch.messages = [messageOf('a')];
    batch.givesWord = false;
    batch.recordsFail = false;
    const signers = makeSigners(3, prefix);
    const world = new World();
    world.places = placesOf(signers);
    const state = stateWith({ status: Status.Failed, members: 0b111n, called: 0b111n, nonces: 0n, signed: 0b011n, removed: 0b100n, phaseEnd: 1_000n });
    if (epoch === EPOCH) world.state = state;
    else world.others.set(epoch, state);
    onchainRound(world, signers, 0b111n, { silent: [2], badPartial: 1, word: 'none' });
    world.held.clear();
    return world;
  }

  it("is judged once one read of the log holds the partial signatures of every member that posted them, though the contract shows none of the committee's nonces", async () => {
    const world = failed(EPOCH, 'failed');
    // The next read of the log is behind: rank 0's partial signatures are not in it yet.
    const [late] = world.partialPosts.splice(
      world.partialPosts.findIndex((post) => post.rank === 0),
      1,
    );
    const helper = helperOf(world);
    await turn(world, helper, { block: 100n, time: 1_100n });
    expect(world.calls).toEqual([]);
    world.partialPosts.push(late!);
    await turn(world, helper, { block: 101n, time: 1_101n });
    expect(world.calls.map((call) => call.name)).toEqual(['aggregateKey', 'accusePartialSignature']);
    expect(world.sent('accusePartialSignature')[0]!.args[1]).toMatchObject({ rank: 1, index: 0 });
  }, 60_000);

  it('of the epoch before the one being signed is accused while a finish window after its failure lasts, and not from its last second', async () => {
    // Epoch 7's first nonce phase runs, and epoch 6 failed before it opened.
    const late = failed(EPOCH - 1n, 'failed before');
    await turn(late, helperOf(late), { block: 100n, time: 1_000n + FINISH_TIME });
    expect(late.calls).toEqual([]);
    const inTime = failed(EPOCH - 1n, 'failed before');
    await turn(inTime, helperOf(inTime), { block: 100n, time: 1_000n + FINISH_TIME - 1n });
    expect(inTime.calls.map((call) => [call.name, call.args[0]])).toEqual([
      ['aggregateKey', EPOCH - 1n],
      ['accusePartialSignature', EPOCH - 1n],
    ]);
    expect(inTime.sent('accusePartialSignature')[0]!.args[1]).toMatchObject({ rank: 1, index: 0 });
    expect(inTime.reads).toContainEqual({ view: 'stateOf', block: 100n });
  }, 60_000);
});

describe('a nonce post that is not two curve points', () => {
  /** Bytes that are no nonce: their first is no point's. */
  const BAD = new Uint8Array(66).fill(7);
  /** Epoch 7 with one message, in a nonce phase in which rank 0 posted. */
  function nonceRound() {
    batch.messages = [messageOf('a')];
    batch.givesWord = false;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'nonce post');
    const world = new World();
    world.places = placesOf(signers);
    return { world, good: signers[0]!.createNonce('a nonce of rank 0') };
  }

  it('is accused only once the log shows the post the contract holds at the block the state was read at', async () => {
    const { world, good } = nonceRound();
    // Round 2's nonce phase: the contract holds rank 0's bad post of this round, and the log, which is behind, shows only its round 1 post.
    world.land('nonces', 0, 1, good);
    const bad = world.land('nonces', 0, 2, BAD);
    world.noncePosts.splice(world.noncePosts.indexOf(bad), 1);
    world.state = stateWith({ status: Status.Nonce, round: 2, nonces: 0b01n });
    const helper = helperOf(world);
    await turn(world, helper, { block: 100n, time: 900n });
    expect(world.calls).toEqual([]);
    world.noncePosts.push(bad);
    await turn(world, helper, { block: 101n, time: 901n });
    expect(world.calls.map((call) => call.name)).toEqual(['accuseNonce']);
    expect(world.sent('accuseNonce')[0]!.args[1]).toMatchObject({ rank: 0, index: 0, nonce: BAD });
    expect(world.reads.filter((read) => read.view === 'nonceBlob').map((read) => read.block)).toEqual([101n]);
  }, 60_000);

  it('is not accused while the contract held another at the block the state was read at, though the log is ahead of that block', async () => {
    const { world, good } = nonceRound();
    // At block 100 round 1's nonce phase ran, and the contract held rank 0's good post. The log already
    // shows its bad post of round 2, which came after.
    const held = world.land('nonces', 0, 1, good);
    world.land('nonces', 0, 2, BAD);
    world.heldAt.set(100n, new Map([[0, held.blobHash]]));
    world.state = stateWith({ status: Status.Nonce, round: 1, nonces: 0b01n });
    const helper = helperOf(world);
    await turn(world, helper, { block: 100n, time: 900n });
    expect(world.calls).toEqual([]);
    // At block 101 the contract holds the bad post.
    await turn(world, helper, { block: 101n, time: 901n, state: { round: 2 } });
    expect(world.calls.map((call) => call.name)).toEqual(['accuseNonce']);
    expect(world.reads.filter((read) => read.view === 'nonceBlob').map((read) => read.block)).toEqual([100n, 101n]);
  }, 60_000);
});

describe('the second check', () => {
  /**
   * Epoch 6 ended on its committee's word at time 1,000, and no beacon node serves its batch's blob.
   * Epoch 5's window closed long ago. Epoch 8 can open from time 1,050.
   */
  function unchecked() {
    const signers = makeSigners(2, 'checked');
    const world = new World();
    world.places = placesOf(signers);
    const { committee } = committeeOf(world.places, 0b11n);
    world.state = stateWith({ status: Status.Nonce, phaseEnd: 2_000n });
    world.others.set(6n, stateWith({ status: Status.Complete, batchCount: 1, phaseEnd: 1_000n }));
    world.others.set(5n, stateWith({ status: Status.Complete, phaseEnd: 0n }));
    const root: Hex = `0x${'cd'.repeat(32)}`;
    world.signed.set(6n, { first: 0n, count: 1, end: 1_001n, outputKeyX: `0x${bytesToHex(committee.outputKey)}`, root, blobHash: batch.word.blobHash });
    world.miningEpoch = 8n;
    world.revealsCloseAt = 1_050n;
    return { world, root };
  }

  it('does not hold up the opening when it fails, is tried again after a wait that grows with each failure, and logs once an epoch whose window closed with its records unchecked', async () => {
    const { world, root } = unchecked();
    // The helper looks every second, by a clock the test moves.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const helper = helperOf(world, { pollMs: 1_000 });
      await turn(world, helper, { block: 100n, time: 1_100n });
      expect(world.blobReads).toEqual([6n]);
      expect(world.logged('records not checked')).toEqual([{ epoch: 6n, secondsLeft: 501n, reason: expect.stringContaining('did not serve') }]);
      expect(world.logged('second check failed')).toEqual([]);
      expect(world.calls.map((call) => call.name)).toEqual(['advance']);

      // After the first failure the check waits four turns, and after the second twice as long.
      const blobReadsAt = async (ms: number, block: bigint, time: bigint): Promise<number> => {
        clock.mockReturnValue(ms);
        await turn(world, helper, { block, time });
        return world.blobReads.length;
      };
      expect(await blobReadsAt(3_999, 101n, 1_150n)).toBe(1);
      expect(await blobReadsAt(4_000, 102n, 1_200n)).toBe(2);
      expect(await blobReadsAt(11_999, 103n, 1_250n)).toBe(2);
      expect(await blobReadsAt(12_000, 104n, 1_300n)).toBe(3);
      expect(world.logged('records left unchecked')).toEqual([]);

      // The window has closed. Epoch 6 is logged once, and not checked again.
      expect(await blobReadsAt(100_000, 105n, 1_602n)).toBe(3);
      expect(await blobReadsAt(200_000, 106n, 1_700n)).toBe(3);
      expect(world.logged('records left unchecked')).toEqual([{ epoch: 6n, root, reason: expect.stringContaining('did not serve') }]);
    } finally {
      clock.mockRestore();
    }
  });

  it('comes after the opening, which a beacon node that holds a read open does not keep waiting', async () => {
    const { world } = unchecked();
    let answer!: () => void;
    world.blobStall = new Promise<void>((resolve) => (answer = resolve));
    const turned = turn(world, helperOf(world), { block: 100n, time: 1_100n });
    await until(() => world.blobReads.length === 1);
    expect(world.calls.map((call) => call.name)).toEqual(['advance']);
    answer();
    await turned;
  });
});

describe('a turn', () => {
  it('tries the opening although a read it starts with fails', async () => {
    for (const failing of ['started', 'ceremonyEpoch', 'getBlock'] as const) {
      const world = new World();
      world.miningEpoch = 8n;
      world.revealsCloseAt = 1_050n;
      world.failing.add(failing);
      await turn(world, helperOf(world), { block: 100n, time: 1_100n });
      expect([failing, world.calls.map((call) => call.name)]).toEqual([failing, ['advance']]);
      expect(world.logs.filter((each) => each.event.endsWith(' failed'))).toHaveLength(1);
    }
  });
});

describe("the helper's accounts", () => {
  /** A world whose epoch 8 can open, with no epoch being signed. */
  function opening() {
    const world = new World();
    world.ceremonyEpoch = 0n;
    world.miningEpoch = 8n;
    world.revealsCloseAt = 1_050n;
    return world;
  }

  it("leave a call without a blob to the second account while the node holds a transaction of the helper's own, whatever this process knows of it", async () => {
    // The node holds a call of the helper's own account, sent before this process started.
    const world = opening();
    world.ownHeld = 1;
    await turn(world, helperOf(world, { secondAccount }), { block: 100n, time: 1_100n });
    expect(world.calls.map((call) => [call.name, call.from])).toEqual([['advance', secondAccount.address]]);
    // With no second account nothing goes, until the node holds none.
    const alone = opening();
    alone.ownHeld = 1;
    const helper = helperOf(alone);
    await turn(alone, helper, { block: 100n, time: 1_100n });
    expect(alone.calls).toEqual([]);
    alone.ownHeld = 0;
    await turn(alone, helper, { block: 101n, time: 1_112n });
    expect(alone.calls.map((call) => [call.name, call.from])).toEqual([['advance', helperAccount.address]]);
  });

  it('count the second as none while it cannot pay for a call, which is logged once, and send from it again once it can', async () => {
    batch.messages = [messageOf('a'), messageOf('b')];
    batch.givesWord = true;
    batch.recordsFail = false;
    const signers = makeSigners(2, 'unfunded');
    const world = new World();
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Signature, batchCount: 1, nonces: 0b11n, signed: 0b11n, phaseEnd: 1_000n });
    onchainRound(world, signers, 0b11n);
    world.balances.set(secondAccount.address, 0n);
    let land!: (hash: Hex) => void;
    world.outcome = (call) => (call.name === 'completeBatch' ? new Promise<Hex>((resolve) => (land = resolve)) : Promise.resolve(HASH));
    const helper = helperOf(world, { secondAccount });
    // The turn waits for the word, as one with no second account does.
    let over = false;
    const turned = turn(world, helper, { block: 100n, time: 950n }).then(() => {
      over = true;
    });
    await until(() => world.calls.length === 1);
    await sleep(20);
    expect(over).toBe(false);
    land(HASH);
    await turned;
    await turn(world, helper, { block: 101n, time: 951n });
    expect(world.logged('second account cannot pay')).toEqual([expect.objectContaining({ address: secondAccount.address, balance: 0n })]);
    // Once it can pay, it sends what the node keeps the helper's own account from sending.
    world.balances.set(secondAccount.address, 10n ** 18n);
    world.ownHeld = 1;
    world.miningEpoch = 8n;
    world.revealsCloseAt = 900n;
    await turn(world, helper, { block: 102n, time: 952n });
    expect(world.sent('advance').map((call) => call.from)).toEqual([secondAccount.address]);
    expect(world.logged('second account cannot pay')).toHaveLength(1);
  }, 60_000);

  it("refuse for the second an account the run gives another client, and take one it gives none or the helper's own role", () => {
    expect(otherClientsRole(ROLES, ROLES.funder)).toBe('funder');
    expect(otherClientsRole(ROLES, ROLES.challenger)).toBe('challenger');
    expect(otherClientsRole(ROLES, ROLES.celestiaRelayer)).toBe('celestiaRelayer');
    // A role that numbers its clients' accounts takes every one up to the next role's.
    expect(otherClientsRole(ROLES, ROLES.firstMiner + 2)).toBe('firstMiner');
    expect(otherClientsRole(ROLES, ROLES.firstOperator - 1)).toBe('firstMiner');
    expect(otherClientsRole(ROLES, ROLES.challenger - 1)).toBe('firstOperator');
    expect(otherClientsRole(ROLES, ROLES.firstDepositor + 3)).toBe('firstDepositor');
    expect(otherClientsRole(ROLES, ROLES.firstStep7a + 1_000)).toBe('firstStep7a');
    expect([35, 36, 37, 38, 39].map((index) => otherClientsRole(ROLES, index))).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(otherClientsRole({ ...ROLES, helperSecond: 35 }, 35)).toBeUndefined();
    // The run's own second account for the helper, which the run scripts hand it.
    expect(ROLES.helperSecond).not.toBe(ROLES.helper);
    expect(otherClientsRole(ROLES, ROLES.helperSecond)).toBeUndefined();
  });
});

describe('the seed of the epoch being mined', () => {
  /** A helper with no epoch to sign, while epoch 6 is mined from seed block 100 and nobody has stored its seed. */
  function unseeded(options: Partial<HelperClientOptions> = {}) {
    const world = new World();
    world.ceremonyEpoch = 0n;
    world.miningEpoch = 6n;
    world.seed = { seeded: false, seedBlock: 100n };
    return { world, helper: helperOf(world, options) };
  }

  it('is stored by the helper once its seed block is as old as the helper waits, and once', async () => {
    const { world, helper } = unseeded();
    await turn(world, helper, { block: 100n + DEFAULT_HELPER_SEED_WAIT_BLOCKS - 1n });
    expect(world.calls).toEqual([]);
    await turn(world, helper, { block: 100n + DEFAULT_HELPER_SEED_WAIT_BLOCKS });
    expect(world.calls.map((call) => call.name)).toEqual(['fixSeed']);
    expect(world.logged('mining seed stored')).toEqual([{ epoch: 6n, seedBlock: 100n }]);
    await turn(world, helper, { block: 100n + DEFAULT_HELPER_SEED_WAIT_BLOCKS + 1n });
    expect(world.calls).toHaveLength(1);
  });

  it('is left to the miners for as many blocks as the helper is told', async () => {
    const { world, helper } = unseeded({ seedWaitBlocks: 5n });
    await turn(world, helper, { block: 104n });
    expect(world.calls).toEqual([]);
    await turn(world, helper, { block: 105n });
    expect(world.calls.map((call) => call.name)).toEqual(['fixSeed']);
  });

  it("gets a new seed block once its own is out of the contract's reach, and is stored from that one in the next block", async () => {
    const { world, helper } = unseeded();
    // The contract reads the hashes of the last 256 blocks, so a call sent at block 356 lands where block 100's is gone.
    await turn(world, helper, { block: 356n });
    expect(world.calls.map((call) => call.name)).toEqual(['moveSeedBlock']);
    expect(world.logged('seed block moved')).toEqual([{ epoch: 6n, from: 100n }]);
    expect(world.seed.seedBlock).toBe(357n);
    // The new seed block's hash does not exist while it is the latest block.
    await turn(world, helper, { block: 357n });
    expect(world.calls).toHaveLength(1);
    await turn(world, helper, { block: 358n });
    expect(world.calls.map((call) => call.name)).toEqual(['moveSeedBlock', 'fixSeed']);
    expect(world.logged('mining seed stored')).toEqual([{ epoch: 6n, seedBlock: 357n }]);
  });

  it('stays in reach for as long as the chain serves old blocks\' hashes', async () => {
    const { world, helper } = unseeded();
    world.history = true;
    await turn(world, helper, { block: 356n });
    expect(world.calls.map((call) => call.name)).toEqual(['fixSeed']);
  });
});

describe('heartbeats on the relay', () => {
  /** An epoch with no deposits in its off-chain attempt, and each miner's heartbeat signature in a post its place signed. */
  async function idle() {
    batch.givesWord = false;
    const signers = makeSigners(2, 'heartbeat');
    const world = new World();
    world.places = placesOf(signers);
    world.state = stateWith({ status: Status.Offchain, round: 0, phaseEnd: 1_000n });
    const message = heartbeatMessage(world.protocol.chainId, CEREMONY, EPOCH);
    const topic = heartbeatTopic(world.protocol, EPOCH);
    const genuine = await Promise.all(
      signers.map(async (signer, rank) =>
        signer.signPost({ topic, sender: placeLabel(rank, signer.publicKey), payload: bytesToHex(await heartbeatSignature(minerOf(rank), message)) }),
      ),
    );
    return { world, topic, genuine };
  }

  it('are taken only from posts their places signed', async () => {
    const { world, genuine } = await idle();
    // Each miner's heartbeat, under its place's name, in a post that holds no signature of the place's.
    world.relayed.push(...genuine.map((post) => ({ ...post, signature: '00'.repeat(64) })));
    const helper = helperOf(world, { secondAccount });
    await turn(world, helper, { block: 100n, time: 900n });
    expect(world.calls).toEqual([]);
    world.relayed.push(...genuine);
    await turn(world, helper, { block: 101n, time: 901n });
    expect(world.calls.map((call) => call.name)).toEqual(['completeIdle']);
  });

  it("are looked for among a place's first few posts alone, each at the cost of a check", async () => {
    const { world, topic, genuine } = await idle();
    // Rank 0 posted ten times before its heartbeat, none of them signed.
    const checks = { count: 0 };
    for (let i = 0; i < 10; i++) world.relayed.push(counted({ topic, sender: genuine[0]!.sender, payload: genuine[0]!.payload }, checks));
    world.relayed.push(...genuine);
    await turn(world, helperOf(world, { secondAccount }), { block: 100n, time: 900n });
    expect(world.calls).toEqual([]);
    expect(checks.count).toBe(4);
  });
});
