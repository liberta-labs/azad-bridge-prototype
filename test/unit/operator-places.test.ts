// What the stage 2 operator client does on the operator list of the epoch being mined: how many places
// it stands for, counting those it holds on the earlier lists of the credit window, when it stands
// again, when it sends nothing, and which seed and epoch it mines on. Against a stand-in for the
// selection contract with Selection's rules for a reveal that stands for an operator place, and one for
// the transaction set's register (`backedSlot`, `capacityOf`).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { NotSentError } from '../../src/evm.ts';
import { grind, puzzleHash, targetFor, type Solution } from '../../src/miner.ts';
import type { RankedEntry } from '../../src/selection.ts';
import { Stage2OperatorClient, type Stage2OperatorOptions } from '../../src/stage2OperatorClient.ts';
import { FakeNode } from './fakeNode.ts';
import { operatorSecret, secretKey } from './fixtures.ts';

// The client's reads of the register go to the stand-in, and no ABI is needed.
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
}));

type Call = { functionName: string; args: readonly unknown[] };
type Event = { event: string } & Record<string, unknown>;
type Place = { hash: bigint; miner: Address };

const ADDRESS = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const CONTRACTS = { portal: ADDRESS(1), desk: ADDRESS(2), token: ADDRESS(3), headers: ADDRESS(4), challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6) };
const OPERATOR = ADDRESS(0xa0);
const OTHER = ADDRESS(0xb0);
const ZERO: Hex = `0x${'00'.repeat(32)}`;
const EPOCH = 5n;
/** The time between two blocks of the public testnets, in seconds. */
const BLOCK_SECONDS = 12n;
const MAX_UINT256 = (1n << 256n) - 1n;
const hex = (hash: bigint): Hex => `0x${hash.toString(16).padStart(64, '0')}`;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * The selection contract of an epoch being mined, as the operator client reads it, with Selection's
 * rules for a reveal that stands for an operator place: each solution must be the miner's own, under
 * the operators' target and over the signers', and not on the list already, or the whole call is
 * refused; one that a full list has no room for is passed over; and a call none of whose solutions
 * takes a place is refused. A stand that lands in a block once mining has closed is refused too. The
 * register answers for the operator alone.
 */
class World {
  /** The seed of the epoch, or nothing while it is not stored and its block is out of the contract's reach. */
  seed?: Uint8Array = secretKey('seed A');
  /** The epoch being mined. */
  epoch = EPOCH;
  readonly operatorDifficulty = 1n << 12n;
  signerDifficulty = 1n << 200n;
  places = 5;
  /** How many draws an operator credit counts in (Selection.CREDIT_WINDOW). */
  window = 4;
  /** Each epoch's operator list, best first. */
  readonly lists = new Map<bigint, Place[]>();
  /** The epochs whose operator list was read, in order. */
  readonly listReads: bigint[] = [];
  /** What the register says: the operator's position plus one while it can back a request, and how many it can back. */
  backed = 1n;
  capacity = 3n;
  /** The time of the latest block, and when mining closes, or 0 while that is not known. The next block comes a block's time on. */
  now = 1_000n;
  closesAt = 0n;
  /** Calls are refused before they are sent, as when the seed block went out of reach meanwhile. */
  refuseAll = false;
  /** How many of the next stands are handed to a node and fail with an outcome that is not known. */
  lostStands = 0;
  /** The nonces of each standing reveal the contract took, of each it refused, and of each whose outcome is not known. */
  readonly stands: bigint[][] = [];
  readonly refused: bigint[][] = [];
  readonly lost: bigint[][] = [];
  readonly events: Event[] = [];
  readonly folder = mkdtempSync(join(tmpdir(), 'operator-places-'));
  readonly client: Stage2OperatorClient;

  constructor() {
    folders.push(this.folder);
    writeFileSync(join(this.folder, 'operator.json'), JSON.stringify({ setUp: true, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] }));
    const log: ClientLog = (event, details) => void this.events.push({ ...details, event });
    this.client = new Stage2OperatorClient({
      evm: { publicClient: this.publicClient, logs: async () => [] },
      ceremony: { selection: this.selection },
      contracts: CONTRACTS,
      bitcoin: new FakeNode([]).rpc,
      network: REGTEST,
      account: { address: OPERATOR },
      secret: operatorSecret(0),
      bondShares: 8n,
      folder: this.folder,
      copies: 0,
      commits: 0,
      feeRate: 2,
      log,
    } as unknown as Stage2OperatorOptions);
  }

  readonly publicClient = {
    readContract: async ({ functionName, args }: Call): Promise<unknown> => {
      switch (functionName) {
        case 'operatorSlot':
          return 1n;
        case 'backedSlot':
          return this.backed;
        case 'capacityOf': {
          const limit = args[1] as bigint;
          return this.capacity < limit ? this.capacity : limit;
        }
        default:
          throw new Error(`Unexpected read ${functionName}`);
      }
    },
  };

  readonly selection = {
    miningEpoch: async () => this.epoch,
    miningClosesAt: async () => this.closesAt,
    chainTime: async () => this.now,
    seed: async (epoch: bigint): Promise<Uint8Array> => {
      if (!this.seed) throw new Error(`Epoch ${epoch}'s seed is not stored, and its seed block 40 is out of the contract's reach`);
      return this.seed;
    },
    operatorPlaces: async () => this.places,
    creditWindow: async () => this.window,
    operatorList: async (epoch: bigint): Promise<RankedEntry[]> => {
      this.listReads.push(epoch);
      return this.listOf(epoch).map((p) => ({ solutionHash: hex(p.hash), miner: p.miner, keyRoot: ZERO, claimNumber: 0n }));
    },
    operatorTarget: async () => targetFor(this.operatorDifficulty),
    target: async () => targetFor(this.signerDifficulty),
    stand: async (miner: { address: Address }, epoch: bigint, nonces: bigint[]): Promise<void> => this.#stand(miner.address, epoch, nonces),
  };

  #stand(miner: Address, epoch: bigint, nonces: bigint[]): void {
    const refuse = (why: string): never => {
      this.refused.push(nonces);
      throw new NotSentError('reveal', new Error(`reverted: ${why}`));
    };
    if (this.refuseAll || !this.seed) refuse('the seed block is out of reach');
    if (this.backed === 0n) refuse('Selection__NotRegistered');
    // The stand lands in the next block, a block's time on. Once mining has closed a solution needs a claim.
    if (this.closesAt !== 0n && this.now + BLOCK_SECONDS >= this.closesAt) refuse('Selection__NotClaimed');
    const list = this.listOf(epoch);
    const hashes = nonces.map((nonce) => puzzleHash(this.seed!, epoch, miner, nonce));
    for (const hash of hashes) {
      if (hash >= targetFor(this.operatorDifficulty)) refuse('Selection__AboveTarget');
      if (hash < targetFor(this.signerDifficulty)) refuse('Selection__InvalidKey');
      if (list.some((p) => p.hash === hash)) refuse('Selection__DuplicateSolution');
    }
    if (this.lostStands > 0) {
      this.lostStands--;
      this.lost.push(nonces);
      throw new Error('The reveal was handed to the node, and no receipt came for it');
    }
    let entered = false;
    for (const hash of hashes) entered = this.insert({ hash, miner }, epoch) || entered;
    if (!entered) refuse('Selection__NotRanked');
    this.stands.push(nonces);
  }

  /** The operator list of the epoch being mined, best first. */
  get list(): Place[] {
    return this.listOf(this.epoch);
  }

  /** An epoch's operator list, best first. */
  listOf(epoch: bigint): Place[] {
    let list = this.lists.get(epoch);
    if (!list) this.lists.set(epoch, (list = []));
    return list;
  }

  /** Puts a solution on an epoch's list where its hash belongs, dropping the last place of a full list, and says whether it took a place. */
  insert(place: Place, epoch = this.epoch): boolean {
    const list = this.listOf(epoch);
    const at = list.filter((p) => p.hash < place.hash).length;
    if (at >= this.places) return false;
    list.splice(at, 0, place);
    if (list.length > this.places) list.pop();
    return true;
  }

  /** The places the operator holds on the list of the epoch being mined, best first. */
  own(): bigint[] {
    return this.list.filter((p) => p.miner === OPERATOR).map((p) => p.hash);
  }

  async looks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await this.client.look();
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }
}

describe("an operator's places on the operator list", { timeout: 120_000 }, () => {
  it('stands for places until it holds as many as it can back requests, and for no more', async () => {
    const world = new World();
    await world.looks(20);
    expect(world.own()).toHaveLength(3);
    expect(world.stands.flat()).toHaveLength(3);
    expect(world.refused).toEqual([]);
    // It mines nothing more while it holds all it can back.
    await world.looks(10);
    expect(world.stands.flat()).toHaveLength(3);
    // Once it can back more, it stands for those too.
    world.capacity = 4n;
    await world.looks(10);
    expect(world.own()).toHaveLength(4);
    expect(world.stands.flat()).toHaveLength(4);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('keeps the solutions of a stand no node was handed, and stands with several in one call', async () => {
    const world = new World();
    world.refuseAll = true;
    await world.looks(10);
    expect(world.stands).toEqual([]);
    // Each look found one more solution, until it had as many as it can back.
    expect(world.refused.map((nonces) => nonces.length)).toEqual([1, 2, 3, 3, 3, 3, 3, 3, 3, 3]);
    world.refuseAll = false;
    await world.looks(1);
    expect(world.stands).toEqual([world.refused.at(-1)]);
    expect(world.own()).toHaveLength(3);
  });

  it('stands again with a better solution once others push one of its places off the list', async () => {
    const world = new World();
    world.places = 4;
    world.capacity = 2n;
    await world.looks(10);
    const [best, worst] = world.own();
    expect(world.own()).toHaveLength(2);
    // Three solutions of another miner, each better than the operator's worse place, push it off.
    for (const hash of [worst! - 1n, worst! - 2n, worst! - 3n]) world.insert({ hash, miner: OTHER });
    expect(world.own()).toEqual([best]);
    await world.looks(20);
    expect(world.stands).toHaveLength(3);
    expect(world.own()).toHaveLength(2);
    // The place it took back is the worst of the other miner's.
    expect(world.list.filter((p) => p.miner === OTHER).map((p) => p.hash)).toEqual([worst! - 3n, worst! - 2n]);
    expect(world.refused).toEqual([]);
  });

  it('sends nothing while the one place a solution could take is its own', async () => {
    const world = new World();
    world.places = 4;
    world.capacity = 2n;
    await world.looks(10);
    const [best] = world.own();
    // Three places better than all of the operator's: from here a solution of its own could only push its own last place off.
    for (const hash of [1n, 2n, 3n]) world.insert({ hash, miner: OTHER });
    expect(world.own()).toEqual([best]);
    await world.looks(20);
    expect(world.stands).toHaveLength(2);
    expect(world.refused).toEqual([]);
  });

  it('sends no standing reveal while the register says it can back no request', async () => {
    const world = new World();
    world.backed = 0n;
    await world.looks(10);
    expect(world.stands).toEqual([]);
    expect(world.refused).toEqual([]);
    expect(world.of('operator-place-waits')).toEqual([{ event: 'operator-place-waits', epoch: EPOCH, reason: 'the operator can back no request' }]);
    world.backed = 1n;
    await world.looks(10);
    expect(world.own()).toHaveLength(3);
  });

  it('waits while the seed cannot be stored, and mines on the new seed once the seed block has moved', async () => {
    const world = new World();
    // A solution found on the first seed, whose block goes out of the contract's reach before the stand is sent.
    world.refuseAll = true;
    await world.looks(1);
    expect(world.refused).toHaveLength(1);
    world.seed = undefined;
    await world.looks(3);
    const waits = world.of('operator-place-waits');
    expect(waits).toHaveLength(1);
    expect(String(waits[0]!.reason)).toMatch(/out of the contract's reach/);
    expect(world.refused).toHaveLength(1);
    // The seed block moves, and the epoch has another seed.
    world.seed = secretKey('seed B');
    world.refuseAll = false;
    await world.looks(20);
    expect(world.own()).toHaveLength(3);
    // Every stand was of solutions on the new seed: the stand-in refuses one whose hash on the new seed
    // is over the target, which a solution found on the first seed nearly always is.
    expect(world.refused).toHaveLength(1);
    expect(world.of('step-failed').filter((e) => e.step === 'operator-place')).toHaveLength(1);
  });

  it('counts the places it holds on the earlier lists of the credit window against what it can back, and reads those lists once an epoch', async () => {
    // It can back two requests and holds a place on an earlier list of the window: one more place.
    const world = new World();
    world.capacity = 2n;
    world.listOf(EPOCH - 2n).push({ hash: 1n, miner: OPERATOR });
    await world.looks(20);
    expect(world.own()).toHaveLength(1);
    expect(world.stands.flat()).toHaveLength(1);
    expect(world.listReads.filter((epoch) => epoch !== EPOCH)).toEqual([EPOCH - 1n, EPOCH - 2n, EPOCH - 3n]);
    // Two places across the window: none more.
    const full = new World();
    full.capacity = 2n;
    full.listOf(EPOCH - 1n).push({ hash: 1n, miner: OPERATOR });
    full.listOf(EPOCH - 3n).push({ hash: 1n, miner: OPERATOR });
    await full.looks(20);
    expect(full.stands).toEqual([]);
    // A place on a list before the window counts in no draw this list does, and is not counted.
    const older = new World();
    older.capacity = 2n;
    older.listOf(EPOCH - BigInt(older.window)).push({ hash: 1n, miner: OPERATOR });
    await older.looks(20);
    expect(older.own()).toHaveLength(2);
    for (const w of [world, full, older]) expect(w.of('step-failed')).toEqual([]);
  });

  it("stops standing once the next block could be at mining's close", async () => {
    const world = new World();
    world.closesAt = world.now + BLOCK_SECONDS;
    await world.looks(10);
    expect(world.stands).toEqual([]);
    expect(world.refused).toEqual([]);
    world.closesAt = world.now + BLOCK_SECONDS + 1n;
    await world.looks(10);
    expect(world.own()).toHaveLength(3);
    expect(world.refused).toEqual([]);
  });

  it('passes over a solution that would also take a place in the ranking', async () => {
    const world = new World();
    // A seed whose first solution for the operator is in the lowest quarter under its target, and a
    // signers' target just above that solution, which would then take a place in the ranking too.
    const operators = targetFor(world.operatorDifficulty);
    const firstOn = (seed: Uint8Array): Solution => grind({ seed, epoch: EPOCH, payout: OPERATOR, target: operators, fromNonce: 0n, tries: 1_000_000 }).solution!;
    let i = 0;
    while (firstOn(secretKey(`seed ${i}`)).hash >= operators / 4n) i++;
    const seed = secretKey(`seed ${i}`);
    world.seed = seed;
    const first = firstOn(seed);
    world.signerDifficulty = MAX_UINT256 / (first.hash + 1n);
    expect(first.hash < targetFor(world.signerDifficulty)).toBe(true);
    await world.looks(40);
    expect(world.own()).toHaveLength(3);
    expect(world.refused).toEqual([]);
    expect(world.stands.flat()).not.toContain(first.nonce);
  });

  it('mines on the list of the next epoch once mining moves on, and drops what it found for the one before', async () => {
    const world = new World();
    world.refuseAll = true;
    await world.looks(2);
    expect(world.refused.map((nonces) => nonces.length)).toEqual([1, 2]);
    world.epoch = EPOCH + 1n;
    world.refuseAll = false;
    await world.looks(20);
    expect(world.own()).toHaveLength(3);
    expect(world.listOf(EPOCH)).toEqual([]);
    // Every stand was of solutions found for the new epoch: the stand-in refuses one whose hash for that
    // epoch is over the target, which a solution found for the epoch before nearly always is.
    expect(world.refused).toHaveLength(2);
  });

  it('drops the solutions of a stand a node was handed and whose outcome is not known, and mines others', async () => {
    const world = new World();
    world.lostStands = 1;
    await world.looks(1);
    expect(world.lost).toHaveLength(1);
    expect(world.of('step-failed').map((e) => e.step)).toEqual(['operator-place']);
    await world.looks(20);
    expect(world.own()).toHaveLength(3);
    for (const nonce of world.lost[0]!) expect(world.stands.flat()).not.toContain(nonce);
  });
});
