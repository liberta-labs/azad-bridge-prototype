// What the stage 2 operator client does with its Bitcoin payment of a withdrawal, block by block,
// against the stand-in node (fakeNode.ts) and one for the desk with WithdrawalDesk's rules, and what
// it asks of Bitcoin before it reserves the deposit the withdrawal names.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zeroAddress, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { tagScript } from '../../src/operatorWallet.ts';
import { RpcError, type BitcoinRpc } from '../../src/rpc.ts';
import { inputOrder, RECENT_BLOCKS } from '../../src/stage2Bitcoin.ts';
import { Stage2OperatorClient, type OperatorPlan, type ServePlan, type Stage2OperatorOptions } from '../../src/stage2OperatorClient.ts';
import { FakeHeaders, FakeNode, makeTx, txidOf, type Output } from './fakeNode.ts';
import { operatorScript, operatorSecret, secretKey } from './fixtures.ts';

const fake = vi.hoisted(() => ({ world: undefined as unknown as World }));

// The portal's log comes decoded already.
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  decodeEventLog: ({ data }: { data: unknown }) => data,
}));
// The client's contract calls go to the stand-in for the desk, and its ABIs are not needed.
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
  sendCall: async (evm: unknown, _from: unknown, call: Call) => (evm as { send(call: Call): Hex }).send(call),
}));
// Both of the world's deposits have minted, and the operator serves them: the signed set of each, as the world has it.
vi.mock('../../src/signedSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/signedSet.ts')>()),
  signingEpochOf: async () => 1n,
  readSignedStage2: async (_ceremony: unknown, _network: unknown, queued: { id: bigint }) => (queued.id === 1n ? fake.world.signed : fake.world.otherSigned),
}));
vi.mock('../../src/ceremonyClient.ts', async (original) => ({
  ...(await original<typeof import('../../src/ceremonyClient.ts')>()),
  batchedRequest: (_queued: unknown, id: bigint) => ({ id }),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => ({
    addresses: {},
    roster: { operatorsPerRequest: 3, operator: async () => ({ script: new Uint8Array(), key: new Uint8Array() }) },
    params: {},
  }),
  readBatch: async () => ({ first: 1n }),
  placesOf: async () => [0, 1, 2].map((operator) => ({ operator, commit: 0, copy: 0, number: 1n, position: 0 })),
}));

type Call = { address: string; functionName: string; args: readonly unknown[] };

const UNIT = 5_000_000n;
const FEE = 10_000n;
const BOND = 12_500n;
const USER_SCRIPT = `0014${'c0de'.repeat(10)}`;
const WITHDRAWAL = '3';
const DEPOSIT = 'dd'.repeat(32);
/** Another deposit the operator serves, which nobody claims. */
const OTHER = 'ee'.repeat(32);
/** What each of the deposit's tickets holds. */
const TICKET = 4_000n;
/** WithdrawalDesk.Status. */
const OPEN = 1;
const PAID = 2;
/** ChallengePortal.DepositStatus. */
const MINTED = 1;
const STOLEN = 3;
const ADDRESS = (n: number): Hex => `0x${n.toString(16).padStart(40, '0')}`;
const CONTRACTS = { portal: ADDRESS(1), desk: ADDRESS(2), token: ADDRESS(3), headers: ADDRESS(4), challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6), ceremony: ADDRESS(7), gate: ADDRESS(8) };
/** The reason the client gives for holding a deposit off while another operator's claim on it can still pay out. */
const liveClaim = (place: number): string => `the claim of place ${place} on deposit ${DEPOSIT} can still pay out`;

type Settings = { reservationBlocks: bigint; graceBlocks: bigint; confirmations: bigint };
/** The public settings' figures (HelperConfigStage2). */
const PUBLIC: Settings = { reservationBlocks: 12n, graceBlocks: 6n, confirmations: 6n };

/** The desk, with one open withdrawal and WithdrawalDesk's rules for its reservation. */
class FakeDesk {
  now = 1_000_000n;
  readonly headers: FakeHeaders;
  readonly calls: string[] = [];
  readonly withdrawal = {
    owner: ADDRESS(99) as string,
    fee: FEE,
    status: OPEN,
    reserved: false,
    operator: 0,
    deadlineHeight: 0n,
    minTime: 0n,
    endHeight: 0n,
    paymentShown: false,
    deposit: `0x${'00'.repeat(32)}` as Hex,
    script: `0x${USER_SCRIPT}` as Hex,
    refundHash: `0x${'00'.repeat(32)}` as Hex,
    secretHash: `0x${'00'.repeat(32)}` as Hex,
    collected: 0n,
  };
  readonly tag = secretKey('tag');
  /** The deposits the portal has as stolen, in the byte order the contracts take them. */
  readonly stolen = new Set<unknown>();
  /** Reads of the withdrawal to answer from an Ethereum node that has not seen the reservation yet. */
  staleReads = 0;
  readonly #node: FakeNode;
  readonly #s: Settings;

  constructor(node: FakeNode, settings: Settings) {
    this.#node = node;
    this.headers = new FakeHeaders(node);
    this.#s = settings;
  }

  get tip(): bigint {
    return this.headers.tip;
  }

  get live(): boolean {
    const w = this.withdrawal;
    return w.status === OPEN && w.reserved && !this.#abandoned();
  }

  #abandoned(): boolean {
    const w = this.withdrawal;
    return w.reserved && this.tip > w.endHeight && this.now > w.minTime;
  }

  /** The payment a call gives, once it passes the checks that showing and proving it share. */
  #checked(args: readonly unknown[], needed: bigint): void {
    const [, operator, payment, at] = args as [bigint, bigint, Hex, { blockHash: Hex }];
    if (!this.live || operator !== 0n) throw new Error('reverted: NotReservedBy');
    if (this.headers.confirmations(at.blockHash) < needed) throw new Error('reverted: TooFewConfirmations');
    const txid = txidOf(hexToBytes(payment.slice(2)));
    if (!this.headers.block(at.blockHash)!.txids.includes(txid)) throw new Error('reverted: NotInBlock');
    const outputs = this.#node.seen.get(txid)!.outputs;
    if (!outputs.some((o) => o.script === USER_SCRIPT && o.sats >= UNIT - FEE)) throw new Error('reverted: PaymentMissing');
    if (!outputs.some((o) => o.script === bytesToHex(tagScript(this.tag)))) throw new Error('reverted: PaymentMissing');
  }

  /** Shows the desk a payment of the withdrawal in a block, as anyone may. */
  showBy(txid: string): void {
    const block = this.#node.minedIn.get(txid)!;
    this.send({ address: '', functionName: 'showPayment', args: [3n, 0n, `0x${this.#node.seen.get(txid)!.raw}`, { blockHash: `0x${bytesToHex(fromShownHash(block.hash))}` }] });
  }

  readonly send = (call: Call): Hex => {
    const w = this.withdrawal;
    if (call.functionName === 'reserve') {
      if (w.reserved) throw new Error('reverted: Reserved');
      const deadlineHeight = this.tip + this.#s.reservationBlocks;
      Object.assign(w, { reserved: true, deposit: call.args[1], deadlineHeight, endHeight: deadlineHeight + this.#s.graceBlocks, minTime: this.now + 3_600n });
    } else if (call.functionName === 'showPayment') {
      this.#checked(call.args, 1n);
      if (w.paymentShown) throw new Error('reverted: PaymentAlreadyShown');
      Object.assign(w, { paymentShown: true, endHeight: (this.tip > w.endHeight ? this.tip : w.endHeight) + this.#s.confirmations });
    } else if (call.functionName === 'provePayment') {
      this.#checked(call.args, this.#s.confirmations);
      Object.assign(w, { reserved: false, status: PAID });
    } else if (call.functionName === 'matchDeposit') {
      if (!this.stolen.has(w.deposit)) throw new Error('reverted: ClaimFailed');
      w.deposit = call.args[1] as Hex;
    } else if (call.functionName !== 'approve') {
      throw new Error(`Unexpected call ${call.functionName}`);
    }
    this.calls.push(call.functionName);
    return '0x';
  };

  readonly publicClient = {
    getBlock: async () => ({ timestamp: this.now }),
    readContract: async ({ functionName, args }: Call): Promise<unknown> => {
      switch (functionName) {
        case 'withdrawal':
          if (this.staleReads > 0) {
            this.staleReads--;
            return { ...this.withdrawal, reserved: false, deadlineHeight: 0n, endHeight: 0n, minTime: 0n };
          }
          return { ...this.withdrawal };
        case 'isAbandoned':
          return this.#abandoned();
        case 'withdrawalTag':
          return `0x${bytesToHex(this.tag)}`;
        case 'tip':
          return [this.tip, 0];
        case 'confirmations':
          return this.headers.confirmations(args[0]);
        case 'operatorSlot':
          return 1n;
        case 'blocked':
          return false;
        case 'firstWaiting':
          return 0n;
        case 'holdOf':
          return [false, false, 0, 0n];
        case 'depositOf':
          return { status: this.stolen.has(args[0]) ? STOLEN : MINTED, failed: 0, spentHeight: 0n, payer: 255, freed: 1 };
        case 'matchStands':
          // The portal has the claim on the payment's deposit as failed, or the deposit as stolen, so
          // the operator claims nothing here.
          return false;
        case 'balanceOf':
          return 10n * UNIT;
        // The gate holds enough on Aztec for a burn, and Aztec's outbox still holds every burn's message.
        case 'onAztec':
          return UNIT;
        case 'OUTBOX':
          return ADDRESS(9);
        case 'hasMessageBeenConsumedAtEpoch':
          return false;
        case 'placeFor':
          return 0n;
        case 'SHARE':
          return 25_000n;
        case 'RESERVATION_BOND':
          return BOND;
        case 'PAYMENT_CONFIRMATIONS':
          return this.#s.confirmations;
        case 'DEPOSIT_UNIT':
          return UNIT;
        default:
          throw new Error(`Unexpected read ${functionName}`);
      }
    },
  };
}

type Event = { event: string } & Record<string, unknown>;

/** More looks at one block than a client that has settled needs, and more blocks than any test mines. */
const MAX_LOOKS = 30;
const MAX_HEIGHT = 1_000;

/** A block hash in the byte order Bitcoin hashes it in, from the order Bitcoin Core shows it in. */
const fromShownHash = (shown: string): Uint8Array => hexToBytes(shown).reverse();

/** A coin of the payee's own, with which it builds transactions of its own. */
const PAYEE_COIN = bytesToHex(secretKey('payee coin'));

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * Operator 0, set up, with one large coin and a plan that has it serve the withdrawal. The deposit the
 * plan names has minted, and is on Bitcoin with a ticket for each of its three operators, operator 0
 * at the first place.
 */
class World {
  readonly node = new FakeNode([
    { txid: bytesToHex(secretKey('coin')), vout: 0, script: bytesToHex(operatorScript(0)), sats: 2n * UNIT },
    { txid: DEPOSIT, vout: 0, script: '51', sats: UNIT },
    { txid: OTHER, vout: 0, script: '51', sats: UNIT },
    ...[0, 1, 2].map((place) => ({ txid: DEPOSIT, vout: 2 + place, script: '52', sats: TICKET })),
  ]);
  /** Each operator's claim on the deposit, which spends its ticket. The node holds none until a test sends it. */
  readonly claims = [0, 1, 2].map((place) => makeTx([`${DEPOSIT}:${2 + place}`], [{ script: '53', sats: 1_000n }, { script: '54', sats: TICKET - 2_000n }]));
  /** The deposit's signed set, as far as the client reads it to serve the deposit. */
  readonly signed = { requestId: 1n, operators: [0, 1, 2], set: { depositTxid: DEPOSIT, operators: this.claims.map((claim) => ({ claim: { txid: claim.txid } })) } };
  /** The other deposit's, whose claims are never sent. */
  readonly otherSigned = {
    requestId: 2n,
    operators: [0, 1, 2],
    set: { depositTxid: OTHER, operators: [0, 1, 2].map((place) => ({ claim: { txid: bytesToHex(secretKey(`other claim ${place}`)) } })) },
  };
  readonly desk: FakeDesk;
  readonly events: Event[] = [];
  readonly folder = mkdtempSync(join(tmpdir(), 'operator-payments-'));
  readonly #log: ClientLog = (event, details) => void this.events.push({ ...details, event });
  readonly #indexed: boolean;
  client: Stage2OperatorClient;

  constructor(plan: Partial<ServePlan> = {}, settings: Settings = PUBLIC, node: { indexed?: boolean } = {}) {
    fake.world = this;
    folders.push(this.folder);
    this.#indexed = node.indexed ?? true;
    this.desk = new FakeDesk(this.node, settings);
    writeFileSync(join(this.folder, 'operator.json'), JSON.stringify({ setUp: true, payments: {}, claims: {}, reserved: [], rematched: {}, lostSeeds: [] }));
    this.writePlan({ stand: false, serve: [{ withdrawal: WITHDRAWAL, deposit: DEPOSIT, ...plan }] });
    this.client = this.start();
  }

  /** The plan the client reads at its next look. */
  writePlan(plan: OperatorPlan): void {
    writeFileSync(join(this.folder, 'plan.json'), JSON.stringify(plan));
  }

  /** The client anew, from its state file, as after a restart, with any options given beside the world's. */
  start(options: Partial<Stage2OperatorOptions> = {}): Stage2OperatorClient {
    const desk = this.desk;
    const minted = [DEPOSIT, OTHER].map((deposit, i) => ({ data: { eventName: 'Minted', args: { depositTxid: inputOrder(deposit), id: BigInt(i + 1) } }, topics: [] }));
    return new Stage2OperatorClient({
      evm: { publicClient: desk.publicClient, send: desk.send, logs: async (address: string) => (address === CONTRACTS.portal ? minted : []) },
      ceremony: { requests: async () => [], epochRecord: async () => ({ batchStart: 1 }) },
      contracts: CONTRACTS,
      bitcoin: this.#indexed ? this.node.rpc : this.#unindexed,
      network: REGTEST,
      account: { address: zeroAddress },
      secret: operatorSecret(0),
      bondShares: 8n,
      folder: this.folder,
      copies: 0,
      commits: 0,
      planPath: join(this.folder, 'plan.json'),
      feeRate: 2,
      log: this.#log,
      ...options,
    } as unknown as Stage2OperatorOptions);
  }

  /** The node as one without a transaction index answers: it finds a transaction by its ID alone only in its mempool. */
  readonly #unindexed = {
    call: async (method: string, params: unknown[] = []): Promise<unknown> => {
      if (method === 'getindexinfo') return {};
      if (method === 'getrawtransaction' && params[2] === undefined && !this.node.mempool.has(String(params[0]))) {
        throw new RpcError('No such mempool transaction. Use -txindex or provide a block hash to enable blockchain transaction queries', -5);
      }
      return this.node.rpc.call(method, params);
    },
  } as unknown as BitcoinRpc;

  names(): string[] {
    return this.events.map((e) => e.event);
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }

  /** Looks until the client has nothing more to do at this block. */
  async settle(): Promise<void> {
    for (let before = -1, looks = 0; before !== this.events.length + this.desk.calls.length; looks++) {
      if (looks === MAX_LOOKS) throw new Error(`The client was still busy after ${MAX_LOOKS} looks at one block`);
      before = this.events.length + this.desk.calls.length;
      await this.client.look();
    }
  }

  /** The transaction that takes the payment's coins back, as the operator last sent it. */
  takeBack(): string {
    return String([...this.of('payment-withdrawn'), ...this.of('take-back-raised')].at(-1)!.sweep);
  }

  /** The versions of the payment the operator has sent, oldest first. */
  payments(): string[] {
    return [...this.of('payment-sent'), ...this.of('payment-fee-raised')].map((e) => String(e.payment));
  }

  /** A block ten minutes later with these transactions, and then what the client does. */
  async block(txids: string[] = []): Promise<void> {
    // The stand-ins answer at once, so a test that waits for something that never comes would never
    // give the test runner's timer a turn.
    if (this.node.height >= MAX_HEIGHT) throw new Error(`Still waiting at block ${MAX_HEIGHT}`);
    this.node.mine(txids);
    this.desk.now += 600n;
    await this.settle();
  }

  async blocks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await this.block();
  }

  /** A challenge of the claim at `place`, spending its connector with a coin of another party's, sent to the node. */
  challenge(place: number): string {
    const coin = bytesToHex(secretKey(`challenger coin ${place}`));
    this.node.coins.set(`${coin}:0`, { script: '58', sats: 20_000n });
    const tx = makeTx([`${this.claims[place]!.txid}:0`, `${coin}:0`], [{ script: '57', sats: 1_000n }]);
    this.node.accept(tx.raw);
    return tx.txid;
  }
}

/** A world whose operator has reserved the withdrawal at height `reservedAt` and sent its payment. */
async function paying(plan: Partial<ServePlan> = {}, settings: Settings = PUBLIC): Promise<World & { reservedAt: number }> {
  const world = new World(plan, settings) as World & { reservedAt: number };
  world.reservedAt = world.node.height;
  await world.settle();
  expect(world.names()).toContain('reserved');
  return world;
}

describe("an operator's payment of a withdrawal", { timeout: 300_000 }, () => {
  it('is sent once and proven as soon as it has its confirmations', async () => {
    const world = await paying();
    expect(world.payments()).toHaveLength(1);
    await world.block(world.payments());
    await world.blocks(4);
    expect(world.desk.calls).toEqual(['approve', 'reserve']);
    await world.blocks(1);
    expect(world.desk.calls).toEqual(['approve', 'reserve', 'provePayment']);
    expect(world.desk.withdrawal.status).toBe(PAID);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('counts in whatever block of the reservation a miner takes it, whichever version it takes and whatever the operator sent since', async () => {
    const last = Number(PUBLIC.reservationBlocks + PUBLIC.graceBlocks);
    for (let minedAt = 1; minedAt <= last; minedAt++) {
      for (const pick of ['first', 'latest'] as const) {
        const world = await paying();
        await world.blocks(minedAt - 1);
        const version = pick === 'first' ? world.payments()[0]! : world.payments().at(-1)!;
        await world.block([version]);
        for (let i = 0; i < Number(PUBLIC.confirmations) + 1 && world.desk.withdrawal.status !== PAID; i++) await world.block();
        const where = `${pick} version, mined in block ${minedAt} of the reservation`;
        expect(world.desk.withdrawal.status, where).toBe(PAID);
        expect(world.of('payment-proven'), where).toHaveLength(1);
        expect(world.of('payment-proven')[0]!.payment, where).toBe(version);
        expect(world.of('step-failed'), where).toEqual([]);
        // The desk is shown a payment only where its confirmations would come too late without that.
        expect(world.of('payment-shown').length, where).toBe(minedAt >= 12 ? 1 : 0);
      }
    }
  });

  it('is taken back while two blocks are spare when no miner takes it, and never costs more in fees than the bond', async () => {
    const world = await paying();
    await world.blocks(15);
    expect(world.of('payment-withdrawn')).toEqual([]);
    const raised = world.of('payment-fee-raised');
    expect(raised.length).toBeGreaterThan(3);
    for (const txid of world.payments()) expect(world.node.seen.get(txid)!.fee).toBeLessThanOrEqual(BOND);
    await world.blocks(1);
    expect(world.node.height - world.reservedAt).toBe(16);
    const [withdrawn] = world.of('payment-withdrawn');
    expect([...world.node.mempool.keys()]).toEqual([withdrawn!.sweep]);

    const before = world.events.length;
    await world.block([String(withdrawn!.sweep)]);
    await world.blocks(5);
    // Nothing is sent again, during the reservation or after it.
    expect(world.events.slice(before)).toEqual([]);
    expect(world.desk.live).toBe(false);
    expect(world.desk.calls).toEqual(['approve', 'reserve']);
    const coins = [...world.node.coins.values()].filter((c) => c.script === bytesToHex(operatorScript(0)));
    expect(coins).toHaveLength(1);
    expect(2n * UNIT - coins[0]!.sats).toBeLessThanOrEqual(2n * BOND + 1_000n);
  });

  it('is lost when a miner takes it only after the reservation ran out, and is then left alone', async () => {
    for (const pick of ['first', 'latest'] as const) {
      const world = await paying();
      await world.blocks(18);
      expect(world.desk.live).toBe(true);
      const version = pick === 'first' ? world.payments()[0]! : world.payments().at(-1)!;
      await world.block([version]);
      expect(world.desk.live).toBe(false);
      expect(world.of('payment-lost')).toHaveLength(1);
      const before = world.events.length;
      await world.blocks(8);
      expect(world.events).toHaveLength(before);
      expect(world.desk.calls).toEqual(['approve', 'reserve']);
    }
  });

  it('is shown once the header source holds its block, when that source is behind', async () => {
    const world = await paying();
    await world.blocks(15);
    world.desk.headers.behind = 1;
    await world.block([world.payments().at(-1)!]);
    expect(world.names()).toContain('show-waits');
    expect(world.of('payment-shown')).toEqual([]);
    world.desk.headers.behind = 0;
    await world.settle();
    expect(world.of('payment-shown')).toHaveLength(1);
    await world.blocks(5);
    expect(world.desk.withdrawal.status).toBe(PAID);
  });

  it('carries on from the state file after a restart, at any block, and is never made twice', async () => {
    for (const restartAt of [0, 1, 10, 14, 16, 17]) {
      const world = await paying();
      await world.blocks(restartAt);
      world.client = world.start();
      await world.settle();
      await world.blocks(17 - restartAt);
      await world.block([world.payments().at(-1)!]);
      await world.blocks(6);
      expect(world.desk.withdrawal.status, `restarted at block ${restartAt}`).toBe(PAID);
      expect(world.of('payment-sent'), `restarted at block ${restartAt}`).toHaveLength(1);
    }
  });

  it('is made once, and counts, when the operator stops between saving it and sending it, or right after sending it', async () => {
    for (const breaks of ['before', 'after'] as const) {
      const world = new World();
      world.node.breaks = breaks;
      // The first look reserves and the second pays, which fails here.
      await world.client.look();
      await world.client.look();
      expect(world.node.breaks).toBeUndefined();
      expect(world.of('payment-sent')).toEqual([]);
      world.client = world.start();
      await world.settle();
      expect(world.node.mempool.size, breaks).toBe(1);
      await world.block([...world.node.mempool.keys()]);
      await world.blocks(5);
      expect(world.desk.withdrawal.status, breaks).toBe(PAID);
      expect(world.node.seen.size, breaks).toBe(1);
    }
  });

  it('is followed in whichever version the node holds when the operator stops in the middle of raising its fee', async () => {
    for (const breaks of ['before', 'after'] as const) {
      for (const mined of [true, false]) {
        const where = `stopped ${breaks} the node took it, ${mined ? 'mined' : 'never mined'}`;
        const world = await paying();
        while (world.of('payment-fee-raised').length < 2) await world.block();
        const held = [...world.node.mempool.keys()];
        world.node.breaks = breaks;
        world.node.mine([]);
        world.desk.now += 600n;
        await world.client.look();
        expect(world.node.breaks, where).toBeUndefined();
        world.client = world.start();
        await world.settle();
        // The node holds one version, the raised one if it took it, and the operator goes on raising it.
        expect(world.node.mempool.size, where).toBe(1);
        if (breaks === 'before') expect(world.of('payment-found')[0]!.payment, where).toBe(held[0]);
        if (mined) {
          await world.block([...world.node.mempool.keys()]);
          await world.blocks(6);
          expect(world.desk.withdrawal.status, where).toBe(PAID);
        } else {
          while (world.desk.live) await world.block();
          expect([...world.node.mempool.keys()], where).toEqual([world.takeBack()]);
        }
      }
    }
  });

  it('is taken back, and not written off, when the operator stops in the middle of raising its fee and is back only after the reservation ran out', async () => {
    for (const mined of [false, true]) {
      const where = mined ? 'mined while the operator was away' : 'never mined';
      const world = await paying();
      while (world.of('payment-fee-raised').length < 1) await world.block();
      const [held] = world.node.mempool.keys();
      world.node.breaks = 'before';
      world.node.mine([]);
      world.desk.now += 600n;
      await world.client.look();
      expect(world.node.breaks, where).toBeUndefined();
      // The operator is away until its reservation has run out.
      while (world.desk.live) {
        world.node.mine([]);
        world.desk.now += 600n;
      }
      expect([...world.node.mempool.keys()], where).toEqual([held]);
      if (mined) world.node.mine([held!]);
      world.client = world.start();
      await world.settle();
      expect(world.of('payment-found')[0]?.payment, where).toBe(held);
      if (mined) {
        expect(world.of('payment-lost'), where).toHaveLength(1);
        continue;
      }
      expect(world.of('payment-lost'), where).toEqual([]);
      expect([...world.node.mempool.keys()], where).toEqual([world.takeBack()]);
    }
  });

  it('is taken back all the same when the connection breaks while the operator sends the take-back', async () => {
    for (const breaks of ['before', 'after'] as const) {
      const world = await paying();
      await world.blocks(15);
      world.node.breaks = breaks;
      await world.block();
      expect(world.node.breaks).toBeUndefined();
      await world.settle();
      const [waiting] = world.node.mempool.values();
      expect(world.node.mempool.size).toBe(1);
      expect(waiting!.outputs.every((o) => o.script === bytesToHex(operatorScript(0))), breaks).toBe(true);
    }
  });

  it('is sent again when the node drops it, and taken back when that happens too late', async () => {
    const world = await paying();
    const [payment] = world.payments();
    world.node.mempool.clear();
    await world.settle();
    expect(world.names()).toContain('payment-resent');
    expect([...world.node.mempool.keys()]).toEqual([payment]);

    await world.blocks(15);
    world.node.mempool.clear();
    await world.block();
    expect([...world.node.mempool.keys()]).toEqual([world.of('payment-withdrawn')[0]!.sweep]);
    // The take-back is sent again as well, should the node drop it.
    world.node.mempool.clear();
    await world.settle();
    expect([...world.node.mempool.keys()]).toEqual([world.of('payment-withdrawn')[0]!.sweep]);
  });

  it("has its fee raised, a step a block, when the node's mempool takes none as low, whether at first or later on", async () => {
    for (const dropped of [false, true]) {
      const world = dropped ? await paying() : new World();
      world.node.minFee = 5_000n;
      world.node.mempool.clear();
      await world.settle();
      for (let i = 0; i < 6 && world.node.mempool.size === 0; i++) await world.block();
      const [waiting] = world.node.mempool.values();
      expect(waiting!.fee).toBeGreaterThanOrEqual(5_000n);
      expect(waiting!.fee).toBeLessThanOrEqual(BOND);
      await world.block([waiting!.txid]);
      await world.blocks(5);
      expect(world.desk.withdrawal.status).toBe(PAID);
    }
  });

  it('keeps its coins to itself, even while the node holds no version of it', async () => {
    const world = await paying();
    world.node.mempool.clear();
    // The operator has nothing else to pay with, so a second withdrawal waits for coins.
    writeFileSync(join(world.folder, 'plan.json'), JSON.stringify({ stand: false, serve: [{ withdrawal: '4', deposit: DEPOSIT }] }));
    await world.client.look();
    expect(world.of('step-failed').map((e) => e.step)).toEqual(['withdrawal-4']);
    expect(world.node.mempool.size).toBe(0);
  });

  it('is never sent when too little of the reservation is left', async () => {
    const world = new World({ payLate: 'after-deadline' });
    await world.settle();
    expect(world.names()).toContain('payment-held');
    // The operator looks away until its reservation is nearly over.
    for (let i = 0; i < 16; i++) world.node.mine([]);
    world.desk.now += 16n * 600n;
    await world.settle();
    expect(world.names()).toContain('too-late-to-pay');
    expect(world.payments()).toEqual([]);
  });

  it("can be planned for the grace's last blocks, where it is shown and then proven", async () => {
    const world = new World({ payLate: 'near-the-end' });
    const reservedAt = world.node.height;
    await world.settle();
    while (world.payments().length === 0) await world.block();
    // Mined in block 14 at the earliest, it has its confirmations after block 18.
    expect(world.node.height - reservedAt).toBe(13);
    await world.block([world.payments().at(-1)!]);
    expect(world.of('payment-shown')).toHaveLength(1);
    expect(world.desk.withdrawal.endHeight).toBe(BigInt(reservedAt) + 24n);
    await world.blocks(5);
    expect(world.node.height - reservedAt).toBe(19);
    expect(world.desk.withdrawal.status).toBe(PAID);
  });

  it('counts the same where blocks come so fast that only the clock keeps the reservation', async () => {
    const world = await paying();
    // Forty blocks within the reservation's first minutes.
    for (let i = 0; i < 40; i++) world.node.mine([]);
    world.desk.now += 60n;
    await world.settle();
    expect(world.desk.live).toBe(true);
    expect(world.of('payment-withdrawn')).toEqual([]);
    await world.block([world.payments().at(-1)!]);
    expect(world.of('payment-shown')).toHaveLength(1);
    await world.blocks(5);
    expect(world.desk.withdrawal.status).toBe(PAID);
  });

  it('cannot be pinned by its payee: the one child the payment takes is small, and a raise or the take-back pays for it', async () => {
    for (const when of ['before the raises', 'before the take-back'] as const) {
      const world = await paying();
      if (when === 'before the take-back') await world.blocks(15);
      const payment = world.payments().at(-1)!;
      // The payee's output, spent to outputs of its own that leave `fee`.
      const outputs = (count: number, fee: bigint): Output[] =>
        Array.from({ length: count }, (_, i) => ({ script: USER_SCRIPT, sats: i === 0 ? UNIT - FEE - fee - BigInt(count - 1) * 1_000n : 1_000n }));
      expect(() => world.node.accept(makeTx([`${payment}:0`], outputs(30, 10_000n)).raw), when).toThrow(/non-version=3 tx cannot spend from version=3 tx/);
      expect(() => world.node.accept(makeTx([`${payment}:0`], outputs(60, 10_000n), 3).raw), when).toThrow(/child tx is too big/);
      // The largest child it takes, paying 10,000 sats at about 10 sat/vB: not enough to get the payment mined.
      const child = makeTx([`${payment}:0`], outputs(30, 10_000n), 3);
      world.node.accept(child.raw);
      if (when === 'before the raises') {
        while (world.of('payment-fee-raised').length === 0) await world.block();
        expect(world.node.mempool.has(child.txid), when).toBe(false);
        await world.block([world.payments().at(-1)!]);
        await world.blocks(5);
        expect(world.desk.withdrawal.status, when).toBe(PAID);
        continue;
      }
      await world.block();
      expect([...world.node.mempool.keys()], when).toEqual([world.takeBack()]);
      await world.block([world.takeBack()]);
      expect(world.node.mempool.size, when).toBe(0);
    }
  });

  it("never takes a transaction of the payee's that carries the tag for a version of its own: only one that spends the payment's coins", async () => {
    const world = await paying();
    const [payment] = world.payments();
    world.node.coins.set(`${PAYEE_COIN}:0`, { script: USER_SCRIPT, sats: 20_000n });
    const tag = bytesToHex(tagScript(world.desk.tag));
    // A child of the payment that pays the payee again, with the tag.
    const lookalike = makeTx([`${payment}:0`, `${PAYEE_COIN}:0`], [{ script: USER_SCRIPT, sats: UNIT }, { script: tag, sats: 0n }], 3);
    world.node.accept(lookalike.raw);
    await world.blocks(2);
    // The operator saves its first raise, and the connection breaks before the node takes it.
    world.node.breaks = 'before';
    await world.block();
    expect(world.node.breaks).toBeUndefined();
    expect(world.of('payment-found').map((e) => e.payment)).toEqual([payment]);
    // Its next raise pays for the lookalike as well, which leaves the mempool with the payment.
    await world.block();
    expect(world.node.mempool.has(lookalike.txid)).toBe(false);
    await world.block([world.payments().at(-1)!]);
    await world.blocks(5);
    expect(world.desk.withdrawal.status).toBe(PAID);
  });

  it('relies on its payment for less once anyone used the showing, since the payment then needs all its confirmations in time', async () => {
    const world = await paying();
    world.node.coins.set(`${PAYEE_COIN}:0`, { script: USER_SCRIPT, sats: UNIT });
    // The payee pays itself with the operator's tag and shows that to the desk, which gives the
    // reservation 6 more blocks: to the operator's own payment only if it is mined soon enough.
    const tag = bytesToHex(tagScript(world.desk.tag));
    const own = makeTx([`${PAYEE_COIN}:0`], [{ script: USER_SCRIPT, sats: UNIT - FEE }, { script: tag, sats: 0n }]);
    world.node.accept(own.raw);
    await world.block([own.txid]);
    world.desk.showBy(own.txid);
    expect(world.desk.withdrawal.endHeight).toBe(BigInt(world.reservedAt) + 24n);
    while (world.of('payment-withdrawn').length === 0) await world.block();
    // Mined in block 17, a payment would have its 6 confirmations at block 22, 2 blocks before the end.
    expect(world.node.height - world.reservedAt).toBe(17);
  });

  it('takes no step on a read of the desk that answers from before the reservation', async () => {
    for (const mined of [false, true]) {
      const world = await paying();
      if (mined) await world.block([world.payments()[0]!]);
      world.desk.staleReads = 1_000;
      await world.blocks(2);
      expect(world.names(), `mined: ${mined}`).toContain('reservation-unseen');
      expect(world.of('payment-withdrawn'), `mined: ${mined}`).toEqual([]);
      expect(world.of('payment-lost'), `mined: ${mined}`).toEqual([]);
      world.desk.staleReads = 0;
      if (!mined) await world.block([world.payments().at(-1)!]);
      await world.blocks(5);
      expect(world.desk.withdrawal.status, `mined: ${mined}`).toBe(PAID);
    }
  });

  it('sends nothing its state file does not hold: a save that fails takes the payment back out of memory', async () => {
    const world = new World();
    await world.client.look();
    expect(world.desk.calls).toEqual(['approve', 'reserve']);
    // Something stands where the state file's replacement is written.
    mkdirSync(join(world.folder, 'operator.json.next'));
    await world.client.look();
    await world.client.look();
    expect(world.of('step-failed').length).toBeGreaterThan(0);
    expect(world.node.mempool.size).toBe(0);
    rmSync(join(world.folder, 'operator.json.next'), { recursive: true });
    world.client = world.start();
    await world.settle();
    expect(world.node.mempool.size).toBe(1);
    expect(world.payments()).toHaveLength(1);
  });

  it('counts its spare blocks from the header source when that is ahead of its own node', async () => {
    const world = await paying();
    world.desk.headers.behind = -2;
    while (world.of('payment-withdrawn').length === 0) await world.block();
    expect(world.node.height - world.reservedAt).toBe(14);
  });

  it('raises its fee from the last block in which the payment can be mined and still be proven by the deadline', async () => {
    const world = await paying();
    while (world.of('payment-fee-raised').length === 0) await world.block();
    // Mined in block 4, it has its 6 confirmations at block 9, three before the deadline.
    expect(world.node.height - world.reservedAt).toBe(3);
  });

  it('follows the version a reorganization put in its block, though the transaction index still names the other', async () => {
    const world = await paying();
    world.node.staleIndex = true;
    while (world.payments().length < 2) await world.block();
    const [first, latest] = [world.payments()[0]!, world.payments().at(-1)!];
    await world.block([latest]);
    // A reorganization puts the first version in that block instead.
    world.node.reorg(1, [[first]]);
    await world.settle();
    await world.blocks(6);
    expect(world.desk.withdrawal.status).toBe(PAID);
    expect(world.of('payment-proven')[0]!.payment).toBe(first);
  });

  it('is reckoned the same with the short windows of the test runs', async () => {
    const signet: Settings = { reservationBlocks: 8n, graceBlocks: 6n, confirmations: 2n };
    for (let minedAt = 1; minedAt <= 14; minedAt++) {
      const world = await paying({}, signet);
      await world.blocks(minedAt - 1);
      await world.block([world.payments().at(-1)!]);
      await world.blocks(2);
      expect(world.desk.withdrawal.status, `mined in block ${minedAt}`).toBe(PAID);
    }
  });
});

describe('the reservation of a withdrawal with a deposit', { timeout: 300_000 }, () => {
  it("is not made while the deposit's coin is spent, whether a block holds the spend or only the mempool", async () => {
    for (const where of ['mempool', 'block'] as const) {
      const world = new World();
      // Another operator's payout, as far as Bitcoin shows it: something spends the deposit's coin.
      const spend = makeTx([`${DEPOSIT}:0`], [{ script: USER_SCRIPT, sats: UNIT - 1_000n }]);
      world.node.accept(spend.raw);
      if (where === 'block') world.node.mine([spend.txid]);
      await world.settle();
      await world.blocks(2);
      expect(world.desk.calls, where).toEqual([]);
      expect(world.of('reserve-waits').map((e) => e.reason), where).toEqual([`deposit ${DEPOSIT} is spent on Bitcoin, or is not on it`]);
      expect(world.payments(), where).toEqual([]);
    }
  });

  it("is not made while another operator's claim on the deposit can still pay out, and is once a block holds a challenge of it", async () => {
    const world = new World();
    world.node.accept(world.claims[1]!.raw);
    await world.settle();
    const live = liveClaim(1);
    expect(world.of('reserve-waits').map((e) => e.reason)).toEqual([live]);
    // Mined, and challenged by a challenge that only waits in the mempool, which can still leave it.
    await world.block([world.claims[1]!.txid]);
    const challenge = world.challenge(1);
    await world.settle();
    await world.block();
    expect(world.desk.calls).toEqual([]);
    expect(world.of('reserve-waits').map((e) => e.reason)).toEqual([live]);
    await world.block([challenge]);
    expect(world.desk.calls).toEqual(['approve', 'reserve']);
    expect(world.payments()).toHaveLength(1);
  });

  it("finds another operator's claim in a block on a node without a transaction index, however old the claim", async () => {
    const world = new World({}, PUBLIC, { indexed: false });
    // The claim of place 1, mined further back than such a node looks for a transaction.
    world.node.accept(world.claims[1]!.raw);
    world.node.mine([world.claims[1]!.txid]);
    for (let i = 0; i <= RECENT_BLOCKS; i++) world.node.mine([]);
    await world.settle();
    expect(world.desk.calls).toEqual([]);
    expect(world.of('reserve-waits').map((e) => e.reason)).toEqual([liveClaim(1)]);
  });

  it("is made while the operator's own claim is the only one on the deposit", async () => {
    const world = new World();
    world.node.accept(world.claims[0]!.raw);
    world.node.mine([world.claims[0]!.txid]);
    await world.settle();
    expect(world.desk.calls).toEqual(['approve', 'reserve']);
    expect(world.of('reserve-waits')).toEqual([]);
  });

  it("is not made to unwind the deposit while another operator's claim on it can still pay out", async () => {
    const world = new World();
    world.writePlan({ stand: false, unwinds: [{ deposit: DEPOSIT }] });
    world.node.accept(world.claims[2]!.raw);
    await world.settle();
    expect(world.of('unwind-waits').map((e) => e.reason)).toEqual([liveClaim(2)]);
    expect(world.desk.calls).toEqual([]);
  });

  it("is not made with a burn the operator brings while another operator's claim on the deposit can still pay out, and the burn waits", async () => {
    const world = new World();
    const refundHash: Hex = `0x${'ab'.repeat(32)}`;
    const burn = { txHash: '0x01', blockNumber: 1, script: `0x${USER_SCRIPT}` as Hex, fee: FEE, refundHash, secretHash: `0x${'00'.repeat(32)}` as Hex, proof: { epoch: 1n, numCheckpointsInEpoch: 1n, leafIndex: 0n, path: [] } };
    world.writePlan({ stand: false, burns: [{ refundHash, deposit: DEPOSIT }] });
    world.client = world.start({ aztec: { burnLogs: async () => [burn] }, burnLookMs: 0 });
    world.node.accept(world.claims[1]!.raw);
    await world.settle();
    expect(world.of('burn not brought').map((e) => e.reason)).toEqual([liveClaim(1)]);
    expect(world.of('burn brought')).toEqual([]);
    expect(world.desk.calls).toEqual([]);
  });

  it("matches a paid withdrawal whose deposit was stolen to its plan's deposit, only once no other operator's claim on that one can still pay out", async () => {
    const world = await paying({ deposit: OTHER, rematch: DEPOSIT });
    await world.block(world.payments());
    world.desk.stolen.add(inputOrder(OTHER));
    // Another operator's claim on the plan's deposit is mined while the payment gathers its confirmations.
    world.node.accept(world.claims[1]!.raw);
    await world.block([world.claims[1]!.txid]);
    await world.blocks(4);
    expect(world.desk.withdrawal.status).toBe(PAID);
    expect(world.of('payment-proven').map((e) => e.matched)).toEqual([null]);
    expect(world.of('rematch-waits').map((e) => e.reason)).toEqual([liveClaim(1)]);
    expect(world.desk.calls).not.toContain('matchDeposit');
    // Once a block holds a challenge of that claim, the paid withdrawal is matched to the deposit.
    await world.block([world.challenge(1)]);
    expect(world.desk.calls.filter((call) => call === 'matchDeposit')).toHaveLength(1);
    expect(world.of('rematched')).toHaveLength(1);
    expect(world.of('step-failed')).toEqual([]);
  });

  it('asks for no other deposit for a payment whose claim failed, unless the portal has the first as stolen later', async () => {
    const world = await paying({ deposit: OTHER, rematch: DEPOSIT });
    await world.block(world.payments());
    await world.blocks(20);
    expect(world.desk.withdrawal.status).toBe(PAID);
    expect(world.of('repayment-lost')).toEqual([{ event: 'repayment-lost', withdrawal: WITHDRAWAL, deposit: OTHER }]);
    expect(world.desk.calls).not.toContain('matchDeposit');
    world.desk.stolen.add(inputOrder(OTHER));
    await world.block();
    expect(world.of('rematched').map((e) => e.deposit)).toEqual([DEPOSIT]);
    expect(world.desk.withdrawal.deposit).toBe(inputOrder(DEPOSIT));
    expect(world.of('step-failed')).toEqual([]);
  });

  it('proves a payment only once its deposit was stolen, where its plan says so', async () => {
    const world = await paying({ deposit: OTHER, leaveProof: 'until-theft' });
    await world.block(world.payments());
    await world.blocks(7);
    expect(world.of('proof-left')).toHaveLength(1);
    expect(world.desk.calls).not.toContain('provePayment');
    world.desk.stolen.add(inputOrder(OTHER));
    await world.block();
    expect(world.desk.calls.filter((call) => call === 'provePayment')).toHaveLength(1);
    expect(world.desk.withdrawal.status).toBe(PAID);
    expect(world.of('step-failed')).toEqual([]);
  });
});
