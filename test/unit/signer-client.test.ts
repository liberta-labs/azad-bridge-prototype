// The signer client's turns (src/clients/signerClient.ts) against made-up contracts: a ceremony whose
// state a test sets block by block, a node that can answer for an earlier block than the one before or
// replace a block while a turn reads, a relay that can be down or serve posts of other topics, and
// sends that land, fail, revert, or fail and land all the same. The signers, their nonces and their
// partial signatures are real. No node, relay or disk is used.
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { ContractFunctionExecutionError, ContractFunctionRevertedError, encodeErrorResult, keccak256, parseAbi, zeroHash, type Abi, type Address, type Hex } from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { batchMessage, batchWord, type SignedRecord } from '../../src/batchRecords.ts';
import { BatchSource } from '../../src/batchSource.ts';
import type { BlobProver } from '../../src/blobs.ts';
import { bytesToHex, concatBytes, hexToBytes } from '../../src/bytes.ts';
import { Status, type CeremonyClient, type CeremonyState, type Post, type Protocol, type ReadyPost } from '../../src/ceremonyClient.ts';
import {
  committeeOf,
  heartbeatTopic,
  offchainNonceTopic,
  offchainPartialTopic,
  wordNonceTopic,
  wordPartialTopic,
  type RankedCommittee,
} from '../../src/ceremonyParts.ts';
import {
  DEFAULT_EARLY_POST_GAS,
  DEFAULT_POST_TIP_CAP,
  DEFAULT_POST_WAIT_MS,
  SignerClient,
  submitSolutions,
  type SignerClientOptions,
} from '../../src/clients/signerClient.ts';
import { DUST_LIMIT_SATS, REGTEST } from '../../src/config.ts';
import { creditOf, picksOf } from '../../src/draw.ts';
import { ANVIL_CHAIN_ID, ANVIL_MNEMONIC, NotSentError, RevertedCallError, UnconfirmedCallError, type SendOptions } from '../../src/evm.ts';
import { NONCE_SIZE, PARTIAL_SIG_SIZE } from '../../src/hints.ts';
import { KeyStore } from '../../src/keyStore.ts';
import { combineMessages, keysUnder } from '../../src/musigWork.ts';
import type { ChannelMessage } from '../../src/relay.ts';
import { heartbeatMessage } from '../../src/requests.ts';
import type { ClaimedSolution, DrawnPlace, OwnCheckIn, RankedEntry, RevealedSolution } from '../../src/selection.ts';
import type { Signer } from '../../src/signer.ts';
import { makeSigners, params } from './fixtures.ts';

const EPOCH = 7n;
const GWEI = 10n ** 9n;
/** How long the made-up ceremony's nonce phase is, in seconds. */
const NONCE_TIME = 120n;
/** A chain that is not a local one. */
const SEPOLIA_ID = 11155111;
const CEREMONY: Address = '0x00000000000000000000000000000000000CE4E0';
const account = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 4 });
/** Two seats and two standbys, of which one is in the ready pool. An epoch with no deposits signs one message, its heartbeat. */
const PROTOCOL: Protocol = {
  chainId: BigInt(SEPOLIA_ID),
  ceremony: CEREMONY,
  seats: 2,
  standbys: 2,
  depositUnitSats: params.depositUnitSats,
  ticketSats: params.ticketSats,
  dustLimitSats: DUST_LIMIT_SATS,
  operatorScripts: params.operatorScripts,
  verifierKey: params.verifierKey,
  waitingBlocks: params.waitingBlocks,
  signaturesPerRequest: params.operatorScripts.length * 3,
  stage: 1,
  ticketsPerDeposit: params.operatorScripts.length,
};
const READY_POOL = 1;
/** A stand-in for the KZG library: the one commitment it makes, of the right size, is all a batch's word needs of it. */
const PROVER = { commitment: () => new Uint8Array(48).fill(7) } as unknown as BlobProver;

const stateWith =(overrides: Partial<CeremonyState> = {}): CeremonyState => ({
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
  members: 0b111n,
  signed: 0n,
  called: 0b111n,
  ...overrides,
});

/** A post the client handed over: what it holds, whether it was made ready ahead, and how it was to be sent. */
type Sent = { kind: 'nonces' | 'partials'; round: number; rank: number; data: Uint8Array; ready: boolean; options: SendOptions | undefined };
type Logged = { event: string; details: Record<string, unknown> };

/** The versioned hash the made-up contract keeps for a post's blob. */
const hashOf = (data: Uint8Array): Hex => `0x01${bytesToHex(sha256(data)).slice(2)}`;
const rootOf = (n: number): Hex => `0x${(n + 1).toString(16).padStart(64, '0')}`;
/** The session name of a place's nonce for the heartbeat in set `set` of its on-chain nonces. */
const slot = (rank: number, set: number): string => `epoch-${EPOCH}/onchain/${rank}/${set}/0`;

/**
 * The chain as the client sees it. A test sets the latest block, its time and the ceremony's state, and
 * a turn reads them. A post that lands is one the made-up contract then holds, and shows in its log.
 */
class Chain {
  block = 100n;
  time = 900n;
  ceremonyEpoch = EPOCH;
  miningEpoch = 0n;
  state: CeremonyState = stateWith();
  /** The epoch's places, all of them the client's own. */
  places: DrawnPlace[] = [];
  /** What the node answers for an earlier block a test names: the state then, and the blob each rank's nonces were in. */
  readonly earlier = new Map<bigint, { state: CeremonyState; held: Map<number, Hex> }>();
  /** The blob the contract holds for each rank's nonces. */
  readonly held = new Map<number, Hex>();
  readonly noncePosts: Post[] = [];
  readonly partialPosts: Post[] = [];
  readonly sent: Sent[] = [];
  /** The items of each post made ready, in order. */
  readonly readied: Uint8Array[] = [];
  /** The block each read of the ceremony's state named. */
  readonly stateReads: (bigint | undefined)[] = [];
  readonly logs: Logged[] = [];
  readonly relayed: ChannelMessage[] = [];
  /** Whether the relay fails every request, as one that is down. */
  relayDown = false;
  /** How many posts had gone to the chain each time the relay was asked for something. */
  readonly relayAsked: number[] = [];
  /** Whether the relay serves every post it holds whatever topic it is asked for, as one that is not honest may. */
  servesEveryTopic = false;
  /** The hash a node gives a block that a test has replaced, by its number. Any other block's hash is made from its number. */
  readonly replaced = new Map<bigint, Hex>();
  /** What the deployed contracts set for every epoch, as the client reads it. */
  protocol: Protocol = PROTOCOL;
  /** How many messages the epoch signs: its heartbeat alone, unless a test gives it a batch. */
  messageCount = 1;
  /** What a send throws in place of landing, where a test says so. */
  fails: (send: Sent) => Error | undefined = () => undefined;
  /** The tip per gas a post lands at, and the gas it uses. */
  landingTip = GWEI;
  gasUsed = 100_000n;
  /** The selection contract as the client asks it. A test puts in what its turns need. */
  readonly selection: Record<string, (...args: never[]) => unknown>;
  readonly ceremony: CeremonyClient;

  constructor(chainId: number = SEPOLIA_ID) {
    const ready = new Map<ReadyPost, Uint8Array>();
    this.selection = {
      miningEpoch: async () => this.miningEpoch,
      creditWindow: async () => 3,
      cancellations: async () => [],
      openedPlaces: async () => this.places,
    };
    const post = async (kind: Sent['kind'], round: number, rank: number, items: Uint8Array | ReadyPost, options: SendOptions | undefined): Promise<Hex> => {
      const data = items instanceof Uint8Array ? items : ready.get(items)!;
      const send: Sent = { kind, round, rank, data, ready: !(items instanceof Uint8Array), options };
      this.sent.push(send);
      const failure = this.fails(send);
      if (failure) throw failure;
      this.land(send);
      options?.reprice?.landed?.(this.landingTip);
      return hashOf(data);
    };
    this.ceremony = {
      evm: {
        chain: { id: chainId, name: 'a chain' },
        publicClient: {
          getBlock: async (args?: { blockNumber?: bigint }) => {
            const number = args?.blockNumber ?? this.block;
            return { number, timestamp: this.time, hash: this.replaced.get(number) ?? rootOf(Number(number)) };
          },
          getBlockNumber: async () => this.block,
          // The chain has no contract that serves old block hashes.
          getCode: async () => undefined,
        },
      },
      selection: this.selection,
      transactions: CEREMONY,
      prover: PROVER,
      ceremonyEpoch: async () => this.ceremonyEpoch,
      protocol: async () => this.protocol,
      requests: async () => [],
      messageCount: async () => this.messageCount,
      readyPool: async () => READY_POOL,
      nonceTime: async () => NONCE_TIME,
      gasUsed: async () => this.gasUsed,
      faultedCredits: async () => [],
      stateOf: async (_epoch: bigint, block?: bigint) => {
        this.stateReads.push(block);
        return (block === undefined ? undefined : this.earlier.get(block)?.state) ?? this.state;
      },
      nonceBlob: async (_epoch: bigint, rank: number, block?: bigint) =>
        ((block === undefined ? undefined : this.earlier.get(block)?.held) ?? this.held).get(rank) ?? zeroHash,
      noncePosts: async () => [...this.noncePosts],
      partialPosts: async () => [...this.partialPosts],
      readyPost: (items: Uint8Array): ReadyPost => {
        const made = { blob: { data: '0x' }, blobHash: hashOf(items) } as unknown as ReadyPost;
        ready.set(made, items);
        this.readied.push(items);
        return made;
      },
      postNonces: (_from: HDAccount, _epoch: bigint, round: number, rank: number, nonces: Uint8Array | ReadyPost, options?: SendOptions) =>
        post('nonces', round, rank, nonces, options),
      postPartialSignatures: (_from: HDAccount, _epoch: bigint, round: number, rank: number, signatures: Uint8Array, options?: SendOptions) =>
        post('partials', round, rank, signatures, options),
    } as unknown as CeremonyClient;
  }

  /** Puts a post on the made-up contract, as when its transaction lands. */
  land(send: Sent): void {
    const blobHash = hashOf(send.data);
    const landed: Post = { round: send.round, rank: send.rank, data: send.data, blob: send.data, blobHash };
    const bit = 1n << BigInt(send.rank);
    if (send.kind === 'nonces') {
      this.held.set(send.rank, blobHash);
      this.noncePosts.push(landed);
      this.state = { ...this.state, nonces: this.state.nonces | bit };
    } else {
      this.partialPosts.push(landed);
      this.state = { ...this.state, signed: this.state.signed | bit };
    }
  }

  /** The events the client logged under a name, each with its details. */
  logged(event: string): Record<string, unknown>[] {
    return this.logs.filter((each) => each.event === event).map((each) => each.details);
  }
}

/** The epoch's places as its draw holds them, one for each signer, all mined by the client's account. */
const placesOf = (signers: Signer[]): DrawnPlace[] =>
  signers.map((signer, rank) => ({
    solutionHash: rootOf(rank),
    miner: account.address,
    keyRoot: rootOf(rank),
    claimNumber: BigInt(rank + 1),
    credit: creditOf(EPOCH - 1n, rank),
    key: signer.publicKey,
    shown: { prefix: signer.publicKey[0]!, x: `0x${bytesToHex(signer.publicKey.subarray(1))}`, proof: [] },
  }));

/** A key store that hands the client the signer of each of its places, by the root the place's entry names. */
function storeOf(signers: Signer[]): KeyStore {
  const held = new Map(signers.map((signer, rank) => [rootOf(rank), signer]));
  const store = { size: held.size, has: (root: Hex) => held.has(root), signer: (root: Hex) => held.get(root)!, pass: () => {}, entries: () => [], delete: () => {}, shown: () => undefined };
  return store as unknown as KeyStore;
}

/** A signer client of the made-up chain that mines nothing. */
function clientOf(world: Chain, keys: KeyStore, options: Partial<SignerClientOptions> = {}): SignerClient {
  return new SignerClient({
    ceremony: world.ceremony,
    account,
    channel: {
      post: async (message) => {
        world.relayAsked.push(world.sent.length);
        if (world.relayDown) throw new Error('fetch failed');
        world.relayed.push(message);
      },
      read: async (topic) => {
        world.relayAsked.push(world.sent.length);
        if (world.relayDown) throw new Error('fetch failed');
        return world.relayed.filter((message) => world.servesEveryTopic || message.topic === topic);
      },
    },
    network: REGTEST,
    hashesPerTurn: 1,
    mineEpochs: new Set(),
    keys,
    log: (event, details = {}) => world.logs.push({ event, details }),
    ...options,
  });
}

/** A chain whose epoch's places are `count` signers of the client's, and the client. */
function ceremonyOf(count: number, options: Partial<SignerClientOptions> = {}, chainId: number = SEPOLIA_ID) {
  const signers = makeSigners(count, 'client');
  const world = new Chain(chainId);
  world.places = placesOf(signers);
  return { signers, world, client: clientOf(world, storeOf(signers), options) };
}

/**
 * One turn of the client's signing at a block, with what has changed on the chain since its last one,
 * and then one turn of its check-ins and one of its mining.
 */
async function turn(world: Chain, client: SignerClient, at: { block: bigint; time?: bigint; state?: Partial<CeremonyState> }): Promise<void> {
  world.block = at.block;
  if (at.time !== undefined) world.time = at.time;
  if (at.state) world.state = { ...world.state, ...at.state };
  await client.signTurn();
  await client.checkInTurn();
  await client.drawTurn();
}

/**
 * The committee's signature of the heartbeat, added up from what the made-up contract holds: each member's
 * nonce post and its partial signature of round `round`. Throws unless it verifies under the committee's
 * output key, so it shows that each member signed with the nonces the contract holds for it.
 */
function signatureOf(world: Chain, members: bigint, round: number): Uint8Array {
  const ranked = committeeOf(world.places, members);
  const nonces = ranked.memberRanks.map((rank) => world.noncePosts.find((each) => each.rank === rank && each.blobHash === world.held.get(rank))!.data);
  const partials = ranked.memberRanks.map((rank) => world.partialPosts.find((each) => each.rank === rank && each.round === round)!.data);
  const msg = heartbeatMessage(PROTOCOL.chainId, CEREMONY, EPOCH);
  const [signature] = combineMessages(keysUnder(ranked.committee, 'output'), [{ msg, aggNonce: musig2.nonceAggregate(nonces), partials }]);
  if (!schnorr.verify(signature!, msg, ranked.committee.outputKey)) throw new Error('The signature does not verify');
  return signature!;
}

const byRank = (sent: Sent[]): Sent[] => [...sent].sort((a, b) => a.rank - b.rank);
const shapeOf = (sent: Sent[]): [string, number, number][] => byRank(sent).map((each) => [each.kind, each.round, each.rank]);

describe("a place's partial signatures", () => {
  it('are made in a signature phase alone, for the committee its nonce deadline fixed', async () => {
    const { signers, world, client } = ceremonyOf(3);
    // The nonce phase asks all three places. Each posts nonces, and nobody signs.
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b111n } });
    expect(shapeOf(world.sent)).toEqual([
      ['nonces', 1, 0],
      ['nonces', 1, 1],
      ['nonces', 1, 2],
    ]);
    await turn(world, client, { block: 101n });
    expect(world.sent).toHaveLength(3);
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([true, true, true]);

    // The nonce deadline fixes the committee: the two best ranks. Each of them signs in this turn, once.
    await turn(world, client, { block: 102n, state: { status: Status.Signature, members: 0b011n, phaseEnd: 1_100n } });
    expect(shapeOf(world.sent.slice(3))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect(signatureOf(world, 0b011n, 1)).toHaveLength(64);
    // The members' nonces are gone. The standby was on no committee, so its nonces have signed nothing and stay.
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([false, false, true]);
    await turn(world, client, { block: 103n });
    expect(world.sent).toHaveLength(5);
  });

  it('are not made on a read of an earlier block than a turn before acted on', async () => {
    const { signers, world, client } = ceremonyOf(3);
    // Round 1's nonce phase: each place posts its first set.
    await turn(world, client, { block: 90n, state: { status: Status.Nonce, round: 1, members: 0b111n } });
    const round1 = { state: stateWith({ status: Status.Signature, round: 1, members: 0b011n, nonces: 0b111n, phaseEnd: 1_100n }), held: new Map(world.held) };
    // An accusation voided round 1 before anyone signed. Round 2's nonce phase asks its committee again,
    // and each member posts a second set. The standby keeps the nonces it posted.
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 2, members: 0b011n, nonces: 0b100n, phaseEnd: 1_300n } });
    expect(shapeOf(world.sent.slice(3))).toEqual([
      ['nonces', 2, 0],
      ['nonces', 2, 1],
    ]);

    // The next turn's node is behind: at block 95 it still shows round 1's signature phase, over the first sets.
    world.earlier.set(95n, round1);
    await turn(world, client, { block: 95n });
    expect(world.sent).toHaveLength(5);
    expect(world.logs.at(-1)).toEqual({ event: 'ceremony left for a later turn', details: { epoch: EPOCH, block: 95n, why: 'an earlier turn acted on block 100' } });
    expect(world.stateReads).not.toContain(95n);
    // Nothing was signed with the first sets, and the second sets are whole.
    expect([0, 1].flatMap((rank) => [signers[rank]!.hasNonce(slot(rank, 1)), signers[rank]!.hasNonce(slot(rank, 2))])).toEqual([true, true, true, true]);

    // At the tip again, round 2's signature phase: each member signs with its second set, which the contract holds.
    await turn(world, client, { block: 101n, state: { status: Status.Signature, round: 2, members: 0b011n, phaseEnd: 1_400n } });
    expect(shapeOf(world.sent.slice(5))).toEqual([
      ['partials', 2, 0],
      ['partials', 2, 1],
    ]);
    expect(signatureOf(world, 0b011n, 2)).toHaveLength(64);
    expect([0, 1].flatMap((rank) => [signers[rank]!.hasNonce(slot(rank, 1)), signers[rank]!.hasNonce(slot(rank, 2))])).toEqual([false, false, false, false]);
  });

  it('are not made, and no nonce is wiped, while the nonces read for the place are ones it has signed with', async () => {
    const { signers, world, client } = ceremonyOf(2);
    // Round 1: both places post, and both sign.
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n } });
    const firstSets = new Map(world.held);
    await turn(world, client, { block: 101n, state: { status: Status.Signature } });
    expect(world.sent).toHaveLength(4);
    // Round 1 was voided. In round 2 both post a second set.
    await turn(world, client, { block: 102n, state: { status: Status.Nonce, round: 2, nonces: 0n, signed: 0n } });
    const secondSets = new Map(world.held);
    expect(world.sent).toHaveLength(6);

    // Round 2's signature phase, answered by a node that still shows the blobs of the first sets.
    for (const [rank, hash] of firstSets) world.held.set(rank, hash);
    await turn(world, client, { block: 103n, state: { status: Status.Signature, signed: 0n } });
    expect(world.sent).toHaveLength(6);
    expect(world.logged('signing left for a later turn').map((details) => details.rank)).toEqual([0, 1]);
    expect(world.logged('cannot sign')).toEqual([]);
    expect([0, 1].map((rank) => signers[rank]!.hasNonce(slot(rank, 2)))).toEqual([true, true]);

    // The next read shows the blobs the contract holds, and each place signs with its second set.
    for (const [rank, hash] of secondSets) world.held.set(rank, hash);
    await turn(world, client, { block: 104n });
    expect(shapeOf(world.sent.slice(6))).toEqual([
      ['partials', 2, 0],
      ['partials', 2, 1],
    ]);
    expect(signatureOf(world, 0b11n, 2)).toHaveLength(64);
  });

  it('wait while the ceremony cannot be read at the block, and the turn goes on', async () => {
    const { world, client } = ceremonyOf(2);
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n } });
    // The node that answers does not know block 101 yet.
    const stateOf = world.ceremony.stateOf;
    let refused = 0;
    world.ceremony.stateOf = async (epoch: bigint, block?: bigint) => {
      if (block === 101n) {
        refused += 1;
        throw new Error('header not found');
      }
      return stateOf(epoch, block);
    };
    await turn(world, client, { block: 101n, state: { status: Status.Signature } });
    expect(world.sent).toHaveLength(2);
    // It was asked for again within the turn before the turn gave up on it.
    expect(refused).toBe(3);
    expect(world.logs.at(-1)).toMatchObject({ event: 'ceremony left for a later turn', details: { block: 101n } });
    await turn(world, client, { block: 102n });
    expect(shapeOf(world.sent.slice(2))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
  });

  it('are posted in an epoch with no deposits while the relay is down, which costs the turn only what crosses the relay', async () => {
    const { signers, world, client } = ceremonyOf(2);
    // After it signs, the turn goes on to the draw under way, where the client checks in by a deadline of its own.
    world.miningEpoch = 8n;
    let draws = 0;
    Object.assign(world.selection, {
      epochInfo: async () => ({ seeded: true, seedBlock: 1n }),
      drawInfo: async () => {
        draws += 1;
        return { seedBlock: 0n };
      },
    });
    world.relayDown = true;
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n } });
    await turn(world, client, { block: 101n, state: { status: Status.Signature } });
    expect(shapeOf(world.sent.slice(2))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect(signatureOf(world, 0b11n, 1)).toHaveLength(64);
    // The relay was asked once, for the heartbeat, after both partial-signature posts had gone to the chain.
    expect(world.relayAsked).toEqual([4]);
    expect(world.logged('relay part failed')).toEqual([{ epoch: EPOCH, part: 'heartbeat', reason: 'fetch failed' }]);
    expect(draws).toBe(2);
    // Once the relay is back, the heartbeat goes out, and nothing is signed again.
    world.relayDown = false;
    await turn(world, client, { block: 102n });
    expect(world.relayed.map((message) => message.topic)).toEqual([heartbeatTopic(PROTOCOL, EPOCH), heartbeatTopic(PROTOCOL, EPOCH)]);
    expect(world.sent).toHaveLength(4);
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([false, false]);
  });

  it('are neither made nor posted in a round an accusation has voided', async () => {
    const { signers, world, client } = ceremonyOf(2);
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n } });
    // An accusation voided the round before the client's turn in its signature phase.
    await turn(world, client, { block: 101n, state: { status: Status.Signature, roundVoid: true } });
    expect(world.sent).toHaveLength(2);
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([true, true]);
    // The next round asks both for new nonces, and each signs with its second set alone.
    await turn(world, client, { block: 102n, state: { status: Status.Nonce, round: 2, roundVoid: false, nonces: 0n, phaseEnd: 1_200n } });
    await turn(world, client, { block: 103n, state: { status: Status.Signature, phaseEnd: 1_300n } });
    expect(shapeOf(world.sent.slice(2, 4))).toEqual([
      ['nonces', 2, 0],
      ['nonces', 2, 1],
    ]);
    expect(shapeOf(world.sent.slice(4))).toEqual([
      ['partials', 2, 0],
      ['partials', 2, 1],
    ]);
    expect(signatureOf(world, 0b11n, 2)).toHaveLength(64);
    // The first sets signed nothing, and went with the second once those signed.
    expect([0, 1].flatMap((rank) => [signers[rank]!.hasNonce(slot(rank, 1)), signers[rank]!.hasNonce(slot(rank, 2))])).toEqual([false, false, false, false]);
  });

  it('are not made in a turn that finds its block replaced once it has read the nonces the contract holds', async () => {
    const { signers, world, client } = ceremonyOf(2);
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n } });
    // While the turn at block 101 reads the nonce posts the contract holds, another block takes 101's place.
    const nonceBlob = world.ceremony.nonceBlob;
    world.ceremony.nonceBlob = async (epoch: bigint, rank: number, block?: bigint) => {
      world.replaced.set(101n, rootOf(1_001));
      return nonceBlob(epoch, rank, block);
    };
    await turn(world, client, { block: 101n, state: { status: Status.Signature } });
    expect(world.sent).toHaveLength(2);
    expect(world.logged('ceremony left for a later turn')).toEqual([{ epoch: EPOCH, block: 101n, why: 'the block was replaced while the turn read it' }]);
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([true, true]);
    // The next turn finds its block the same from its first read to its last, and signs.
    world.ceremony.nonceBlob = nonceBlob;
    await turn(world, client, { block: 102n });
    expect(shapeOf(world.sent.slice(2))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect(signatureOf(world, 0b11n, 1)).toHaveLength(64);
  });

  it('are made once, with the set the contract holds, where a post whose outcome was not known lands after the next set was sent', async () => {
    const { signers, world, client } = ceremonyOf(2);
    // Rank 0's first post gets no answer from the node.
    world.fails = (send) => (send.rank === 0 ? new Error('The request took too long to respond') : undefined);
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n, called: 0b11n } });
    const first = world.sent[0]!;
    // The next turn does not see it on the contract, and rank 0 posts a second set. The first lands
    // while the second waits, and the second then reverts in its block.
    world.fails = (send) => {
      if (send.rank !== 0) return undefined;
      world.land(first);
      return new RevertedCallError('postNonces', { blockNumber: 101n, gasUsed: 30_000n } as never, GWEI);
    };
    await turn(world, client, { block: 101n });
    expect(world.sent.map((each) => each.rank)).toEqual([0, 1, 0]);
    expect(world.logged('nonce post failed').map((details) => details.reason)).toEqual(['The request took too long to respond', 'postNonces reverted in block 101']);
    // Both sets stay: neither post was known never to have left the client.
    expect([1, 2].map((set) => signers[0]!.hasNonce(slot(0, set)))).toEqual([true, true]);

    // The signature phase. Rank 0 signs with its first set, which the contract holds, and both sets go.
    world.fails = () => undefined;
    await turn(world, client, { block: 102n, state: { status: Status.Signature, phaseEnd: 1_100n } });
    expect(shapeOf(world.sent.slice(3))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect(world.noncePosts.filter((post) => post.rank === 0).map((post) => bytesToHex(post.data))).toEqual([bytesToHex(first.data)]);
    expect(signatureOf(world, 0b11n, 1)).toHaveLength(64);
    expect([1, 2].map((set) => signers[0]!.hasNonce(slot(0, set)))).toEqual([false, false]);
    // It signs nothing more.
    await turn(world, client, { block: 103n });
    expect(world.sent).toHaveLength(5);
  });
});

describe("a place's nonce posts", () => {
  /** The off-chain attempt of an epoch whose rank 1 may not sign: the opening counted that place as called. It ends at time 1,000. */
  const offchain = { status: Status.Offchain, round: 0, members: 0b0101n, called: 0b0010n, removed: 0b0010n, phaseEnd: 1_000n };
  /** The nonce phase that follows it, which asks the seats and the ready pool. */
  const noncePhase = { status: Status.Nonce, round: 1, members: 0b1101n, called: 0b1111n, phaseEnd: 1_000n + NONCE_TIME };

  it('for the first nonce phase are ready before the phase opens, and are handed over once the next block can only be in it', async () => {
    // Blocks are twelve seconds apart, at 964, 976, 988 and 1,000.
    const { world, client } = ceremonyOf(4);
    await turn(world, client, { block: 100n, time: 964n, state: offchain });
    await turn(world, client, { block: 101n, time: 976n });
    expect(world.readied).toHaveLength(0);
    // One more block of the attempt can come at the most: the posts are made, for the seats and the ready pool, and none is sent.
    await turn(world, client, { block: 102n, time: 988n });
    expect(world.logged('first nonce posts made ready')).toEqual([{ epoch: EPOCH, ranks: [0, 2, 3] }]);
    expect(world.readied).toHaveLength(3);
    expect(world.sent).toHaveLength(0);
    await turn(world, client, { block: 102n, time: 988n });
    expect(world.readied).toHaveLength(3);
    expect(world.sent).toHaveLength(0);

    // The attempt's last block. Whatever block comes next is in the nonce phase, so the posts go out in
    // this turn: those made ready, each with a set gas limit, the phase's deadline and the cap for one post.
    await turn(world, client, { block: 103n, time: 1_000n });
    expect(world.sent.map((each) => [each.kind, each.round, each.rank, each.ready])).toEqual([
      ['nonces', 1, 0, true],
      ['nonces', 1, 2, true],
      ['nonces', 1, 3, true],
    ]);
    expect(world.sent.map((each) => bytesToHex(each.data))).toEqual(world.readied.map((items) => bytesToHex(items)));
    for (const { options } of world.sent) {
      expect(options?.gas).toBe(DEFAULT_EARLY_POST_GAS);
      // The cap is due two blocks before the deadline, by the block time of a chain that is not a local one.
      expect(options?.reprice).toMatchObject({ deadline: 1_000n + NONCE_TIME, cap: DEFAULT_POST_TIP_CAP, receiptWaitMs: DEFAULT_POST_WAIT_MS, capLeadSeconds: 24n });
    }
    // No partial signature was made for any of it.
    expect(world.sent.some((each) => each.kind === 'partials')).toBe(false);

    // The phase opens with the three posts on the contract, and the client posts nothing more.
    await turn(world, client, { block: 104n, time: 1_012n, state: noncePhase });
    expect(world.sent).toHaveLength(3);
  });

  it('are sent before their phase only where the client knows how far apart blocks are', async () => {
    // A local chain makes blocks as its run sets it to, so a client that is not told sends nothing early.
    const untold = ceremonyOf(4, {}, ANVIL_CHAIN_ID);
    await turn(untold.world, untold.client, { block: 100n, time: 1_000n, state: offchain });
    expect([untold.world.readied.length, untold.world.sent.length]).toEqual([0, 0]);
    // Told that blocks are a second apart, it makes the posts ready two seconds before the end and sends them in the last second.
    const told = ceremonyOf(4, { blockSeconds: 1n }, ANVIL_CHAIN_ID);
    await turn(told.world, told.client, { block: 100n, time: 998n, state: offchain });
    expect([told.world.readied.length, told.world.sent.length]).toEqual([0, 0]);
    await turn(told.world, told.client, { block: 101n, time: 999n });
    expect([told.world.readied.length, told.world.sent.length]).toEqual([3, 0]);
    await turn(told.world, told.client, { block: 102n, time: 1_000n });
    expect(told.world.sent.map((each) => each.rank)).toEqual([0, 2, 3]);
    // Its posts offer their cap two of its blocks before their deadline.
    expect(told.world.sent.map((each) => each.options?.reprice?.capLeadSeconds)).toEqual([2n, 2n, 2n]);
  });

  it('wipe the set made ready for a phase that never came', async () => {
    const { signers, world, client } = ceremonyOf(4);
    await turn(world, client, { block: 100n, time: 988n, state: offchain });
    expect(world.readied).toHaveLength(3);
    expect([0, 2, 3].map((rank) => signers[rank]!.hasNonce(slot(rank, 1)))).toEqual([true, true, true]);
    // The node's next block is already in the nonce phase, so the posts were never handed over. The
    // sets made for them can never be on the contract, and each place posts a new one.
    await turn(world, client, { block: 102n, time: 1_012n, state: noncePhase });
    expect([0, 2, 3].map((rank) => signers[rank]!.hasNonce(slot(rank, 1)))).toEqual([false, false, false]);
    expect(world.sent.map((each) => [each.rank, each.ready])).toEqual([
      [0, false],
      [2, false],
      [3, false],
    ]);
    expect(world.sent.map((each) => bytesToHex(each.data))).not.toEqual(world.readied.map((items) => bytesToHex(items)));
    expect([0, 2, 3].map((rank) => signers[rank]!.hasNonce(slot(rank, 2)))).toEqual([true, true, true]);
  });

  it('hold a new set whenever a post is made again, and a place signs with the one set the contract holds', async () => {
    const { signers, world, client } = ceremonyOf(3);
    const attempt = { status: Status.Offchain, round: 0, members: 0b011n, called: 0n, removed: 0n, phaseEnd: 1_000n };
    await turn(world, client, { block: 100n, time: 988n, state: attempt });
    expect(world.readied).toHaveLength(3);
    // The early posts go wrong in three ways. Rank 0's and rank 1's were handed to the node and no
    // answer came. Rank 2's never left the client.
    world.fails = (send) => (send.rank === 2 ? new NotSentError('postNonces', new Error('fetch failed')) : new Error('The request took too long to respond'));
    await turn(world, client, { block: 101n, time: 1_000n });
    expect(world.sent.map((each) => each.rank)).toEqual([0, 1, 2]);
    // A set whose post never left is wiped at once. One whose post may have reached a node is kept: the contract may hold it yet.
    expect(signers.map((signer, rank) => signer.hasNonce(slot(rank, 1)))).toEqual([true, true, false]);

    // Rank 0's post landed after all. The nonce phase shows it, and the client posts again for the other two alone.
    world.land(world.sent[0]!);
    world.fails = () => undefined;
    await turn(world, client, { block: 102n, time: 1_012n, state: { status: Status.Nonce, round: 1, members: 0b111n, called: 0b111n, phaseEnd: 1_120n } });
    expect(world.sent.slice(3).map((each) => [each.kind, each.rank, each.ready])).toEqual([
      ['nonces', 1, false],
      ['nonces', 2, false],
    ]);
    // A post made again holds new nonces: every post the client ever handed over holds a set of its own.
    expect(new Set(world.sent.map((each) => bytesToHex(each.data))).size).toBe(5);

    // The signature phase. Rank 0 signs with its first set and rank 1 with its second: the sets the contract holds.
    await turn(world, client, { block: 103n, time: 1_132n, state: { status: Status.Signature, members: 0b011n, phaseEnd: 1_240n } });
    expect(shapeOf(world.sent.slice(5))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect(signatureOf(world, 0b011n, 1)).toHaveLength(64);
    // Rank 1's first set never reached the contract. It signed nothing, and it is wiped with the set that signed.
    expect([slot(0, 1), slot(0, 2)].map((id) => signers[0]!.hasNonce(id))).toEqual([false, false]);
    expect([slot(1, 1), slot(1, 2)].map((id) => signers[1]!.hasNonce(id))).toEqual([false, false]);
    // The standby signed nothing and keeps the set the contract holds for it.
    expect(signers[2]!.hasNonce(slot(2, 2))).toBe(true);
  });

  it('are priced up to the cap for one post, within the budget of the epoch, and a partial-signature post starts where its place\'s nonce post landed', async () => {
    const cap = 10n ** 15n;
    const { world, client } = ceremonyOf(4, { postTipCap: cap, epochTipBudget: 3n * cap, capLeadSeconds: 2n, postWaitMs: 5_000 });
    world.landingTip = GWEI;
    // Four posts go out together. The budget has three caps, so the last goes with a ladder that has no
    // steps: it is never priced again, and it keeps the phase's deadline all the same.
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b1111n, called: 0b1111n, phaseEnd: 1_000n } });
    expect(world.sent.map((each) => [each.rank, each.options?.reprice?.steps])).toEqual([
      [0, undefined],
      [1, undefined],
      [2, undefined],
      [3, []],
    ]);
    expect(world.sent[0]!.options?.reprice).toMatchObject({ deadline: 1_000n, cap, capLeadSeconds: 2n, receiptWaitMs: 5_000 });
    expect(world.sent[0]!.options?.reprice?.startTip).toBeUndefined();
    expect(world.sent[3]!.options?.reprice).toMatchObject({ deadline: 1_000n, cap, receiptWaitMs: 5_000 });
    expect(world.sent[3]!.options?.reprice?.startTip).toBeUndefined();
    expect(world.sent.map((each) => each.options?.gas)).toEqual([undefined, undefined, undefined, undefined]);
    expect(world.logged('tip budget used up')).toHaveLength(1);

    // Each post that landed paid a tenth of its cap, and the rest of its cap is free again: both
    // partial-signature posts get a ladder, which starts at the tip the place's nonce post landed at.
    await turn(world, client, { block: 101n, state: { status: Status.Signature, members: 0b0011n, phaseEnd: 1_100n } });
    expect(byRank(world.sent.slice(4)).map((each) => [each.kind, each.rank, each.options?.reprice?.cap, each.options?.reprice?.startTip, each.options?.reprice?.deadline])).toEqual([
      ['partials', 0, cap, GWEI, 1_100n],
      ['partials', 1, cap, GWEI, 1_100n],
    ]);
  });

  it('keep the whole cap of a post whose outcome is not known, and give back that of one that was never sent', async () => {
    const cap = 10n ** 15n;
    const { world, client } = ceremonyOf(2, { postTipCap: cap, epochTipBudget: 2n * cap });
    // Rank 0's post gets no answer from the node. Rank 1's never leaves the client.
    world.fails = (send) => (send.rank === 0 ? new Error('The request took too long to respond') : new NotSentError('postNonces', new Error('fetch failed')));
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n, called: 0b11n } });
    expect(world.sent.map((each) => each.options?.reprice?.steps)).toEqual([undefined, undefined]);
    // Both go again. One cap is still taken by the post that may have landed, so only one of the two is priced again.
    await turn(world, client, { block: 101n });
    expect(world.sent.slice(2).map((each) => each.options?.reprice?.steps)).toEqual([undefined, []]);
  });

  it('are not posted for a second place in a blob the client posted for another', async () => {
    // Two places whose signers hand out the same nonces, which no two signers of the client's do.
    const real = makeSigners(2, 'client');
    const same = real[0]!.createNonce('one nonce for both places');
    const wiped: string[][] = [[], []];
    const signers = real.map(
      (signer, rank) =>
        ({
          publicKey: signer.publicKey,
          createNonce: () => same,
          hasNonce: () => true,
          discardNonces: (prefix: string) => {
            wiped[rank]!.push(prefix);
          },
        }) as unknown as Signer,
    );
    const world = new Chain();
    world.places = placesOf(signers);
    const client = clientOf(world, storeOf(signers));
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: 0b11n, called: 0b11n } });
    expect(world.sent.map((each) => [each.kind, each.rank])).toEqual([['nonces', 0]]);
    expect(world.logged('nonce post failed')).toEqual([{ epoch: EPOCH, round: 1, rank: 1, reason: expect.stringContaining('a blob is posted for one place only') }]);
    // The set that was not posted is wiped, and the one that was posted is not.
    expect(wiped[1]).toContain(`epoch-${EPOCH}/onchain/1/1/`);
    expect(wiped[0]).not.toContain(`epoch-${EPOCH}/onchain/0/1/`);
  });

  it('take from the budget what an early post that reverted in its block paid, and no more', async () => {
    const cap = 10n ** 15n;
    const { world, client } = ceremonyOf(2, { postTipCap: cap, epochTipBudget: 3n * cap });
    const attempt = { status: Status.Offchain, round: 0, members: 0b11n, called: 0n, removed: 0n, phaseEnd: 1_000n };
    await turn(world, client, { block: 100n, time: 988n, state: attempt });
    expect(world.readied).toHaveLength(2);
    // The early posts go out with their set gas limit. Each runs out of it and reverts in its block, at a
    // tip of a gwei for each unit: two fifths of the cap.
    world.fails = () => new RevertedCallError('postNonces', { blockNumber: 104n, gasUsed: DEFAULT_EARLY_POST_GAS } as never, GWEI);
    await turn(world, client, { block: 103n, time: 1_000n });
    expect(world.sent.map((each) => [each.rank, each.ready, each.options?.gas])).toEqual([
      [0, true, DEFAULT_EARLY_POST_GAS],
      [1, true, DEFAULT_EARLY_POST_GAS],
    ]);
    // The nonce phase asks both places again. What the reverted posts paid stays taken and the rest of
    // their caps came back, so both new posts have a ladder. Had each kept its whole cap, the second
    // would have none.
    world.fails = () => undefined;
    await turn(world, client, { block: 104n, time: 1_012n, state: { status: Status.Nonce, round: 1, members: 0b11n, called: 0b11n, phaseEnd: 1_120n } });
    expect(world.sent.slice(2).map((each) => [each.rank, each.ready, each.options?.reprice?.steps])).toEqual([
      [0, false, undefined],
      [1, false, undefined],
    ]);
    expect(world.logged('tip budget used up')).toEqual([]);
  });

  it('have a budget, where the client is given none, that grows with the places the miner holds', async () => {
    // Nine places, one more than eight caps would leave a ladder for.
    const { world, client } = ceremonyOf(9);
    const all = (1n << 9n) - 1n;
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, members: all, called: all } });
    expect(world.sent.map((each) => [each.options?.reprice?.cap, each.options?.reprice?.steps])).toEqual(
      Array.from({ length: 9 }, () => [DEFAULT_POST_TIP_CAP, undefined]),
    );
    expect(world.logged('tip budget used up')).toEqual([]);
  });
});

describe("the committee's word for a batch", () => {
  /** Two messages a made-up batch of one request signs. */
  const MESSAGES = [0, 1].map((i) => sha256(utf8ToBytes(`message ${i}`)));

  /** The records of the made-up batch, which name its final signatures. */
  const recordsOf = (signatures: Uint8Array[]): SignedRecord[] => {
    const all = concatBytes(...signatures);
    const record = { claim: zeroHash, isPrivate: false, depositTxid: zeroHash, operators: `0x${'00'.repeat(28)}` as Hex, transactions: zeroHash, signatures: keccak256(all) };
    return [{ id: 0n, record, signatures: all }];
  };

  /** A stage 2 epoch whose batch signs `MESSAGES`, with two places, both the client's. */
  function batchEpoch() {
    vi.spyOn(BatchSource.prototype, 'messages').mockResolvedValue(MESSAGES);
    vi.spyOn(BatchSource.prototype, 'records').mockImplementation(async (_epoch, _state, _committee, signatures) => recordsOf(signatures));
    const made = ceremonyOf(2);
    made.world.protocol = { ...PROTOCOL, stage: 2 };
    made.world.messageCount = MESSAGES.length;
    return { ...made, ranked: committeeOf(made.world.places, 0b11n) };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** What each place posted to the relay under `topic`, by rank. */
  const relayedOn = (world: Chain, topic: string): Map<number, Uint8Array> =>
    new Map(world.relayed.filter((message) => message.topic === topic).map((message) => [parseInt(message.sender.slice(0, 4), 16), hexToBytes(message.payload)]));

  /**
   * What a member signs to give its word, worked out from each member's nonces and partial signatures for
   * the batch, by rank: every final signature, which must verify under the committee's output key, the
   * records they make, and the message of those records.
   */
  function wordMessage(ranked: RankedCommittee, nonces: Map<number, Uint8Array>, partials: Map<number, Uint8Array>): Uint8Array {
    const part = (posted: Uint8Array, j: number, size: number): Uint8Array => posted.subarray(j * size, (j + 1) * size);
    const signatures = combineMessages(
      keysUnder(ranked.committee, 'output'),
      MESSAGES.map((msg, j) => ({
        msg,
        aggNonce: musig2.nonceAggregate(ranked.memberRanks.map((rank) => part(nonces.get(rank)!, j, NONCE_SIZE))),
        partials: ranked.memberRanks.map((rank) => part(partials.get(rank)!, j, PARTIAL_SIG_SIZE)),
      })),
    );
    const { root, blobHash } = batchWord(recordsOf(signatures), PROVER);
    return batchMessage(PROTOCOL.chainId, CEREMONY, EPOCH, root, blobHash);
  }

  /** The members' parts of the word added up: a signature that must verify under the committee's internal key. */
  function wordSignature(ranked: RankedCommittee, msg: Uint8Array, nonces: Map<number, Uint8Array>, parts: Map<number, Uint8Array>): Uint8Array {
    const aggNonce = musig2.nonceAggregate(ranked.memberRanks.map((rank) => nonces.get(rank)!));
    return combineMessages(keysUnder(ranked.committee, 'internal'), [{ msg, aggNonce, partials: ranked.memberRanks.map((rank) => parts.get(rank)!) }])[0]!;
  }

  /** The off-chain attempt of the epoch, at a block too early for any nonce post of the first nonce phase. */
  const attempt = { status: Status.Offchain, round: 0, batchCount: 1, members: 0b11n, called: 0n, phaseEnd: 1_000n };

  it('is signed in the off-chain attempt under the internal key, over the records of the batch signatures made under the output key', async () => {
    const { world, client, ranked } = batchEpoch();
    await turn(world, client, { block: 100n, state: attempt });
    // Each seat's nonces are the batch's two messages' and then the word's.
    const nonces = relayedOn(world, offchainNonceTopic(PROTOCOL, EPOCH));
    const forBatch = new Map([...nonces].map(([rank, posted]) => [rank, posted.subarray(0, MESSAGES.length * NONCE_SIZE)]));
    const forWord = new Map([...nonces].map(([rank, posted]) => [rank, posted.subarray(MESSAGES.length * NONCE_SIZE)]));
    const msg = wordMessage(ranked, forBatch, relayedOn(world, offchainPartialTopic(PROTOCOL, EPOCH)));
    const word = wordSignature(ranked, msg, forWord, relayedOn(world, wordPartialTopic(PROTOCOL, EPOCH, 0)));
    expect(schnorr.verify(word, msg, ranked.committee.internalKey)).toBe(true);
    expect(schnorr.verify(word, msg, ranked.committee.outputKey)).toBe(false);
    expect(world.logged('word given')).toEqual([
      { epoch: EPOCH, round: 0, rank: 0 },
      { epoch: EPOCH, round: 0, rank: 1 },
    ]);
  });

  it('is given from what the relay shows under each topic it asks, where the relay serves every post it holds whatever the topic', async () => {
    const { world, client } = batchEpoch();
    // Read for the partial signatures, the relay serves each seat's nonce post first.
    world.servesEveryTopic = true;
    await turn(world, client, { block: 100n, state: attempt });
    expect(world.logged('word given')).toHaveLength(2);
    expect(world.logged('relay part failed')).toEqual([]);
  });

  it("is signed in an on-chain round under the internal key, once every member's partial signatures are on the contract", async () => {
    const { world, client, ranked } = batchEpoch();
    await turn(world, client, { block: 100n, state: { status: Status.Nonce, round: 1, batchCount: 1, members: 0b11n, called: 0b11n } });
    // In the signature phase each member signs the batch on chain first, and then puts its nonce for the word on the relay.
    await turn(world, client, { block: 101n, state: { status: Status.Signature, phaseEnd: 1_100n } });
    expect(shapeOf(world.sent.slice(2))).toEqual([
      ['partials', 1, 0],
      ['partials', 1, 1],
    ]);
    expect([...relayedOn(world, wordNonceTopic(PROTOCOL, EPOCH, 1)).keys()]).toEqual([0, 1]);
    expect(relayedOn(world, wordPartialTopic(PROTOCOL, EPOCH, 1)).size).toBe(0);
    // The next turn reads both members' posts on the contract, and each gives its word.
    await turn(world, client, { block: 102n });
    const ofRound = (posts: Post[]): Map<number, Uint8Array> => new Map(posts.filter((post) => post.round === 1).map((post) => [post.rank, post.data]));
    const msg = wordMessage(ranked, ofRound(world.noncePosts), ofRound(world.partialPosts));
    const word = wordSignature(ranked, msg, relayedOn(world, wordNonceTopic(PROTOCOL, EPOCH, 1)), relayedOn(world, wordPartialTopic(PROTOCOL, EPOCH, 1)));
    expect(schnorr.verify(word, msg, ranked.committee.internalKey)).toBe(true);
    expect(schnorr.verify(word, msg, ranked.committee.outputKey)).toBe(false);
  });
});

/** The error a check-in's estimate throws when the contract refuses it with `error` for a credit. */
function refusal(error: string, credit: bigint): NotSentError {
  const abi = parseAbi([`error ${error}(uint64 credit)`]) as Abi;
  const data = encodeErrorResult({ abi, errorName: error, args: [credit] });
  return new NotSentError('checkIn', new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi, data, functionName: 'checkIn' }), { abi, args: [], functionName: 'checkIn' }));
}

describe('the final rankings the client works from', () => {
  const WINDOW = 3;
  const entryOf = (root: Hex, place: number): RankedEntry => ({ solutionHash: rootOf(place), miner: account.address, keyRoot: root, claimNumber: BigInt(place + 1) });

  /**
   * A client with three lists of keys for solutions it revealed in epoch 5, while no ceremony runs. The
   * final ranking of epoch 5 holds the first two. The reveal of the second came last, and a node that
   * is behind shows the ranking without it. Epoch 6's draw makes `signerPicks` picks, each on one of the
   * first `rankedPlaces` places of epoch 5's ranking.
   */
  function afterEpoch5(rankedPlaces: number, signerPicks: number) {
    const world = new Chain();
    world.ceremonyEpoch = 0n;
    world.miningEpoch = 6n;
    const keys = KeyStore.inMemory();
    const [held, late, lost] = [0, 1, 2].map(() => keys.create(account.address, 5n, WINDOW)) as [Hex, Hex, Hex];
    const final = [entryOf(held, 0), entryOf(late, 1)];
    const seen = { behind: true, rankingReads: [] as (bigint | undefined)[], checkIns: [] as OwnCheckIn[][], options: [] as (SendOptions | undefined)[], refuses: [] as Error[] };
    const rules = { creditWindow: 1, rankedPlaces, signerPicks };
    const seed = rootOf(77);
    Object.assign(world.selection, {
      ranking: async (_epoch: bigint, block?: bigint) => {
        seen.rankingReads.push(block);
        return seen.behind ? final.slice(0, 1) : final;
      },
      epochInfo: async () => ({ seeded: true, seedBlock: 1n }),
      // Epoch 6's draw is ten seconds into its check-ins. No later epoch has a draw here.
      drawInfo: async (draw: bigint) => (draw === 6n ? { seedBlock: 590n, seededAt: 1_000n, places: 3, present: 0n, seed } : { seedBlock: 0n }),
      checkInWindow: async () => 120n,
      chainTime: async () => 1_010n,
      drawRules: async () => rules,
      checkIn: async (_owner: HDAccount, _epoch: bigint, own: OwnCheckIn[], options?: SendOptions) => {
        seen.checkIns.push(own);
        seen.options.push(options);
        const refused = seen.refuses.shift();
        if (refused) throw refused;
        return '0x01';
      },
    });
    return { world, keys, held, late, lost, final, seen, picked: picksOf(seed, 6n, rules), client: clientOf(world, keys) };
  }

  it('delete no list of keys on a ranking read while its last reveal could still be missing', async () => {
    const { world, keys, held, late, lost, final, seen, client } = afterEpoch5(1, 4);
    // Mining for epoch 6 has just opened. The node that answers has not seen the client's last reveal.
    await turn(world, client, { block: 600n });
    // The client checks in with the entry of the ranking it read, and reads no other.
    expect(seen.checkIns).toEqual([[{ pick: 0, credit: creditOf(5n, 0), key: keys.shown(held, 6n), entry: final[0] }]]);
    expect(seen.rankingReads).toEqual([600n]);
    await turn(world, client, { block: 601n });
    // The ranking it read lacks the second solution, and the list of that solution is still there.
    expect([held, late, lost].map((root) => keys.has(root))).toEqual([true, true, true]);
    expect(world.logged('key lists deleted')).toEqual([]);

    // An epoch later the ranking is read again, at one block, from a node that has seen every reveal.
    // It differs from the one the client kept, and only the list of the solution that never ranked goes.
    seen.behind = false;
    world.miningEpoch = 7n;
    await turn(world, client, { block: 700n });
    expect(seen.rankingReads).toEqual([600n, 700n]);
    expect(world.logged('ranking read again differs')).toEqual([{ epoch: 5n }]);
    expect([held, late, lost].map((root) => keys.has(root))).toEqual([true, true, false]);
    expect(world.logged('key lists deleted')).toEqual([{ epoch: 5n, lists: 1, why: 'out of the final ranking or cancelled' }]);
    // The ranking read then is kept, and not read again.
    await turn(world, client, { block: 701n });
    expect(seen.rankingReads).toEqual([600n, 700n]);
  });

  it('delete no list while the block read does not show the epoch after the ranking final too', async () => {
    const { world, keys, lost, seen, client } = afterEpoch5(1, 4);
    seen.behind = false;
    // The turn's own read says epoch 7 is being mined, and the node asked for the ranking is an epoch behind.
    let asked = 0;
    world.selection.miningEpoch = async (block?: bigint) => {
      asked += 1;
      return block === undefined ? 7n : 6n;
    };
    await turn(world, client, { block: 700n });
    expect(asked).toBeGreaterThan(1);
    expect(keys.has(lost)).toBe(true);
  });

  it('keep the list of a credit whose cancellation is not deep enough to stay', async () => {
    const { world, keys, held, late, lost, seen, client } = afterEpoch5(1, 4);
    seen.behind = false;
    world.miningEpoch = 7n;
    // The credit of the first place was cancelled three blocks ago, in a block the chain can still replace.
    world.selection.cancellations = async () => [{ credit: creditOf(5n, 0), blockNumber: 697n }];
    await turn(world, client, { block: 700n });
    expect([held, late, lost].map((root) => keys.has(root))).toEqual([true, true, false]);
    // Eight blocks deep, it stays cancelled, and the list goes.
    await turn(world, client, { block: 705n });
    expect([held, late].map((root) => keys.has(root))).toEqual([false, true]);
  });

  it('are read again when the contract says an entry is not its credit\'s', async () => {
    const { world, seen, final, client } = afterEpoch5(1, 4);
    seen.refuses.push(refusal('Selection__WrongEntry', creditOf(5n, 0)));
    await turn(world, client, { block: 600n });
    expect(seen.checkIns).toHaveLength(1);
    expect(world.logged('ranking dropped')).toEqual([{ draw: 6n, epoch: 5n, why: 'Selection__WrongEntry' }]);
    // The next turn reads the ranking of epoch 5 again and checks in with what it reads.
    seen.behind = false;
    await turn(world, client, { block: 601n });
    expect(seen.rankingReads).toEqual([600n, 601n]);
    expect(seen.checkIns.map((own) => own.map((each) => each.entry))).toEqual([[final[0]], [final[0]]]);
    expect(world.logged('checked in')).toHaveLength(1);
  });

  it('leave out a pick the contract says is on a cancelled credit, and send the others', async () => {
    const { world, seen, picked, client } = afterEpoch5(2, 16);
    seen.behind = false;
    // The draw's picks land on both places of the ranking, and both are the client's.
    expect(picked).toEqual(expect.arrayContaining([creditOf(5n, 0), creditOf(5n, 1)]));
    const [first, second] = [creditOf(5n, 0), creditOf(5n, 1)].sort((a, b) => picked.indexOf(a) - picked.indexOf(b)) as [bigint, bigint];
    // A fault cancelled the second credit, which the client's log does not show yet.
    seen.refuses.push(refusal('Selection__NotLive', second));
    await turn(world, client, { block: 600n });
    expect(seen.checkIns.map((own) => own.map((each) => each.credit))).toEqual([[first, second], [first]]);
    expect(world.logged('checked in')).toHaveLength(1);
    // The client holds no place in the epoch being signed, so its budget holds one cap, for its check-ins.
    // The refused call was never sent and gave its cap back, so the one that follows has a ladder too.
    expect(seen.options.map((options) => [options?.reprice?.cap, options?.reprice?.steps])).toEqual([
      [DEFAULT_POST_TIP_CAP, undefined],
      [DEFAULT_POST_TIP_CAP, undefined],
    ]);
    // Neither pick is tried again in this draw.
    await turn(world, client, { block: 601n });
    expect(seen.checkIns).toHaveLength(2);
  });
});

describe("a miner's check-in", () => {
  /**
   * A client that holds place 0 of epoch 7, which is in its first nonce phase, and checks in for a credit
   * of epoch 7's ranking in the draw of epoch 8, on a chain `chainId`. The draw is ten seconds into its
   * check-ins, which last 120 seconds from the seed's block at time 1,000, and each of its picks lands on
   * that credit.
   */
  function checkingIn(options: Partial<SignerClientOptions> = {}, chainId: number = SEPOLIA_ID) {
    const signers = makeSigners(1, 'client');
    const world = new Chain(chainId);
    world.places = placesOf(signers);
    world.miningEpoch = 8n;
    const lists = KeyStore.inMemory();
    const root = lists.create(account.address, 7n, 3);
    const keys = Object.assign(storeOf(signers), { shown: (keyRoot: Hex, draw: bigint) => lists.shown(keyRoot, draw) });
    const seen = { checkIns: [] as OwnCheckIn[][], options: [] as (SendOptions | undefined)[] };
    Object.assign(world.selection, {
      epochInfo: async () => ({ seeded: true, seedBlock: 1n }),
      drawInfo: async () => ({ seedBlock: 790n, seededAt: 1_000n, places: 3, present: 0n, seed: rootOf(88) }),
      checkInWindow: async () => 120n,
      chainTime: async () => 1_010n,
      drawRules: async () => ({ creditWindow: 1, rankedPlaces: 1, signerPicks: 4 }),
      ranking: async () => [{ solutionHash: rootOf(0), miner: account.address, keyRoot: root, claimNumber: 1n }],
      checkIn: async (_owner: HDAccount, _epoch: bigint, own: OwnCheckIn[], options?: SendOptions) => {
        seen.checkIns.push(own);
        seen.options.push(options);
        return '0x01';
      },
    });
    return { world, seen, client: clientOf(world, keys, options) };
  }

  it('goes out with a ladder up to the cap for one post until the last block the window can hold it in, also from a miner with no place in the epoch being signed', async () => {
    // The miner holds no place in epoch 7, and its budget for the epoch holds one cap, for its check-ins.
    const testnet = checkingIn();
    testnet.world.places = [];
    await turn(testnet.world, testnet.client, { block: 100n });
    expect(testnet.world.sent).toEqual([]);
    expect(testnet.seen.checkIns).toHaveLength(1);
    // Blocks come twelve seconds apart, so the last that can hold a check-in before the window ends at
    // 1,120 is at 1,108. The cap is due two blocks before it.
    expect(testnet.seen.options).toHaveLength(1);
    expect(testnet.seen.options[0]?.reprice).toMatchObject({ deadline: 1_108n, cap: DEFAULT_POST_TIP_CAP, receiptWaitMs: DEFAULT_POST_WAIT_MS, capLeadSeconds: 24n });
    expect(testnet.seen.options[0]?.reprice?.steps).toBeUndefined();
    expect(testnet.seen.options[0]?.gas).toBeUndefined();
    expect(testnet.world.logged('tip budget used up')).toEqual([]);

    // On a local chain whose block time the client is not told, the deadline is the window's last second.
    const local = checkingIn({}, ANVIL_CHAIN_ID);
    local.world.places = [];
    await turn(local.world, local.client, { block: 100n });
    expect(local.seen.options[0]?.reprice).toMatchObject({ deadline: 1_119n, cap: DEFAULT_POST_TIP_CAP, receiptWaitMs: DEFAULT_POST_WAIT_MS });
    expect(local.seen.options[0]?.reprice?.capLeadSeconds).toBeUndefined();
    expect(local.seen.options[0]?.reprice?.steps).toBeUndefined();
  });

  it("takes its cap from the budget of the epoch being signed, which that epoch's posts take theirs from", async () => {
    const cap = 10n ** 15n;
    // A cap and a half: room for a cap beside what a post in a block paid, and not for two caps.
    const settings = { postTipCap: cap, epochTipBudget: (3n * cap) / 2n };
    // The turn posts the place's nonces first. The post lands, paying a tenth of its cap, and the check-in
    // that follows has a ladder.
    const landed = checkingIn(settings);
    await turn(landed.world, landed.client, { block: 100n });
    expect(landed.world.sent.map((each) => each.kind)).toEqual(['nonces']);
    expect(landed.seen.options.map((options) => options?.reprice?.steps)).toEqual([undefined]);

    // The post's outcome is not known, so its whole cap stays taken, and the check-in is sent once, at the
    // node's tip, still with the window's deadline.
    const unknown = checkingIn(settings);
    unknown.world.fails = () => new Error('The request took too long to respond');
    await turn(unknown.world, unknown.client, { block: 100n });
    expect(unknown.world.logged('nonce post failed')).toHaveLength(1);
    expect(unknown.seen.options.map((options) => options?.reprice?.steps)).toEqual([[]]);
    expect(unknown.seen.options[0]?.reprice).toMatchObject({ deadline: 1_108n, cap });
    expect(unknown.world.logged('tip budget used up')).toEqual([{ epoch: EPOCH, budget: (3n * cap) / 2n, taken: cap }]);
  });

  /** Counts the turn's looks at the epoch being mined, which its seed step and its mining make and nothing before them. */
  function countingLooks(client: ReturnType<typeof checkingIn>): { looks: number } {
    const seen = { looks: 0 };
    Object.assign(client.world.selection, {
      epochInfo: async () => {
        seen.looks++;
        return { seeded: true, seedBlock: 1n };
      },
    });
    return seen;
  }

  it("waits, while a batch still has signing of the client's due and its next post is due within three blocks, until the draw's window closes within 75 seconds, and the turn of the mining does nothing", async () => {
    for (const [elapsed, checksIn] of [
      [10n, false],
      [44n, false],
      [45n, true],
    ] as const) {
      const signing = checkingIn();
      Object.assign(signing.world.selection, { chainTime: async () => 1_000n + elapsed });
      const seen = countingLooks(signing);
      // Epoch 7's batch holds a request, and its first nonce phase asks the client's place. The signature
      // phase that follows opens at 1,040, which is less than three blocks after the check-in would go.
      await turn(signing.world, signing.client, { block: 100n, state: { batchCount: 1, phaseEnd: 1_040n } });
      expect(signing.world.sent.map((each) => each.kind)).toEqual(['nonces']);
      expect(signing.seen.checkIns).toHaveLength(checksIn ? 1 : 0);
      // Neither the seed of the epoch being mined nor its mining is seen to in the turn.
      expect(seen.looks).toBe(0);
    }
  });

  it("goes out between posts while a batch has signing of the client's due, with a ladder that offers the cap two blocks before the next post is due", async () => {
    // The place's nonces land in the turn's signing, and the phase that follows opens at 1,080, more than
    // three blocks after the check-in goes at 1,010. The window's last block is at 1,108.
    const between = checkingIn();
    const seen = countingLooks(between);
    await turn(between.world, between.client, { block: 100n, state: { batchCount: 1, phaseEnd: 1_080n } });
    expect(between.world.sent.map((each) => each.kind)).toEqual(['nonces']);
    expect(between.seen.checkIns).toHaveLength(1);
    expect(between.seen.options[0]?.reprice).toMatchObject({ deadline: 1_108n, cap: DEFAULT_POST_TIP_CAP, capLeadSeconds: 52n });
    expect(seen.looks).toBe(0);

    // A next post due after the window has ended leaves the ladder its own lead before the deadline.
    const later = checkingIn();
    await turn(later.world, later.client, { block: 100n, state: { batchCount: 1, phaseEnd: 1_300n } });
    expect(later.seen.checkIns).toHaveLength(1);
    expect(later.seen.options[0]?.reprice).toMatchObject({ deadline: 1_108n, capLeadSeconds: 24n });
  });

  it('waits after a post of the phase failed, which the next turn of signing makes again, until the window is about to close', async () => {
    for (const [elapsed, checksIn] of [
      [10n, false],
      [45n, true],
    ] as const) {
      const failed = checkingIn();
      Object.assign(failed.world.selection, { chainTime: async () => 1_000n + elapsed });
      failed.world.fails = () => new Error('execution reverted');
      await turn(failed.world, failed.client, { block: 100n, state: { batchCount: 1, phaseEnd: 1_300n } });
      expect(failed.world.logged('nonce post failed')).toHaveLength(1);
      expect(failed.seen.checkIns).toHaveLength(checksIn ? 1 : 0);
    }
  });

  /**
   * A client whose first turn of signing posted its place's nonces for round 1 of a batch's epoch, and
   * whose round 2 then asks for new ones, with a post that waits for its block until the test lets it
   * land. The chain's time is the test's to set.
   */
  async function waitingPost(): Promise<{ client: SignerClient; seen: ReturnType<typeof checkingIn>['seen']; clock: { time: bigint }; land: () => void; world: Chain }> {
    const { world, seen, client } = checkingIn();
    const clock = { time: 1_010n };
    Object.assign(world.selection, { chainTime: async () => clock.time });
    world.state = { ...world.state, batchCount: 1, phaseEnd: 1_300n };
    await client.signTurn();
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    const post = world.ceremony.postNonces.bind(world.ceremony);
    Object.assign(world.ceremony, {
      postNonces: async (...args: Parameters<CeremonyClient['postNonces']>) => {
        await landed;
        return post(...args);
      },
    });
    world.state = { ...world.state, round: 2, nonces: 0n };
    return { client, seen, clock, land, world };
  }

  it('comes from the turns of the check-ins while a turn of signing waits for its post, once the window is about to close', async () => {
    const { client, seen, clock, land, world } = await waitingPost();
    const signing = client.signTurn();
    // The turn of signing reaches its post, which waits.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(world.sent).toHaveLength(1);
    // Ten seconds into the window the post is in the way, and nothing is sent.
    await client.checkInTurn();
    expect(seen.checkIns).toHaveLength(0);
    // With 75 seconds of the window left the check-in goes, while the post still waits.
    clock.time = 1_045n;
    await client.checkInTurn();
    expect(seen.checkIns).toHaveLength(1);
    land();
    await signing;
    expect(world.sent.map((each) => each.round)).toEqual([1, 2]);
  });

  it('comes from turns of the check-ins that a tick starts beside its turn of signing, while that turn waits', async () => {
    const { client, seen, clock, land } = await waitingPost();
    clock.time = 1_045n;
    const ticking = client.tick();
    await vi.waitFor(() => expect(seen.checkIns).toHaveLength(1), { timeout: 2_000, interval: 20 });
    land();
    await ticking;
  });

  it('is sent with the work of the epoch that the turn of signing reads at the same time, which is read once', async () => {
    const both = checkingIn();
    const opened = both.world.selection.openedPlaces as () => Promise<DrawnPlace[]>;
    let reads = 0;
    Object.assign(both.world.selection, {
      openedPlaces: async () => {
        reads++;
        return opened();
      },
    });
    await Promise.all([both.client.signTurn(), both.client.checkInTurn()]);
    expect(reads).toBe(1);
    expect(both.seen.checkIns).toHaveLength(1);
  });

  it('goes out, and the turn goes on to the seed and the mining, where no batch has signing of the client\'s due', async () => {
    // An epoch with no deposits, whose one step is the heartbeat.
    const idle = checkingIn();
    const idleLooks = countingLooks(idle);
    await turn(idle.world, idle.client, { block: 100n, state: { batchCount: 0 } });
    expect(idle.seen.checkIns).toHaveLength(1);
    expect(idleLooks.looks).toBeGreaterThan(0);

    // A batch in which the client holds no place.
    const away = checkingIn();
    away.world.places = [];
    const awayLooks = countingLooks(away);
    await turn(away.world, away.client, { block: 100n, state: { batchCount: 1 } });
    expect(away.seen.checkIns).toHaveLength(1);
    expect(awayLooks.looks).toBeGreaterThan(0);
  });

  it('goes out from turns of its own that a tick starts, while a turn of the mining waits on a read', async () => {
    // The miner holds no place in epoch 7, so nothing but the window holds its check-in back. The mining's
    // first read, of the epoch being mined, waits until the test lets it go, as a slow endpoint can make it.
    const slow = checkingIn();
    slow.world.places = [];
    slow.world.block = 100n;
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(slow.world.selection, {
      epochInfo: async () => {
        await held;
        return { seeded: true, seedBlock: 1n };
      },
    });
    const ticking = slow.client.tick();
    await vi.waitFor(() => expect(slow.seen.checkIns).toHaveLength(1), { timeout: 2_000, interval: 20 });
    release();
    await ticking;
  });

  it('asks for the cancellations, the faulted credits and the draw rules together', async () => {
    // Each of the three answers only once the other two have been asked for, which reads made one after
    // another never get to: they would wait out the second and fail.
    const together = checkingIn();
    together.world.places = [];
    const asked = new Set<string>();
    let allAsked = (): void => {};
    const all = new Promise<void>((resolve) => {
      allAsked = resolve;
    });
    const answer = async <T>(name: string, value: T): Promise<T> => {
      asked.add(name);
      if (asked.size === 3) allAsked();
      await Promise.race([all, new Promise((_, reject) => setTimeout(() => reject(new Error(`${name} was asked for alone`)), 1_000))]);
      return value;
    };
    // The rules `checkingIn` gives.
    const rules = { creditWindow: 1, rankedPlaces: 1, signerPicks: 4 };
    Object.assign(together.world.selection, {
      cancellations: () => answer('cancellations', []),
      drawRules: () => answer('drawRules', rules),
    });
    Object.assign(together.world.ceremony, { faultedCredits: () => answer('faultedCredits', []) });
    await turn(together.world, together.client, { block: 100n });
    expect([...asked].sort()).toEqual(['cancellations', 'drawRules', 'faultedCredits']);
    expect(together.seen.checkIns).toHaveLength(1);
  });
});

describe('the seed of the epoch being mined', () => {
  /** A client whose epoch 6 is being mined from seed block 100, with nobody having stored its seed. It stores it after five blocks. */
  function unseeded(options: Partial<SignerClientOptions> = {}) {
    const world = new Chain();
    world.ceremonyEpoch = 0n;
    world.miningEpoch = 6n;
    const chain = { seeded: false, seedBlock: 100n, calls: [] as string[], fixFails: false };
    Object.assign(world.selection, {
      epochInfo: async () => ({ seeded: chain.seeded, seedBlock: chain.seedBlock, difficulty: 1n }),
      drawInfo: async () => {
        chain.calls.push('drawInfo');
        return { seedBlock: 0n };
      },
      fixSeed: async () => {
        chain.calls.push('fixSeed');
        if (chain.fixFails) throw new Error('Selection__SeedAlreadyFixed');
        chain.seeded = true;
      },
      moveSeedBlock: async () => {
        chain.calls.push('moveSeedBlock');
        chain.seedBlock = world.block + 1n;
      },
    });
    return { world, chain, client: clientOf(world, KeyStore.inMemory(), { seedWaitBlocks: 5n, ...options }) };
  }
  const sends = (calls: string[]): string[] => calls.filter((call) => call !== 'drawInfo');

  it('is stored by the client once its seed block is as old as the client waits, and by nobody twice', async () => {
    const { world, chain, client } = unseeded();
    await turn(world, client, { block: 104n });
    expect(sends(chain.calls)).toEqual([]);
    await turn(world, client, { block: 105n });
    expect(sends(chain.calls)).toEqual(['fixSeed']);
    expect(world.logged('mining seed stored')).toEqual([{ epoch: 6n, seedBlock: 100n }]);
    await turn(world, client, { block: 106n });
    expect(sends(chain.calls)).toEqual(['fixSeed']);
  });

  it('gets a new seed block from the client once its own has been out of the contract\'s reach for as long, and is stored from that one at once', async () => {
    const { world, chain, client } = unseeded();
    // The contract reads the hashes of the last 256 blocks. A call sent at block 356 lands in a later one, which cannot read block 100.
    await turn(world, client, { block: 360n });
    expect(sends(chain.calls)).toEqual([]);
    await turn(world, client, { block: 361n });
    expect(sends(chain.calls)).toEqual(['moveSeedBlock']);
    expect(world.logged('seed block moved')).toEqual([{ epoch: 6n, from: 100n }]);
    expect(chain.seedBlock).toBe(362n);
    // The new seed block's hash is not there before the chain is past it.
    await turn(world, client, { block: 362n });
    expect(sends(chain.calls)).toEqual(['moveSeedBlock']);
    await turn(world, client, { block: 363n });
    expect(sends(chain.calls)).toEqual(['moveSeedBlock', 'fixSeed']);
  });

  it('costs the turn nothing else when storing it fails', async () => {
    const { world, chain, client } = unseeded();
    chain.fixFails = true;
    await turn(world, client, { block: 105n });
    // The turn of the check-ins read the draw, and the turn of the mining went on past the failed store.
    expect(chain.calls).toEqual(['drawInfo', 'fixSeed']);
    expect(world.logged('mining seed not stored')).toEqual([{ epoch: 6n, reason: 'Selection__SeedAlreadyFixed' }]);
  });

  it('is seen to before the client mines, which waits while there is no seed to mine on', async () => {
    // The client mines this epoch. No seed can be had while the seed block is out of reach.
    const { world, chain, client } = unseeded({ mineEpochs: undefined });
    Object.assign(world.selection, {
      miningClosesAt: async () => 0n,
      ranking: async () => [],
      seed: async () => {
        chain.calls.push('seed');
        throw new Error("Epoch 6's seed is not stored, and its seed block 100 is out of the contract's reach");
      },
    });
    await turn(world, client, { block: 361n });
    // The turn of the check-ins reads the draw first; in the turn of the mining the seed block moves before the mining reads the seed.
    expect(chain.calls).toEqual(['drawInfo', 'moveSeedBlock', 'seed']);
    expect(world.logged('mining waits for a seed')).toHaveLength(1);
  });
});

describe('the lists of keys of a reveal', () => {
  const CLAIM_BLOCK = 12n;

  /** A stand-in for the selection contract whose reveal throws `fail`, if any. It records its calls in order. */
  function selectionWhere(fail?: Error) {
    const calls: string[] = [];
    const selection = {
      claim: async (_from: HDAccount, _epoch: bigint, solutions: ClaimedSolution[]) => {
        calls.push(`claim ${solutions.length}`);
        return CLAIM_BLOCK;
      },
      waitPast: async (block: bigint) => {
        calls.push(`wait past ${block}`);
      },
      reveal: async (_from: HDAccount, _epoch: bigint, solutions: RevealedSolution[]) => {
        calls.push(`reveal ${solutions.length}`);
        if (fail) throw fail;
      },
    };
    return { selection, calls };
  }

  it('are kept after a failure that leaves open whether the reveal reached a node', async () => {
    const failures = [
      new Error('The request took too long to respond'),
      new Error('reveal reverted in block 13'),
      new UnconfirmedCallError('reveal', '0x12', new Error('timed out')),
    ];
    for (const failure of failures) {
      const keys = KeyStore.inMemory();
      const events: string[] = [];
      await submitSolutions(selectionWhere(failure).selection, account, 1n, [42n, 57n], keys, 3, (event) => events.push(event));
      expect(keys.size).toBe(2);
      expect(events).toEqual(['solutions claimed', 'reveal outcome unknown']);
    }
  });

  it('are deleted when the reveal was never handed to a node', async () => {
    const keys = KeyStore.inMemory();
    const events: string[] = [];
    await submitSolutions(selectionWhere(new NotSentError('reveal', new Error('Selection__NotRanked()'))).selection, account, 1n, [42n, 57n], keys, 3, (event) => events.push(event));
    expect(keys.size).toBe(0);
    expect(events).toEqual(['solutions claimed', 'reveal not accepted']);
  });

  it('are not made when the store cannot keep one, and nothing is then revealed', async () => {
    const { selection, calls } = selectionWhere();
    const [made, deleted]: [Hex[], Hex[]] = [[], []];
    // A store whose disk takes one list and no more.
    const keys = {
      create: () => {
        if (made.length === 1) throw new Error('ENOSPC: no space left on device');
        made.push(rootOf(made.length));
        return made.at(-1)!;
      },
      delete: (...roots: Hex[]) => {
        deleted.push(...roots);
      },
    };
    const events: string[] = [];
    await submitSolutions(selection, account, 1n, [42n, 57n], keys, 3, (event) => events.push(event));
    expect(calls).toEqual(['claim 2', `wait past ${CLAIM_BLOCK}`]);
    expect(deleted).toEqual(made);
    expect(events).toEqual(['solutions claimed', 'reveal not sent']);
  });
});
