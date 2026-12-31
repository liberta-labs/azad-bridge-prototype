// When the stage 2 operator client frees the shares behind a request it was drawn for that never
// minted (ChallengePortal.releaseLapsed): which requests it releases, when, in which turn among the
// request's operators, which epoch the call names, and which batches it reads again. Against stand-ins
// for the transaction set's log of batches, the ceremony's log of epochs and the portal, with the
// portal's rules for the release.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address, Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex, concatBytes } from '../../src/bytes.ts';
import type { EpochRecord } from '../../src/ceremonyClient.ts';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { merkleProof, splitItems } from '../../src/merkle.ts';
import { RELEASE_TURN_BLOCKS, Stage2OperatorClient, type Stage2OperatorOptions } from '../../src/stage2OperatorClient.ts';
import { FakeNode } from './fakeNode.ts';
import { operatorSecret } from './fixtures.ts';

const { OPERATORS_PER_REQUEST } = vi.hoisted(() => ({ OPERATORS_PER_REQUEST: 3 }));

// The logs come decoded already, the calls go to the stand-in, and no ABI is needed.
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  decodeEventLog: ({ data }: { data: unknown }) => data,
}));
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
  sendCall: async (evm: unknown, _from: unknown, call: Call) => (evm as { send(call: Call): Hex }).send(call),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => ({ roster: { operatorsPerRequest: OPERATORS_PER_REQUEST } }),
}));

type Call = { address?: string; functionName: string; args: readonly unknown[] };
type Event = { event: string } & Record<string, unknown>;
type Batch = { epoch: bigint; first: bigint; count: number; assignment: Uint8Array };

const ADDRESS = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const CONTRACTS = { portal: ADDRESS(1), desk: ADDRESS(2), token: ADDRESS(3), headers: ADDRESS(4), challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6) };
const CEREMONY = ADDRESS(7);
const ZERO: Hex = `0x${'00'.repeat(32)}`;
const hex = (bytes: Uint8Array): Hex => `0x${bytesToHex(bytes)}`;
/** The operator's position in the register. */
const POSITION = 1;
/** ChallengePortal.RequestState. */
const OPEN = 0;
const MINTED = 1;
const LAPSED = 2;
const REFUSED = 3;
/** The portal's and the ceremony's settings: two epochs of mining are at least the mint window. */
const MINT_WINDOW = 7_200n;
const RECORD_EPOCHS = 3;
/** Epoch e opens at e times this, and completes 600 seconds later. */
const PERIOD = 3_600n;
/** The blocks each operator of a request waits after the one at the place before it. */
const TURN = Number(RELEASE_TURN_BLOCKS);
const openedAt = (epoch: bigint): bigint => epoch * PERIOD;
const endOf = (epoch: bigint): bigint => epoch * PERIOD + 600n;

/** A request's part of a batch's assignment: each operator's position in four bytes, then its circuit's commit and copy, here none. */
function partOf(operators: number[]): Uint8Array {
  return concatBytes(
    ...operators.map((operator) => {
      const place = new Uint8Array(9);
      new DataView(place.buffer).setUint32(0, operator);
      return place;
    }),
  );
}

/**
 * Two batches. The first, of epoch 3, holds requests 10 to 13: request 10 draws the operator and never
 * mints, 11 does not draw it, 12 draws it and has minted, and 13 draws it and was refused. The second,
 * of epoch 4, holds request 14, which draws it and never mints.
 */
const BATCHES: Batch[] = [
  { epoch: 3n, first: 10n, count: 4, assignment: concatBytes(partOf([1, 2, 3]), partOf([0, 2, 3]), partOf([1, 0, 2]), partOf([2, 1, 0])) },
  { epoch: 4n, first: 14n, count: 1, assignment: partOf([3, 1, 0]) },
];

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Operator 1, set up, with the ceremony at epoch `latest` and the portal's rules for a release. */
class World {
  /** The time of the EVM chain's latest block, and of its latest final one, and the latest block's number, which each look moves on by one. */
  now = 0n;
  final = 0n;
  block = 100n;
  readonly records: EpochRecord[] = [];
  readonly batches: Batch[];
  readonly states = new Map<bigint, number>([
    [12n, MINTED],
    [13n, REFUSED],
  ]);
  /** Requests whose release the portal refuses for now. */
  readonly refusing = new Set<bigint>();
  /** Requests another operator releases between this one's simulation of the release and its call. */
  readonly racing = new Set<bigint>();
  /** The releases that landed, every release sent, the requests whose state was read, and the releases simulated, with the block each was simulated against, in order. */
  readonly calls: { id: bigint; epoch: bigint }[] = [];
  readonly sent: bigint[] = [];
  readonly stateReads: bigint[] = [];
  readonly simulated: bigint[] = [];
  readonly simulatedAt: unknown[] = [];
  readonly events: Event[] = [];
  readonly folder = mkdtempSync(join(tmpdir(), 'operator-lapsed-'));
  client: Stage2OperatorClient;

  constructor(latest = 5n, batches = BATCHES) {
    folders.push(this.folder);
    this.batches = batches;
    for (let epoch = 3n; epoch <= latest; epoch++) {
      // Epochs 3 and 4 signed the two batches, and those after them opened with no requests.
      const batch = batches.find((b) => b.epoch === epoch);
      const batchStart = Number(batch?.first ?? 15n);
      const completed = epoch < latest ? { round: 0, members: 0n, end: endOf(epoch), outputKeyX: ZERO, root: ZERO, blobHash: ZERO } : undefined;
      this.records.push({ epoch, batchStart, batchCount: batch?.count ?? 0, keptFirst: 0, keptCount: 0, openFirst: 0, ...(completed ? { completed } : {}) });
    }
    writeFileSync(join(this.folder, 'operator.json'), JSON.stringify({ setUp: true, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] }));
    writeFileSync(join(this.folder, 'plan.json'), JSON.stringify({ stand: false }));
    this.client = this.start();
  }

  state(id: bigint): number {
    return this.states.get(id) ?? OPEN;
  }

  /** ChallengePortal.releaseLapsed, as far as it can revert. */
  #release(args: readonly unknown[]): void {
    const [id, epoch, first, part, proof] = args as [bigint, bigint, bigint, Hex, Hex[]];
    if (this.refusing.has(id)) throw new Error('reverted: refused for now');
    if (this.state(id) === MINTED || this.state(id) === LAPSED) throw new Error('reverted: RequestSettled');
    const latest = this.records.at(-1)!.epoch;
    if (epoch > latest || epoch + BigInt(RECORD_EPOCHS) <= latest) throw new Error('reverted: Ceremony__NoRecord');
    const record = this.records.find((r) => r.epoch === epoch)!;
    let deadline: bigint;
    if (id < BigInt(record.batchStart)) {
      deadline = openedAt(epoch) + MINT_WINDOW;
    } else {
      if (!record.completed || id >= BigInt(record.batchStart + record.batchCount)) throw new Error('reverted: NotSigned');
      deadline = record.completed.end + MINT_WINDOW;
    }
    if (this.now <= deadline) throw new Error('reverted: MintOpen');
    const batch = this.batches.find((b) => b.first === first)!;
    const index = Number(id - first);
    const parts = splitItems(batch.assignment, 9 * OPERATORS_PER_REQUEST);
    if (part !== hex(parts[index]!) || proof.join() !== merkleProof(parts, index).map(hex).join()) throw new Error('reverted: BadAssignment');
  }

  readonly send = (call: Call): Hex => {
    if (call.functionName !== 'releaseLapsed') throw new Error(`Unexpected call ${call.functionName}`);
    const [id, epoch] = call.args as [bigint, bigint];
    this.sent.push(id);
    // Another operator's release lands first.
    if (this.racing.delete(id)) this.states.set(id, LAPSED);
    this.#release(call.args);
    this.states.set(id, LAPSED);
    this.calls.push({ id, epoch });
    return '0x';
  };

  readonly publicClient = {
    getBlock: async (which?: { blockTag?: string }): Promise<{ timestamp: bigint }> => ({ timestamp: which?.blockTag === 'finalized' ? this.final : this.now }),
    getBlockNumber: async (): Promise<bigint> => this.block,
    readContract: async ({ functionName, args }: Call): Promise<unknown> => {
      switch (functionName) {
        case 'operatorSlot':
          return BigInt(POSITION + 1);
        case 'MINT_WINDOW':
          return MINT_WINDOW;
        case 'RECORD_EPOCHS':
          return RECORD_EPOCHS;
        case 'requestState': {
          const id = args[0] as bigint;
          this.stateReads.push(id);
          return this.state(id);
        }
        default:
          throw new Error(`Unexpected read ${functionName}`);
      }
    },
    simulateContract: async ({ functionName, args, blockTag }: Call & { blockTag?: string }): Promise<unknown> => {
      if (functionName !== 'releaseLapsed') throw new Error(`Unexpected simulation of ${functionName}`);
      this.simulated.push(args[0] as bigint);
      this.simulatedAt.push(blockTag);
      this.#release(args);
      return { result: undefined };
    },
  };

  /** The client anew, from its state file, as after a restart. */
  start(): Stage2OperatorClient {
    const log: ClientLog = (event, details) => void this.events.push({ ...details, event });
    const batchOpened = (b: Batch): unknown => ({
      data: { eventName: 'BatchOpened', args: { epoch: b.epoch, first: b.first, count: BigInt(b.count), root: ZERO, assignment: hex(b.assignment) } },
      topics: [],
    });
    return new Stage2OperatorClient({
      evm: { publicClient: this.publicClient, send: this.send, logs: async (address: string) => (address === CONTRACTS.challengeSet ? this.batches.map(batchOpened) : []) },
      ceremony: { address: CEREMONY, epochRecords: async () => this.records },
      contracts: CONTRACTS,
      bitcoin: new FakeNode([]).rpc,
      network: REGTEST,
      account: { address: ADDRESS(0xa1) },
      secret: operatorSecret(1),
      bondShares: 8n,
      folder: this.folder,
      copies: 0,
      commits: 0,
      planPath: join(this.folder, 'plan.json'),
      feeRate: 2,
      log,
    } as unknown as Stage2OperatorOptions);
  }

  /** Looks, one a block. */
  async looks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      this.block++;
      await this.client.look();
    }
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }
}

describe("the release of the requests an operator was drawn for that never minted", () => {
  it('releases each once a final block is past its deadline, and only those that never minted', async () => {
    const world = new World();
    // The latest block is past the first batch's deadline, but no final block is yet.
    world.now = endOf(3n) + MINT_WINDOW + 400n;
    world.final = endOf(3n) + MINT_WINDOW;
    await world.looks(3);
    expect(world.simulated).toEqual([]);
    expect(world.calls).toEqual([]);
    world.final += 1n;
    // It is at the second place of request 13, so its turn there comes a turn later.
    await world.looks(1 + TURN);
    // Request 11 does not draw the operator, and request 12 has minted. Request 14's deadline is later.
    expect(world.calls).toEqual([
      { id: 10n, epoch: 3n },
      { id: 13n, epoch: 3n },
    ]);
    expect(world.of('lapsed-released').map((e) => e.request)).toEqual([10n, 13n]);
    expect(world.of('step-failed')).toEqual([]);
    expect(JSON.parse(readFileSync(join(world.folder, 'operator.json'), 'utf8')).settledTo).toBe('14');
    // The first batch is done with: a client started again reads none of its requests.
    world.stateReads.length = 0;
    world.client = world.start();
    await world.looks(2);
    expect(world.stateReads).toEqual([]);
    expect(world.calls).toHaveLength(2);
  });

  it('names a later epoch once the ceremony has let go of the epoch that signed', async () => {
    const world = new World(7n);
    // Epochs 3 and 4 are gone from the ceremony's records, and epoch 5 opened more than the mint window ago.
    world.now = openedAt(5n) + MINT_WINDOW + 800n;
    world.final = openedAt(5n) + MINT_WINDOW + 700n;
    await world.looks(1 + TURN);
    expect(world.calls).toEqual([
      { id: 10n, epoch: 5n },
      { id: 13n, epoch: 5n },
      { id: 14n, epoch: 5n },
    ]);
  });

  it('reads a batch again while a release of it waits, and sends that release once the portal takes it', async () => {
    const world = new World();
    world.now = endOf(4n) + MINT_WINDOW + 400n;
    world.final = endOf(4n) + MINT_WINDOW + 100n;
    world.refusing.add(10n);
    await world.looks(1 + TURN);
    expect(world.calls).toEqual([
      { id: 13n, epoch: 3n },
      { id: 14n, epoch: 4n },
    ]);
    expect(world.of('release-waits').map((e) => e.request)).toEqual([10n]);
    expect(JSON.parse(readFileSync(join(world.folder, 'operator.json'), 'utf8')).settledTo).toBeUndefined();
    world.refusing.delete(10n);
    await world.looks(2);
    expect(world.calls.map((c) => c.id)).toEqual([13n, 14n, 10n]);
    expect(JSON.parse(readFileSync(join(world.folder, 'operator.json'), 'utf8')).settledTo).toBe('15');
  });

  it("waits its turn among a request's operators, and simulates its release against the pending block", async () => {
    const world = new World();
    world.now = endOf(3n) + MINT_WINDOW + 400n;
    world.final = endOf(3n) + MINT_WINDOW + 1n;
    // It is at the first place of request 10, and at the second of request 13.
    await world.looks(1);
    expect(world.simulated).toEqual([10n]);
    await world.looks(TURN - 1);
    expect(world.simulated).toEqual([10n]);
    await world.looks(1);
    expect(world.simulated).toEqual([10n, 13n]);
    expect(world.simulatedAt).toEqual(['pending', 'pending']);
    expect(world.calls.map((c) => c.id)).toEqual([10n, 13n]);
  });

  it('sends nothing for a request that the operator before it in turn released', async () => {
    const world = new World();
    world.now = endOf(3n) + MINT_WINDOW + 400n;
    world.final = endOf(3n) + MINT_WINDOW + 1n;
    await world.looks(1);
    // The operator at the first place of request 13 releases it meanwhile.
    world.states.set(13n, LAPSED);
    await world.looks(TURN);
    expect(world.simulated).toEqual([10n]);
    expect(world.sent).toEqual([10n]);
    expect(JSON.parse(readFileSync(join(world.folder, 'operator.json'), 'utf8')).settledTo).toBe('14');
  });

  it('reads a request again once its release reverted in a race, and sends it no second time', async () => {
    const world = new World();
    world.now = endOf(3n) + MINT_WINDOW + 400n;
    world.final = endOf(3n) + MINT_WINDOW + 1n;
    // Another operator's release of request 10 lands between this one's simulation and its call.
    world.racing.add(10n);
    await world.looks(1);
    expect(world.sent).toEqual([10n]);
    expect(world.calls).toEqual([]);
    expect(world.of('step-failed').map((e) => e.step)).toEqual(['lapsed']);
    await world.looks(TURN);
    expect(world.sent).toEqual([10n, 13n]);
    expect(world.calls.map((c) => c.id)).toEqual([13n]);
    expect(JSON.parse(readFileSync(join(world.folder, 'operator.json'), 'utf8')).settledTo).toBe('14');
  });

  it('releases the requests of a batch that a failed epoch handed on, naming the epoch that signed for them once its deadline is final', async () => {
    // Epoch 3 opened the batch of requests 10 to 13 and failed, epoch 4 took the batch on and completed,
    // and epoch 5 opened request 14.
    const world = new World(6n, [BATCHES[0]!, { ...BATCHES[1]!, epoch: 5n }]);
    const done = (epoch: bigint): EpochRecord['completed'] => ({ round: 0, members: 0n, end: endOf(epoch), outputKeyX: ZERO, root: ZERO, blobHash: ZERO });
    world.records.length = 0;
    world.records.push(
      { epoch: 3n, batchStart: 10, batchCount: 4, keptFirst: 0, keptCount: 0, openFirst: 0 },
      { epoch: 4n, batchStart: 10, batchCount: 4, keptFirst: 0, keptCount: 0, openFirst: 0, completed: done(4n) },
      { epoch: 5n, batchStart: 14, batchCount: 1, keptFirst: 0, keptCount: 0, openFirst: 0, completed: done(5n) },
      { epoch: 6n, batchStart: 15, batchCount: 0, keptFirst: 0, keptCount: 0, openFirst: 0 },
    );
    world.now = endOf(4n) + MINT_WINDOW + 400n;
    // Past the end of the epoch that failed and the mint window, which is not the deadline.
    world.final = endOf(3n) + MINT_WINDOW + 1n;
    await world.looks(1 + TURN);
    expect(world.simulated).toEqual([]);
    world.final = endOf(4n) + MINT_WINDOW + 1n;
    await world.looks(1 + TURN);
    expect(world.calls).toEqual([
      { id: 10n, epoch: 4n },
      { id: 13n, epoch: 4n },
    ]);
    expect(world.of('release-waits')).toEqual([]);
  });
});
