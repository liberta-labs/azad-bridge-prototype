// How the stage 2 operator client notes the minted deposits it serves: each on its own, with the
// committee's keys from its check-ins, and one that cannot be loaded tried again at each look. The
// portal's log of mints and each request's signed set are stand-ins: what is tested is which deposits
// the client loads, and when.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Address } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex } from '../../src/bytes.ts';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { Stage2OperatorClient, type Stage2OperatorOptions } from '../../src/stage2OperatorClient.ts';
import { FakeNode } from './fakeNode.ts';
import { operatorSecret, secretKey } from './fixtures.ts';

const fake = vi.hoisted(() => ({ world: undefined as unknown as World }));

// The portal's logs come decoded already, and no ABI is needed.
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  decodeEventLog: ({ data }: { data: unknown }) => data,
}));
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
}));
// Each request's signed set, as the world has it.
vi.mock('../../src/signedSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/signedSet.ts')>()),
  signingEpochOf: async () => 1n,
  readSignedStage2: async (_ceremony: unknown, _network: unknown, queued: { id: bigint }, _epoch: bigint, options: unknown) => fake.world.read(queued.id, options),
}));
vi.mock('../../src/ceremonyClient.ts', async (original) => ({
  ...(await original<typeof import('../../src/ceremonyClient.ts')>()),
  batchedRequest: (_queued: unknown, id: bigint) => ({ id }),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => ({
    addresses: { challengeSet: `0x${'05'.repeat(20)}` },
    roster: { operatorsPerRequest: 3, operator: async () => ({ script: new Uint8Array(), key: new Uint8Array(), account: `0x${'0a'.repeat(20)}` }) },
    params: {},
  }),
  readBatch: async () => ({ first: 1n }),
  placesOf: async () => [0, 1, 2].map((operator) => ({ operator, commit: 0, copy: 0, number: 1n, position: operator })),
}));

type Call = { functionName: string; args: readonly unknown[] };
type Event = { event: string } & Record<string, unknown>;

const ADDRESS = (n: number): Address => `0x${n.toString(16).padStart(40, '0')}`;
const CONTRACTS = { portal: ADDRESS(1), desk: ADDRESS(2), token: ADDRESS(3), headers: ADDRESS(4), challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6) };
/** Three minted deposits, of requests 1 to 3. The operator, at position 0 of the register, is drawn for the first two. */
const DEPOSITS = [1n, 2n, 3n].map((id) => ({ id, txid: bytesToHex(secretKey(`deposit ${id}`)), operators: id === 3n ? [4, 5, 6] : [0, 1, 2] }));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

class World {
  /** Requests whose signed set cannot be read for now. */
  readonly failing = new Set<bigint>();
  /** Each read of a request's signed set: the request and the options it was read with. */
  readonly loads: { id: bigint; options: unknown }[] = [];
  readonly events: Event[] = [];
  readonly folder = mkdtempSync(join(tmpdir(), 'operator-deposits-'));
  readonly client: Stage2OperatorClient;

  constructor() {
    fake.world = this;
    folders.push(this.folder);
    writeFileSync(join(this.folder, 'operator.json'), JSON.stringify({ setUp: true, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] }));
    writeFileSync(join(this.folder, 'plan.json'), JSON.stringify({ stand: false }));
    const log: ClientLog = (event, details) => void this.events.push({ ...details, event });
    const minted = ({ id, txid }: { id: bigint; txid: string }): unknown => ({ data: { eventName: 'Minted', args: { depositTxid: inputOrder(txid), id } }, topics: [] });
    const publicClient = {
      readContract: async ({ functionName }: Call): Promise<unknown> => {
        if (functionName === 'operatorSlot') return 1n;
        // A minted deposit that nothing has spent yet.
        if (functionName === 'depositOf') return { status: 1, failed: 0, spentHeight: 0n, payer: 255, freed: 0 };
        throw new Error(`Unexpected read ${functionName}`);
      },
    };
    this.client = new Stage2OperatorClient({
      evm: { publicClient, logs: async (address: string) => (address === CONTRACTS.portal ? DEPOSITS.map(minted) : []) },
      ceremony: { requests: async () => [], epochRecord: async () => ({ batchStart: 1 }) },
      contracts: CONTRACTS,
      bitcoin: new FakeNode([]).rpc,
      network: REGTEST,
      account: { address: ADDRESS(0xa0) },
      secret: operatorSecret(0),
      bondShares: 8n,
      folder: this.folder,
      copies: 0,
      commits: 0,
      planPath: join(this.folder, 'plan.json'),
      feeRate: 2,
      log,
    } as unknown as Stage2OperatorOptions);
  }

  /** A request's signed set, as far as the client reads it to note the deposit. */
  read(id: bigint, options: unknown): unknown {
    this.loads.push({ id, options });
    if (this.failing.has(id)) throw new Error(`The ranking of request ${id}'s epoch cannot be rebuilt`);
    const deposit = DEPOSITS.find((d) => d.id === id)!;
    return { requestId: id, operators: deposit.operators, set: { depositTxid: deposit.txid, operators: [] } };
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }
}

describe('the minted deposits an operator serves', () => {
  it('are noted each on its own: one that cannot be loaded is reported, tried again at each look, and keeps no other from being noted', async () => {
    const world = new World();
    world.failing.add(1n);
    await world.client.look();
    expect(world.of('deposit-served').map((e) => e.deposit)).toEqual([DEPOSITS[1]!.txid]);
    expect(world.of('deposit-load-failed').map((e) => e.deposit)).toEqual([DEPOSITS[0]!.txid]);
    await world.client.look();
    // Reported again, and read again; the deposit it serves and the one it does not are not.
    expect(world.of('deposit-load-failed')).toHaveLength(2);
    expect(world.loads.map((l) => l.id)).toEqual([1n, 2n, 3n, 1n]);
    world.failing.delete(1n);
    await world.client.look();
    await world.client.look();
    expect(world.of('deposit-served').map((e) => e.deposit)).toEqual([DEPOSITS[1]!.txid, DEPOSITS[0]!.txid]);
    expect(world.loads.map((l) => l.id)).toEqual([1n, 2n, 3n, 1n, 1n]);
    // The committee's keys come from the check-ins, whatever a rebuilt ranking would say.
    for (const { options } of world.loads) expect(options).toEqual({ committee: 'check-ins' });
    expect(world.of('step-failed')).toEqual([]);
  });
});
