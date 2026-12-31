// What the stage 2 operator client does with its claim of a deposit on Bitcoin, block by block: when it
// takes its claim for challenged, timed out or cancelled, when it sends its proof and its payouts, and
// what it does when a reorganization takes its claim or its proof out of their blocks. Against the
// stand-in node (fakeNode.ts). The request's transactions are stand-ins as well, which spend and make
// the coins the real ones do: what is tested is when the client sends them, not how they are built.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex } from '../../src/bytes.ts';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { ProofNeeded } from '../../src/judge.ts';
import { RpcError, type BitcoinRpc } from '../../src/rpc.ts';
import { inputOrder, RECENT_BLOCKS } from '../../src/stage2Bitcoin.ts';
import { Stage2OperatorClient, type Stage2OperatorOptions } from '../../src/stage2OperatorClient.ts';
import { FakeNode, makeTx } from './fakeNode.ts';
import { operatorScript, operatorSecret, secretKey } from './fixtures.ts';

const fake = vi.hoisted(() => ({ world: undefined as unknown as World }));

// The portal's log comes decoded already, and no ABI is needed.
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  decodeEventLog: ({ data }: { data: unknown }) => data,
}));
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
}));
// The deposit has minted, and the operator serves it at the first place: its signed set, as the world has it.
vi.mock('../../src/signedSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/signedSet.ts')>()),
  signingEpochOf: async () => 1n,
  readSignedStage2: async () => fake.world.signed,
}));
vi.mock('../../src/ceremonyClient.ts', async (original) => ({
  ...(await original<typeof import('../../src/ceremonyClient.ts')>()),
  batchedRequest: (_queued: unknown, id: bigint) => ({ id }),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => fake.world.view,
  readBatch: async () => ({ first: 1n }),
  placesOf: async () => [0, 1, 2].map((operator) => ({ operator, commit: 0, copy: 0, number: 1n, position: 0 })),
  readEntries: async () => [new Uint8Array(224)],
}));
// The request's transactions, signed: stand-ins that spend and make the coins the real ones do.
vi.mock('../../src/challengeSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/challengeSet.ts')>()),
  buildChallengeSet: () => ({}),
  circuitHashesOfEntry: () => ({}),
  signedClaim: (_set: unknown, _params: unknown, place: number) => fake.world.built('claim', place),
  signedProof: (_set: unknown, place: number) => fake.world.built('proof', place),
  signedQuickPayout: (_set: unknown, place: number) => fake.world.built('quickPayout', place),
  signedSlowPayout: (_set: unknown, place: number) => fake.world.built('slowPayout', place),
}));
// The circuit the operator's place holds, whose seed and secrets it has, and what its proof reveals.
vi.mock('../../src/circuitCopies.ts', async (original) => ({
  ...(await original<typeof import('../../src/circuitCopies.ts')>()),
  placeOf: () => ({ position: 0 }),
  locksOf: () => ({}),
}));
vi.mock('../../src/circuitProgram.ts', async (original) => ({
  ...(await original<typeof import('../../src/circuitProgram.ts')>()),
  revealProof: async () => ({ bits: [], labels: [] }),
  readSecrets: () => ({ secret: new Uint8Array(32), tablesKey: new Uint8Array(32) }),
}));
vi.mock('../../src/operatorStock.ts', async (original) => ({
  ...(await original<typeof import('../../src/operatorStock.ts')>()),
  OperatorStock: class {
    async look(): Promise<void> {}
    copyAt(): unknown {
      return fake.world.copy;
    }
    loseSeed(): void {}
  },
}));

type Kind = 'claim' | 'proof' | 'quickPayout' | 'slowPayout';
type Built = { txid: string; raw: Uint8Array; vsize: number };
type Event = { event: string } & Record<string, unknown>;

const UNIT = 5_000_000n;
/** What the claim connector and each proof coin hold. A ticket holds one of each. */
const COIN = 1_000n;
const TICKET = 4n * COIN;
const DEPOSIT = 'dd'.repeat(32);
/** The waiting periods of the testnet runs. */
const FIRST_WAIT = 6;
const SECOND_WAIT = 6;
/** An output nothing is paid to, which a child spends to pay its parent's fee. */
const ANCHOR = { script: '51024e73', sats: 0n };
const ADDRESS = (n: number): Hex => `0x${n.toString(16).padStart(40, '0')}`;
const CONTRACTS = { portal: ADDRESS(1), desk: ADDRESS(2), token: ADDRESS(3), headers: ADDRESS(4), challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6) };

/** More looks at one block than a client that has settled needs, and more blocks than any test mines through a look at each. */
const MAX_LOOKS = 30;
const MAX_HEIGHT = 1_000;

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * Operator 0, set up, whose plan has it claim a minted deposit it serves at the first of three places,
 * with no withdrawal behind the claim, and answer a challenge with its own proof. The deposit and its
 * tickets are on Bitcoin, and the operator's wallet holds a few coins for fees. The node has a
 * transaction index unless the world says otherwise.
 */
class World {
  readonly node: FakeNode;
  /** The request's transactions of each kind, by place. */
  readonly txs: Record<Kind, Built[]>;
  readonly signed: unknown;
  readonly view: unknown;
  readonly folder = mkdtempSync(join(tmpdir(), 'operator-claims-'));
  /** The kept copy at the operator's place: its seed and its secrets are at hand. */
  readonly copy: { seed: string; secretsFile: string };
  readonly events: Event[] = [];
  /** Whether the proof waits for a prover that has not made it yet. */
  proofNeeded = false;
  /** How many packages and transactions the client has handed the node. */
  sends = 0;
  readonly #indexed: boolean;
  #otherCoins = 0;
  client: Stage2OperatorClient;

  constructor(figures: { indexed?: boolean; secondWaitBlocks?: number } = {}) {
    fake.world = this;
    folders.push(this.folder);
    this.#indexed = figures.indexed ?? true;
    const wallet = bytesToHex(operatorScript(0));
    this.node = new FakeNode([
      ...[1, 2, 3, 4].map((i) => ({ txid: bytesToHex(secretKey(`operator coin ${i}`)), vout: 0, script: wallet, sats: 50_000n })),
      { txid: DEPOSIT, vout: 0, script: '51', sats: UNIT },
      ...[0, 1, 2].map((place) => ({ txid: DEPOSIT, vout: 2 + place, script: '52', sats: TICKET })),
    ]);
    // A claim spends its ticket into its connector, three proof coins and an anchor; the proof spends
    // the proof coins into its connector; a payout spends the deposit and a connector.
    const claims = [0, 1, 2].map((place) => makeTx([`${DEPOSIT}:${2 + place}`], [{ script: '53', sats: COIN }, ...[1, 2, 3].map(() => ({ script: '54', sats: COIN })), ANCHOR], 3));
    const proofs = claims.map((claim) => makeTx([1, 2, 3].map((vout) => `${claim.txid}:${vout}`), [{ script: '55', sats: 3n * COIN }, ANCHOR]));
    const quickPayouts = claims.map((claim) => makeTx([`${DEPOSIT}:0`, `${claim.txid}:0`], [{ script: wallet, sats: UNIT + COIN }, ANCHOR], 3));
    const slowPayouts = proofs.map((proof) => makeTx([`${DEPOSIT}:0`, `${proof.txid}:0`], [{ script: wallet, sats: UNIT + 3n * COIN }, ANCHOR], 3));
    this.txs = { claim: claims, proof: proofs, quickPayout: quickPayouts, slowPayout: slowPayouts };
    this.signed = {
      requestId: 1n,
      operators: [0, 1, 2],
      signingCommittee: {},
      request: {},
      set: {
        depositTxid: DEPOSIT,
        operators: [0, 1, 2].map((place) => ({
          claim: { txid: claims[place]!.txid },
          proof: { txid: proofs[place]!.txid },
          quickPayout: { txid: quickPayouts[place]!.txid },
          slowPayout: { txid: slowPayouts[place]!.txid },
        })),
      },
      signatures: Array.from({ length: 9 }, () => new Uint8Array(64)),
    };
    this.view = {
      addresses: { challengeSet: CONTRACTS.challengeSet },
      roster: { operatorsPerRequest: 3, operator: async () => ({ script: new Uint8Array(), key: new Uint8Array(), account: ADDRESS(0xb0) }) },
      params: { depositUnitSats: UNIT, coinSats: COIN, firstWaitBlocks: FIRST_WAIT, secondWaitBlocks: figures.secondWaitBlocks ?? SECOND_WAIT, proofDeadlineBlocks: 12 },
    };
    this.copy = { seed: 'aa', secretsFile: join(this.folder, 'secrets.json') };
    writeFileSync(this.copy.secretsFile, '{}');
    writeFileSync(join(this.folder, 'operator.json'), JSON.stringify({ setUp: true, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] }));
    writeFileSync(join(this.folder, 'plan.json'), JSON.stringify({ stand: false, falseClaims: [{ deposit: DEPOSIT, answer: 'own-proof' }] }));
    this.client = this.start();
  }

  /** The client anew, from its state file, as after a restart. */
  start(): Stage2OperatorClient {
    const log: ClientLog = (event, details) => void this.events.push({ ...details, event });
    const minted = { data: { eventName: 'Minted', args: { depositTxid: inputOrder(DEPOSIT), id: 1n } }, topics: [] };
    const writeProof = async (_program: unknown, _place: unknown, file: string): Promise<void> => {
      if (this.proofNeeded) throw new ProofNeeded(['prove', 'claim'], file);
    };
    return new Stage2OperatorClient({
      evm: { chain: { id: 31337 }, publicClient: this.publicClient, logs: async (address: string) => (address === CONTRACTS.portal ? [minted] : []) },
      ceremony: { requests: async () => [], epochRecord: async () => ({ batchStart: 1 }) },
      contracts: CONTRACTS,
      bitcoin: this.rpc,
      network: REGTEST,
      account: { address: ADDRESS(0xa0) },
      secret: operatorSecret(0),
      bondShares: 8n,
      tools: { program: {}, statement: { writeProof } },
      folder: this.folder,
      copies: 0,
      commits: 0,
      planPath: join(this.folder, 'plan.json'),
      feeRate: 2,
      log,
    } as unknown as Stage2OperatorOptions);
  }

  readonly publicClient = {
    readContract: async ({ functionName }: { functionName: string }): Promise<unknown> => {
      if (functionName === 'operatorSlot') return 1n;
      // The deposit has minted, and the portal has been shown no spend of it.
      if (functionName === 'depositOf') return { status: 1, failed: 0, spentHeight: 0n, payer: 255, freed: 0 };
      throw new Error(`Unexpected read ${functionName}`);
    },
  };

  /**
   * The node as the client calls it, with each coin's confirmations, as Bitcoin Core gives them. A
   * node without a transaction index finds a transaction by its ID alone only in its mempool.
   */
  readonly rpc = {
    call: async (method: string, params: unknown[] = []): Promise<unknown> => {
      if (method === 'submitpackage' || method === 'sendrawtransaction') this.sends++;
      if (!this.#indexed) {
        if (method === 'getindexinfo') return {};
        if (method === 'getrawtransaction' && params[2] === undefined && !this.node.mempool.has(String(params[0]))) {
          throw new RpcError('No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries', -5);
        }
      }
      const answer = await this.node.rpc.call(method, params);
      if (method !== 'gettxout' || answer === null) return answer;
      const height = this.node.heightOf(String(params[0]));
      return { confirmations: height === undefined ? 0 : this.node.height - height + 1 };
    },
  } as unknown as BitcoinRpc;

  /** The operator's own transactions, as Bitcoin Core shows their IDs. */
  get claim(): string {
    return this.txs.claim[0]!.txid;
  }

  get proof(): string {
    return this.txs.proof[0]!.txid;
  }

  get quickPayout(): string {
    return this.txs.quickPayout[0]!.txid;
  }

  get slowPayout(): string {
    return this.txs.slowPayout[0]!.txid;
  }

  /** A transaction of the request, as the client signs it. */
  built(kind: Kind, place: number): Built {
    return this.txs[kind][place]!;
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }

  /** Looks until the client has nothing more to do at this block. */
  async settle(): Promise<void> {
    for (let before = -1, looks = 0; before !== this.events.length + this.node.seen.size; looks++) {
      if (looks === MAX_LOOKS) throw new Error(`The client was still busy after ${MAX_LOOKS} looks at one block`);
      before = this.events.length + this.node.seen.size;
      await this.client.look();
    }
  }

  /** A block with these transactions, and then what the client does. */
  async block(txids: string[] = []): Promise<void> {
    // The stand-ins answer at once, so a test that waits for something that never comes would never
    // give the test runner's timer a turn.
    if (this.node.height >= MAX_HEIGHT) throw new Error(`Still waiting at block ${MAX_HEIGHT}`);
    this.node.mine(txids);
    await this.settle();
  }

  async blocks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await this.block();
  }

  /** A block with everything the mempool holds, and then what the client does. */
  async mineAll(): Promise<void> {
    await this.block(this.waiting());
  }

  /** Every transaction in the mempool, each after those it spends. */
  waiting(): string[] {
    const left = [...this.node.mempool.values()];
    const order: string[] = [];
    while (left.length > 0) {
      const next = left.findIndex((tx) => tx.inputs.every((coin) => !left.some((other) => other.txid === coin.split(':')[0])));
      order.push(left.splice(next, 1)[0]!.txid);
    }
    return order;
  }

  /** Takes a transaction out of the mempool, with every transaction there that spends it, as a node does with one that is no longer valid. */
  drop(txid: string): void {
    const gone = new Set([txid]);
    for (let grew = true; grew; ) {
      grew = false;
      for (const tx of this.node.mempool.values()) {
        if (gone.has(tx.txid) || !tx.inputs.some((coin) => gone.has(coin.split(':')[0]!))) continue;
        gone.add(tx.txid);
        grew = true;
      }
    }
    for (const t of gone) this.node.mempool.delete(t);
  }

  /** A reorganization that takes off the chain the block holding `txid` and every block after it, and puts as many empty blocks in their place. */
  reorgFrom(txid: string): void {
    const depth = this.node.height - this.node.heightOf(txid)! + 1;
    this.node.reorg(depth, Array.from({ length: depth }, () => []));
  }

  /** A transaction of another party's that spends `coin` with a coin of its own and keeps `sats`, sent to the node. */
  spend(coin: string, sats = 1_000n): string {
    const own = bytesToHex(secretKey(`other coin ${this.#otherCoins++}`));
    this.node.coins.set(`${own}:0`, { script: '58', sats: 50_000n });
    const tx = makeTx([coin, `${own}:0`], [{ script: '58', sats }], 3);
    this.node.accept(tx.raw);
    return tx.txid;
  }

  /** A challenge of the operator's claim: something that spends its connector. */
  challenge(): string {
    return this.spend(`${this.claim}:0`);
  }

  /** A timeout of the operator's claim: something that spends a proof coin. */
  timeout(): string {
    return this.spend(`${this.claim}:1`);
  }

  /** A cancel of the operator's proof: something that spends its connector. */
  cancel(): string {
    return this.spend(`${this.proof}:0`);
  }
}

describe("an operator's claim on Bitcoin", { timeout: 60_000 }, () => {
  it('answers a challenge once its claim is mined again after a reorganization took it out of its block, and never takes that for a timeout', async () => {
    for (const answered of [false, true]) {
      const where = answered ? 'with its proof sent' : 'with its proof not made yet';
      const world = new World();
      world.proofNeeded = !answered;
      await world.settle();
      await world.mineAll();
      const challenge = world.challenge();
      await world.block([challenge]);
      expect(world.of('claim-challenged'), where).toHaveLength(1);
      expect(world.of(answered ? 'proof-sent' : 'proof-needed'), where).toHaveLength(1);
      // A reorganization takes the blocks of the claim and of the challenge off the chain. Both wait in
      // the mempool again, and the proof, which spends the claim's outputs, is gone.
      world.reorgFrom(world.claim);
      expect(world.node.mempool.has(world.claim), where).toBe(true);
      expect(world.node.mempool.has(challenge), where).toBe(true);
      expect(world.node.mempool.has(world.proof), where).toBe(false);
      await world.settle();
      expect(world.of('claim-left-its-block'), where).toHaveLength(1);
      await world.blocks(2);
      expect(world.of('claim-timed-out'), where).toEqual([]);
      // Mined again while the challenge still waits: the proof goes out at once.
      world.proofNeeded = false;
      await world.block([world.claim]);
      expect(world.of('proof-sent'), where).toHaveLength(answered ? 2 : 1);
      expect(world.node.mempool.has(world.proof), where).toBe(true);
      await world.mineAll();
      expect(world.of('claim-challenged'), where).toHaveLength(2);
      while (world.of('slow-payout-sent').length === 0) await world.block();
      await world.mineAll();
      expect(world.of('payout-confirmed'), where).toHaveLength(1);
      expect(world.of('claim-timed-out'), where).toEqual([]);
      expect(world.of('step-failed'), where).toEqual([]);
    }
  });

  it('sends its quick payout again once its claim is mined again after a reorganization took it out of its block, and never takes that for a challenge', async () => {
    const world = new World();
    await world.settle();
    await world.mineAll();
    await world.blocks(FIRST_WAIT - 1);
    expect(world.of('quick-payout-sent')).toHaveLength(1);
    // The claim's block leaves the chain, and the node drops the payout: its connector input's wait
    // counts from a block the claim is no longer in.
    world.reorgFrom(world.claim);
    world.drop(world.quickPayout);
    expect(world.node.mempool.has(world.claim)).toBe(true);
    await world.settle();
    expect(world.of('claim-left-its-block')).toHaveLength(1);
    await world.blocks(2);
    expect(world.of('claim-challenged')).toEqual([]);
    // The wait counts from the claim's new block.
    await world.block([world.claim]);
    await world.blocks(FIRST_WAIT - 2);
    expect(world.of('payout-resent')).toEqual([]);
    await world.block();
    expect(world.of('payout-resent')).toHaveLength(1);
    await world.mineAll();
    expect(world.of('payout-confirmed')).toHaveLength(1);
    expect(world.of('claim-challenged')).toEqual([]);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('sends its slow payout again once its proof is mined again after a reorganization took it out of its block, and never takes that for a cancel', async () => {
    const world = new World();
    await world.settle();
    await world.mineAll();
    await world.block([world.challenge()]);
    await world.mineAll();
    await world.blocks(SECOND_WAIT - 1);
    expect(world.of('slow-payout-sent')).toHaveLength(1);
    // The proof's block leaves the chain, and the node drops the payout: its connector input's wait
    // counts from a block the proof is no longer in.
    world.reorgFrom(world.proof);
    world.drop(world.slowPayout);
    expect(world.node.mempool.has(world.proof)).toBe(true);
    await world.settle();
    expect(world.of('proof-left-its-block')).toHaveLength(1);
    expect(world.of('claim-cancelled')).toEqual([]);
    // The wait counts from the proof's new block, and the proof is not sent again.
    await world.mineAll();
    await world.blocks(SECOND_WAIT - 2);
    expect(world.of('payout-resent')).toEqual([]);
    await world.block();
    expect(world.of('payout-resent')).toHaveLength(1);
    await world.mineAll();
    expect(world.of('payout-confirmed')).toHaveLength(1);
    expect(world.of('proof-sent')).toHaveLength(1);
    expect(world.of('claim-cancelled')).toEqual([]);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('sends its proof while a challenge only waits in the mempool, naming the prover\'s job where the proof is not at hand, and still takes its quick payout once that challenge leaves unmined', async () => {
    const world = new World();
    world.proofNeeded = true;
    await world.settle();
    await world.mineAll();
    const challenge = world.challenge();
    await world.settle();
    expect(world.of('proof-needed')).toHaveLength(1);
    expect(world.of('claim-challenged')).toEqual([]);
    world.proofNeeded = false;
    await world.block();
    expect(world.of('proof-sent')).toHaveLength(1);
    expect(world.node.mempool.has(world.proof)).toBe(true);
    // The challenge leaves the mempool unmined, and a block takes the proof.
    world.drop(challenge);
    await world.mineAll();
    while (world.of('quick-payout-sent').length === 0) await world.block();
    await world.mineAll();
    expect(world.of('payout-confirmed')).toHaveLength(1);
    expect(world.of('claim-challenged')).toEqual([]);
    expect(world.of('proof-sent')).toHaveLength(1);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('takes its claim for timed out only once a block holds the timeout', async () => {
    const world = new World();
    world.proofNeeded = true;
    await world.settle();
    await world.mineAll();
    await world.block([world.challenge()]);
    expect(world.of('claim-challenged')).toHaveLength(1);
    const timeout = world.timeout();
    await world.blocks(2);
    expect(world.of('claim-timed-out')).toEqual([]);
    await world.block([timeout]);
    expect(world.of('claim-timed-out')).toHaveLength(1);
  });

  it('takes its claim for cancelled only once a block holds the cancel', async () => {
    const world = new World();
    await world.settle();
    await world.mineAll();
    await world.block([world.challenge()]);
    await world.mineAll();
    expect(world.of('proof-sent')).toHaveLength(1);
    const cancel = world.cancel();
    await world.blocks(2);
    expect(world.of('claim-cancelled')).toEqual([]);
    await world.block([cancel]);
    expect(world.of('claim-cancelled')).toHaveLength(1);
  });

  it('sends a payout again that the node dropped, and sends none once another transaction has spent the deposit in a block', async () => {
    for (const when of ['before its first payout', 'while it sends its payout again'] as const) {
      const world = new World();
      await world.settle();
      await world.mineAll();
      if (when === 'while it sends its payout again') {
        await world.blocks(FIRST_WAIT - 1);
        expect(world.of('quick-payout-sent'), when).toHaveLength(1);
        world.drop(world.quickPayout);
        await world.settle();
        expect(world.of('payout-resent'), when).toHaveLength(1);
        expect(world.node.mempool.has(world.quickPayout), when).toBe(true);
        world.drop(world.quickPayout);
      }
      // Another operator's payout takes the deposit, in a block.
      await world.block([world.spend(`${DEPOSIT}:0`, UNIT)]);
      await world.blocks(FIRST_WAIT);
      expect(world.of('deposit-taken'), when).toHaveLength(1);
      const sends = world.sends;
      await world.blocks(3);
      expect(world.sends, when).toBe(sends);
      expect(world.of('step-failed'), when).toEqual([]);
    }
  });

  it("finds an old proof by its connector's coin on a node without a transaction index while a cancel only waits in the mempool", async () => {
    const world = new World({ indexed: false, secondWaitBlocks: 2_000 });
    await world.settle();
    await world.mineAll();
    await world.block([world.challenge()]);
    await world.mineAll();
    expect(world.of('proof-sent')).toHaveLength(1);
    // More blocks go by than such a node looks back through for a transaction, while the operator is away.
    for (let i = 0; i <= RECENT_BLOCKS; i++) world.node.mine([]);
    world.cancel();
    await world.settle();
    expect(world.of('claim-timed-out')).toEqual([]);
    expect(world.of('claim-cancelled')).toEqual([]);
    expect(world.of('proof-sent')).toHaveLength(1);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('follows its own payout as its own when a block took it after the operator stopped between sending it and saving that it did', async () => {
    for (const kind of ['quick', 'slow'] as const) {
      const world = new World();
      await world.settle();
      await world.mineAll();
      if (kind === 'slow') {
        await world.block([world.challenge()]);
        await world.mineAll();
      }
      // The blocks up to the one before the payout is due, each looked at, and then the block it is due in.
      await world.blocks((kind === 'quick' ? FIRST_WAIT : SECOND_WAIT) - 2);
      world.node.mine([]);
      world.node.breaks = 'after';
      await world.client.look();
      expect(world.node.breaks, kind).toBeUndefined();
      const payout = kind === 'quick' ? world.quickPayout : world.slowPayout;
      expect(world.node.mempool.has(payout), kind).toBe(true);
      // A block takes the payout before the operator looks again.
      world.node.mine(world.waiting());
      await world.settle();
      expect(world.of('payout-found').map((e) => e.payout), kind).toEqual([payout]);
      expect(world.of('payout-confirmed'), kind).toHaveLength(1);
      expect(world.of('claim-challenged'), kind).toHaveLength(kind === 'quick' ? 0 : 1);
      expect(world.of('claim-cancelled'), kind).toEqual([]);
    }
  });
});
