// What the challenger does with the claims on a deposit, block by block: how it finds a deposit and
// the claims on it, when it mints a deposit nobody has minted, when it shows a claim to the portal,
// when it challenges it, how it keeps that challenge until a block holds it, and when it proves the
// deposit's spend. Against the stand-in node (fakeNode.ts) and one for the portal with
// ChallengePortal's rules for mints, notices, spends and failed claims. The committee's
// transactions are stand-ins as well: what is tested is when the challenger sends them, not how
// they are built.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zeroHash, type Hex } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordLeaf, type DepositRecord } from '../../src/batchRecords.ts';
import { bytesToHex, hexToBytes } from '../../src/bytes.ts';
import { CAP_BLOCKS_LEFT, Challenger, KEEP_UP_EVERY_MS, MINT_LEAD_SEC, type ChallengerOptions, type ChallengerPlan } from '../../src/challenger.ts';
import type { FeeSource } from '../../src/challengeSet.ts';
import type { Outcome } from '../../src/circuitProgram.ts';
import type { ClientLog } from '../../src/clients/common.ts';
import { REGTEST } from '../../src/config.ts';
import { OperatorWallet } from '../../src/operatorWallet.ts';
import type { BitcoinRpc } from '../../src/rpc.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { FakeHeaders, FakeNode, makeTx, txidOf } from './fakeNode.ts';
import { secretKey } from './fixtures.ts';

const fake = vi.hoisted(() => ({ world: undefined as unknown as World }));

// The portal's logs come decoded already, its calls go to the stand-in, and no ABI is needed.
vi.mock('viem', async (original) => ({
  ...(await original<typeof import('viem')>()),
  decodeEventLog: ({ data }: { data: unknown }) => data,
}));
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
  sendCall: async (_evm: unknown, _from: unknown, call: Call) => fake.world.portal.send(call),
}));
// A request's signed transactions and its operators' circuits, as the world has them. The challenger
// reads a committee from its check-ins whatever a check of its draw would say, and any other source
// is refused here. The record a mint carries is worked out by the real `recordToMint`, from what the
// portal holds.
vi.mock('../../src/signedSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/signedSet.ts')>()),
  readSignedStage2: async (_ceremony: unknown, _network: unknown, queued: { id: bigint }, _epoch: unknown, options?: { committee?: string }) => {
    if (options?.committee !== 'check-ins') throw new Error(`A committee is read from its check-ins here, not from ${options?.committee ?? 'its draw'}`);
    fake.world.evmReads.push('readSignedStage2');
    return fake.world.read(queued.id);
  },
}));
vi.mock('../../src/ceremonyClient.ts', async (original) => ({
  ...(await original<typeof import('../../src/ceremonyClient.ts')>()),
  batchedRequest: (_queued: unknown, id: bigint) => ({ id }),
}));
vi.mock('../../src/stage2Chain.ts', async (original) => ({
  ...(await original<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => fake.world.view,
  readBatch: async () => ({ first: 1n }),
  placesOf: async () => [0, 1, 2].map((operator) => ({ operator, commit: 0, copy: 0, number: 0n, position: 0 })),
  readEntries: async (_evm: unknown, _circuitCheck: unknown, operator: string) => fake.world.entriesOf(operator),
}));
vi.mock('../../src/circuitCopies.ts', async (original) => ({
  ...(await original<typeof import('../../src/circuitCopies.ts')>()),
  placeOf: () => ({}),
}));
// Evaluating a circuit gives what the world says.
vi.mock('../../src/circuitProgram.ts', async (original) => ({
  ...(await original<typeof import('../../src/circuitProgram.ts')>()),
  evaluateCircuit: async () => fake.world.outcome,
  writeRevealed: () => {},
}));
vi.mock('../../src/challengeSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/challengeSet.ts')>()),
  completedChallenge: (_set: unknown, _params: unknown, place: number, _signature: unknown, fee: FeeSource, payee?: Uint8Array) => fake.world.challengeOf(place, fee, payee),
  timeoutTx: (_set: unknown, _params: unknown, place: number, fee: FeeSource) => fake.world.timeoutOf(place, fee),
  cancelTx: (_set: unknown, _params: unknown, place: number, _secret: unknown, fee: FeeSource) => fake.world.cancelOf(place, fee),
  readRevealedProof: () => ({ tablesKey: new Uint8Array(32), revealed: { bits: [], labels: [] } }),
}));

type Call = { address: string; functionName: string; args: readonly unknown[] };
type At = { blockHash: Hex };
type Event = { event: string } & Record<string, unknown>;

/** More looks at one block than a challenger that has settled needs, and more blocks than any test mines. */
const MAX_LOOKS = 30;
const MAX_HEIGHT = 1_000;

const UNIT = 5_000_000n;
const SHARE = 25_000n;
const BURN = 15_000n;
/** What a ticket holds, and what each transaction but a challenge leaves as its fee. */
const TICKET = 4_000n;
const FEE = 1_000n;
const ADDRESS = (n: number): Hex => `0x${n.toString(16).padStart(40, '0')}`;
/** The challenger's Ethereum account, which each of its challenges names as the payee. */
const CHALLENGER = ADDRESS(50);
/** The request the deposit is of, and the epoch that signed for it, which holds requests 1 to 9. */
const REQUEST = 1n;
const EPOCH = 1n;
/** When that epoch ended, in the EVM chain's time, and the portal's windows from then (ChallengePortal). */
const EPOCH_END = 1_000_000n;
const CHECK_WINDOW = 600n;
const MINT_WINDOW = 604_800n;
const OPENS = EPOCH_END + CHECK_WINDOW;
const DEADLINE = EPOCH_END + MINT_WINDOW;
/** A deposit's data output: OP_RETURN, a push of 40 bytes, a claim value and the request's ID. */
const dataOutput = (id: bigint): string => `6a28${'11'.repeat(32)}${id.toString(16).padStart(16, '0')}`;
/** The outputs of a transaction with a deposit's shape: the deposit, the data output, and a ticket for each of three operators. */
const depositOutputs = (id: bigint): { script: string; sats: bigint }[] => [
  { script: '51', sats: UNIT },
  { script: dataOutput(id), sats: 0n },
  ...[0, 1, 2].map(() => ({ script: '52', sats: TICKET })),
];
/** The coin the deposit spends, and the deposit transaction. */
const FUNDING = bytesToHex(secretKey('funding'));
const DEPOSIT_TX = makeTx([`${FUNDING}:0`], depositOutputs(REQUEST));
const DEPOSIT = DEPOSIT_TX.txid;
/** ChallengePortal.DepositStatus. */
const NONE = 0;
const MINTED = 1;
const SPENT = 2;
const STOLEN = 3;
/** ChallengePortal.RequestState. */
const REQUEST_OPEN = 0;
const REQUEST_MINTED = 1;
const REQUEST_REFUSED = 3;
const NO_HOLD = { held: false, last: false, place: 0, withdrawal: 0n };
/** CircuitCheck's status of a commit that has cleared its checks. */
const COMMIT_CLEARED = 2;

/** A request's record at the portal, of deposit `depositTxid`, with the hash of its signatures made of the byte `signatures`. */
const recordOf = (depositTxid: string, signatures: string): DepositRecord => ({
  claim: `0x${'11'.repeat(32)}`,
  isPrivate: false,
  depositTxid: inputOrder(depositTxid),
  operators: `0x${'00'.repeat(28)}`,
  transactions: `0x${'33'.repeat(32)}`,
  signatures: `0x${signatures.repeat(32)}`,
});
/** What the portal keeps of a record it worked out. */
const leafOf = (id: bigint, record: DepositRecord): Hex => `0x${bytesToHex(recordLeaf(id, record))}`;

type Figures = { firstWaitBlocks: number; proofDeadlineBlocks: number; minConfirmations: number; failureConfirmations: number };
/** The public settings' figures (HelperConfigStage2). */
const PUBLIC: Figures = { firstWaitBlocks: 288, proofDeadlineBlocks: 2016, minConfirmations: 6, failureConfirmations: 144 };
/** The testnet runs' figures, for the cases that wait for a timeout. */
const SHORT: Figures = { firstWaitBlocks: 6, proofDeadlineBlocks: 12, minConfirmations: 2, failureConfirmations: 6 };

/** How a world starts: whether its deposit has minted, is on Bitcoin, and has its epoch completed. Each is so unless it says otherwise. */
type Start = { minted?: boolean; deposit?: 'unsent'; completed?: boolean };

type OperatorTxs = { ticketVout: number } & Record<'claim' | 'quickPayout' | 'proof' | 'slowPayout', { txid: string }>;

/**
 * A request's signed set as far as the challenger reads it: its deposit, its operators' transactions,
 * the record a mint names, and that record's proof where the root its epoch ended on holds it.
 */
type Signed = {
  requestId: bigint;
  epoch: bigint;
  operators: number[];
  set: { depositTxid: string; operators: OperatorTxs[] };
  signatures: Uint8Array[];
  record: { id: bigint; record: DepositRecord; signatures: Uint8Array };
  proof?: Hex[];
};

/**
 * The portal, with one deposit of three operators, minted or not, and the desk's word on the
 * reservation that holds it. The deposits of other requests it keeps only as minted or not.
 */
class FakePortal {
  status = MINTED;
  /** Where the deposit's request stands. */
  requestState = REQUEST_MINTED;
  /** The signatures the deposit's mint came with. */
  mintedWith?: Hex;
  failed = 0;
  claimed = 0;
  /** The places whose operator had paid a withdrawal for the deposit before its claim was shown. */
  paid = 0;
  freed = 0;
  payer = -1;
  spentHeight = 0n;
  hold = NO_HOLD;
  /** Whether the reservation of the held withdrawal has run out, and the last block it lasts to. */
  abandoned = false;
  reservationEnd = 0n;
  /** Called after each read of the hold: the state can change between two of the challenger's reads. */
  afterHoldRead?: () => void;
  /** Called after each call the portal takes, with the name of its function. */
  afterCall?: (functionName: string) => void;
  /** Calls the portal refuses, as one that runs out of gas would be. */
  readonly refusing = new Set<string>();
  /** The requests other than the world's own that have minted here. */
  readonly otherMinted = new Set<bigint>();
  /** What the challenger has been paid. */
  balance = 0n;
  readonly calls: string[] = [];
  readonly #world: World;

  constructor(world: World) {
    this.#world = world;
  }

  #confirmed(at: At, txid: string, needed: number): bigint {
    const { headers } = this.#world;
    const have = headers.confirmations(at.blockHash);
    if (have < BigInt(needed)) throw new Error('reverted: TooFewConfirmations');
    if (!headers.block(at.blockHash)!.txids.includes(txid)) throw new Error('reverted: NotInBlock');
    return have;
  }

  /** Whether the deposit with this ID, in the order the contracts take it, is another request's that has minted. */
  #otherMinted(depositTxid: unknown): boolean {
    const { otherMints, signedBy } = this.#world;
    if (otherMints.some((m) => inputOrder(m.depositTxid) === depositTxid)) return true;
    return [...signedBy.values()].some((s) => this.otherMinted.has(s.requestId) && inputOrder(s.set.depositTxid) === depositTxid);
  }

  readonly send = (call: Call): Hex => {
    const { figures, node, headers } = this.#world;
    const bit = (place: number): number => 1 << place;
    if (this.refusing.has(call.functionName)) throw new Error('reverted: out of gas');
    switch (call.functionName) {
      case 'mint': {
        const [id, epoch, record, signatures, , at] = call.args as [bigint, bigint, DepositRecord, Hex, Hex[], At];
        const signed = this.#world.signedBy.get(id);
        if (!signed || epoch !== EPOCH || record.depositTxid !== inputOrder(signed.set.depositTxid)) throw new Error('reverted: WrongRecord');
        if (id !== REQUEST) {
          if (this.otherMinted.has(id)) throw new Error('reverted: RequestSettled');
          this.#confirmed(at, signed.set.depositTxid, figures.minConfirmations);
          this.otherMinted.add(id);
          break;
        }
        // Once the portal has worked the request's deposit out, only the record it found mints.
        const checked = this.#world.checked;
        if (checked && leafOf(id, record) !== leafOf(checked.record.id, checked.record.record)) throw new Error('reverted: NotTheCheckedRecord');
        if (this.requestState !== REQUEST_OPEN) throw new Error('reverted: RequestSettled');
        if (this.#world.now > DEADLINE) throw new Error('reverted: MintClosed');
        if (this.#world.now < OPENS) throw new Error('reverted: MintNotOpen');
        this.#confirmed(at, DEPOSIT, figures.minConfirmations);
        this.status = MINTED;
        this.requestState = REQUEST_MINTED;
        this.mintedWith = signatures;
        break;
      }
      case 'showClaim': {
        const [, place, , at] = call.args as [Hex, bigint, unknown, At];
        if (this.status !== MINTED) throw new Error('reverted: NotMinted');
        if (this.claimed & bit(Number(place))) throw new Error('reverted: ClaimAlreadyShown');
        this.#confirmed(at, this.#world.claims[Number(place)]!, figures.minConfirmations);
        this.claimed |= bit(Number(place));
        break;
      }
      case 'proveSpend': {
        const [, , spend, at] = call.args as [Hex, unknown, Hex, At];
        if (this.status !== MINTED) throw new Error('reverted: NotMinted');
        const txid = txidOf(hexToBytes(spend.slice(2)));
        if (!node.seen.get(txid)!.inputs.includes(`${DEPOSIT}:0`)) throw new Error('reverted: NotASpend');
        this.spentHeight = headers.tip + 1n - this.#confirmed(at, txid, figures.minConfirmations);
        this.payer = this.#world.payouts.indexOf(txid);
        const allowed = this.hold.held && this.hold.last && this.payer === this.hold.place;
        this.status = allowed ? SPENT : STOLEN;
        for (let place = 0; place < 3; place++) {
          if (place !== this.payer && !((this.failed | this.claimed | this.freed) & bit(place))) this.freed |= bit(place);
        }
        break;
      }
      case 'proveFailedClaim': {
        const [, placeArg, , failure] = call.args as [Hex, bigint, unknown, { challenge: Hex; challengeAt: At; end: Hex; endAt: At }];
        const place = Number(placeArg);
        if (this.failed & bit(place)) throw new Error('reverted: AlreadyFailed');
        if (this.status !== MINTED) {
          if (this.freed & bit(place)) throw new Error('reverted: ShareFreed');
          if (place === this.payer) throw new Error('reverted: PlacePaidOut');
        }
        const challenge = txidOf(hexToBytes(failure.challenge.slice(2)));
        if (!node.seen.get(challenge)!.inputs.includes(`${this.#world.claims[place]}:0`)) throw new Error('reverted: NotAChallenge');
        this.#confirmed(failure.challengeAt, challenge, figures.failureConfirmations);
        this.#confirmed(failure.endAt, txidOf(hexToBytes(failure.end.slice(2))), figures.failureConfirmations);
        this.failed |= bit(place);
        if (!(this.paid & bit(place))) this.balance += SHARE;
        if (this.status === MINTED && this.hold.held && this.hold.place === place) this.hold = NO_HOLD;
        break;
      }
      default:
        throw new Error(`Unexpected call ${call.functionName}`);
    }
    this.calls.push(call.functionName);
    this.afterCall?.(call.functionName);
    return '0x';
  };

  readonly publicClient = {
    /** The EVM chain's latest block, or its latest final one. */
    getBlock: async (which?: { blockTag?: string }): Promise<{ timestamp: bigint }> => ({ timestamp: which?.blockTag === 'finalized' ? this.#world.final : this.#world.now }),
    readContract: async ({ functionName, args }: Call): Promise<unknown> => {
      const f = this.#world.figures;
      const ours = args[0] === inputOrder(DEPOSIT);
      switch (functionName) {
        case 'depositOf':
          if (!ours) return { status: this.#otherMinted(args[0]) ? MINTED : NONE, failed: 0, claimed: 0, freed: 0, payer: 255, spentHeight: 0n };
          return { status: this.status, failed: this.failed, claimed: this.claimed, freed: this.freed, payer: this.payer < 0 ? 255 : this.payer, spentHeight: this.spentHeight };
        case 'requestState':
          if (args[0] !== REQUEST) return this.otherMinted.has(args[0] as bigint) ? REQUEST_MINTED : REQUEST_OPEN;
          return this.requestState;
        case 'checkedRecord': {
          const checked = args[0] === REQUEST ? this.#world.checked : undefined;
          return checked ? leafOf(checked.record.id, checked.record.record) : zeroHash;
        }
        case 'MINT_WINDOW':
          return MINT_WINDOW;
        case 'CHECK_WINDOW':
          return CHECK_WINDOW;
        case 'holdOf': {
          if (!ours) return [false, false, 0, 0n];
          const hold = [this.hold.held, this.hold.last, this.hold.place, this.hold.withdrawal];
          this.afterHoldRead?.();
          return hold;
        }
        case 'isAbandoned':
          return this.abandoned;
        case 'withdrawal':
          return { endHeight: this.reservationEnd };
        case 'commitOf':
          return { kept: [0n, 0n], copies: 0, seedsBlock: 0n, reportBlock: 0n, status: COMMIT_CLEARED };
        case 'confirmations':
          return this.#world.headers.confirmations(args[0]);
        case 'MIN_CONFIRMATIONS':
          return BigInt(f.minConfirmations);
        case 'FAILURE_CONFIRMATIONS':
          return BigInt(f.failureConfirmations);
        case 'DISPUTE_WINDOW':
          return 7_200n;
        case 'TABLES_BYTES':
          return 0n;
        case 'HEADERS':
        case 'DESK':
        case 'LIGHT_CLIENT':
        case 'TOKEN':
          return ADDRESS(9);
        case 'balanceOf':
          return this.balance;
        default:
          throw new Error(`Unexpected read ${functionName}`);
      }
    },
  };
}

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/**
 * A deposit of three operators, each with a claim and a quick payout it can send, and a challenger
 * watching both chains. The deposit is in the node's second block and has minted, unless the world
 * starts otherwise.
 */
class World {
  readonly figures: Figures;
  readonly wallet = new OperatorWallet(secretKey('challenger'), REGTEST);
  readonly node: FakeNode;
  readonly headers: FakeHeaders;
  readonly portal: FakePortal;
  /** Each place's claim and quick payout, as Bitcoin Core shows their IDs, and each challenge of its claim the challenger built last. */
  readonly claims: string[] = [];
  readonly payouts: string[] = [];
  readonly challenges: string[] = [];
  /** Each challenge the challenger built, by the place of its claim, with its fee and its size. */
  readonly challengeFees: { place: number; feeSats: bigint; vsize: number }[] = [];
  readonly events: Event[] = [];
  readonly folder = mkdtempSync(join(tmpdir(), 'challenger-claims-'));
  readonly signed: Signed;
  readonly view: unknown;
  /** The time of the EVM chain's latest block, and of its latest final one. The mint is open unless a test moves them. */
  now = OPENS;
  final = EPOCH_END;
  /** What the ceremony's log keeps of the epoch that signed for the deposit. */
  readonly records: { epoch: bigint; batchStart: number; batchCount: number; completed?: { end: bigint; root: Hex } }[];
  /** The signed set of each request that can be read, by request ID, and the requests the challenger has read, in order. */
  readonly signedBy = new Map<bigint, Signed>();
  readonly loads: bigint[] = [];
  /** The set whose record the portal worked out for the deposit and logged the signatures of, where it has. */
  checked?: Signed;
  /** Deposits the portal logged a mint of beside the world's own, first in its log. */
  readonly otherMints: { depositTxid: string; id: bigint }[] = [];
  /** An operator whose commit's entries cannot be read. */
  unreadable?: Hex;
  /** Whether the operators have reported where their circuits' copies are, and the challenger holds the tables of each. */
  held = false;
  /** What evaluating a circuit gives. */
  outcome: Outcome = { result: 'failed', reason: 'nothing was evaluated' };
  /** The epochs whose batch's blob was asked for, and whether no beacon node serves one. */
  readonly blobReads: bigint[] = [];
  blobDown = false;
  /** The heights of the blocks the challenger read whole, in the order it read them. */
  readonly blocksRead: number[] = [];
  /** What the challenger read of the EVM chain, by the function, the address of the log or the block read, in order. */
  readonly evmReads: string[] = [];
  /** The challenger's sends to Bitcoin, and its reads of an operator's circuit entries, in order. */
  readonly order: string[] = [];
  /** Options the challenger is started with beside the world's own. */
  readonly options: Partial<ChallengerOptions>;
  client: Challenger;

  constructor(figures: Figures = PUBLIC, plan: ChallengerPlan = {}, coins = 8, start: Start = {}, options: Partial<ChallengerOptions> = {}) {
    fake.world = this;
    folders.push(this.folder);
    this.figures = figures;
    this.options = options;
    const coin = (name: string, script: string, sats: bigint) => ({ txid: bytesToHex(secretKey(name)), vout: 0, script, sats });
    this.node = new FakeNode([
      { txid: FUNDING, vout: 0, script: '50', sats: UNIT + 3n * TICKET + FEE },
      ...Array.from({ length: coins }, (_, i) => coin(`challenger ${i}`, bytesToHex(this.wallet.script), 100_000n)),
    ]);
    this.#keep(DEPOSIT_TX);
    if (start.deposit !== 'unsent') this.node.mine([this.sent(DEPOSIT)]);
    this.headers = new FakeHeaders(this.node);
    this.portal = new FakePortal(this);
    if (start.minted === false) Object.assign(this.portal, { status: NONE, requestState: REQUEST_OPEN });
    const operators = [0, 1, 2].map((i): OperatorTxs => {
      // The claim spends the operator's ticket into its connector and a proof coin.
      const claim = this.#keep(makeTx([`${DEPOSIT}:${2 + i}`], [{ script: '53', sats: 1_000n }, { script: '54', sats: TICKET - 1_000n - FEE }]));
      // The quick payout spends the claim's connector with the deposit.
      const payout = this.#keep(makeTx([`${DEPOSIT}:0`, `${claim}:0`], [{ script: '55', sats: UNIT }]));
      this.claims.push(claim);
      this.payouts.push(payout);
      // A proof and a slow payout that are never sent.
      const never = { txid: bytesToHex(secretKey(`never ${i}`)) };
      return { ticketVout: 2 + i, claim: { txid: claim }, quickPayout: { txid: payout }, proof: never, slowPayout: never };
    });
    this.signed = {
      requestId: REQUEST,
      epoch: EPOCH,
      operators: [0, 1, 2],
      set: { depositTxid: DEPOSIT, operators },
      signatures: Array.from({ length: 9 }, () => new Uint8Array(64)),
      record: { id: REQUEST, record: recordOf(DEPOSIT, 'aa'), signatures: new Uint8Array(9 * 64) },
      // The root the epoch ended on holds the record.
      proof: [],
    };
    this.signedBy.set(REQUEST, this.signed);
    this.records = [{ epoch: EPOCH, batchStart: 1, batchCount: 9 }];
    if (start.completed !== false) this.complete();
    this.view = {
      addresses: { challengeSet: ADDRESS(5), circuitCheck: ADDRESS(6) },
      roster: { operatorsPerRequest: 3, operator: async (i: number) => ({ script: new Uint8Array(), key: new Uint8Array(), account: ADDRESS(100 + i) }) },
      params: { ...figures, secondWaitBlocks: figures.firstWaitBlocks, challengeBurnSats: BURN, coinSats: 1_000n, depositUnitSats: UNIT },
    };
    writeFileSync(join(this.folder, 'plan.json'), JSON.stringify(plan));
    this.client = this.start();
  }

  /** A transaction the node can be sent and blocks can hold, by its ID. */
  #keep(tx: { txid: string; raw: Uint8Array }): string {
    this.#raws.set(tx.txid, tx.raw);
    return tx.txid;
  }

  readonly #raws = new Map<string, Uint8Array>();

  /** The epoch that signed for the deposit completes, on its committee's word. */
  complete(): void {
    this.records[0]!.completed = { end: EPOCH_END, root: `0x${'aa'.repeat(32)}` };
  }

  /** The signed set of a request, as the challenger reads it from the chain: with the signatures the portal logged, where it worked the deposit out. */
  read(id: bigint): Signed {
    this.loads.push(id);
    const signed = id === REQUEST && this.checked ? this.checked : this.signedBy.get(id);
    if (!signed) throw new Error(`Request ${id} cannot be read`);
    return signed;
  }

  /** A set the challenger can read for request `id`, of deposit `depositTxid`, whose operators' transactions are never sent. */
  readable(id: bigint, depositTxid: string): void {
    const never = (name: string): { txid: string } => ({ txid: bytesToHex(secretKey(`${name} of request ${id}`)) });
    const operators = [0, 1, 2].map((i) => ({ ticketVout: 2 + i, claim: never(`claim ${i}`), quickPayout: never(`quick ${i}`), proof: never(`proof ${i}`), slowPayout: never(`slow ${i}`) }));
    this.signedBy.set(id, { ...this.signed, requestId: id, set: { depositTxid, operators }, record: { id, record: recordOf(depositTxid, 'aa'), signatures: new Uint8Array(9 * 64) } });
  }

  /** The entries of an operator's commit. */
  entriesOf(operator: string): Uint8Array[] {
    this.order.push(`entries ${operator}`);
    if (operator === this.unreadable) throw new Error(`The entries of ${operator} cannot be read`);
    return [new Uint8Array(64)];
  }

  /** The operators report where their circuits' copies are, and the challenger holds each copy's tables. */
  holdCircuits(): void {
    this.held = true;
    for (let i = 0; i < 3; i++) writeFileSync(join(this.folder, `${ADDRESS(100 + i)}-0-0.bin`), '');
  }

  /**
   * The node as the challenger calls it. A block read whole comes with each transaction's bytes and
   * size, the coins each spends, and its parent, as Bitcoin Core gives them, and its height is noted.
   * A coin of a block comes with its confirmations and the block they count to.
   */
  #rpc(): BitcoinRpc {
    const call = async (method: string, params: unknown[] = []): Promise<unknown> => {
      if (method === 'sendrawtransaction') this.order.push('send');
      const answer = await this.node.rpc.call(method, params);
      if (method === 'gettxout' && params[2] === false && answer !== null) {
        const height = this.node.heightOf(String(params[0]));
        return { ...(answer as object), bestblock: this.node.blocks.at(-1)!.hash, confirmations: height === undefined ? 0 : this.node.height - height + 1 };
      }
      if (method !== 'getblock' || params[1] !== 2) return answer;
      const height = this.node.blocks.findIndex((block) => block.hash === params[0]);
      this.blocksRead.push(height);
      const { tx } = answer as { tx: { txid: string }[] };
      const spent = (txid: string): { txid: string; vout: number }[] =>
        (this.node.seen.get(txid)?.inputs ?? []).map((coin) => ({ txid: coin.split(':')[0]!, vout: Number(coin.split(':')[1]) }));
      return {
        tx: tx.map((each) => ({ ...each, hex: this.node.seen.get(each.txid)?.raw, vsize: this.node.seen.get(each.txid)?.vsize, vin: spent(each.txid) })),
        ...(height > 0 ? { previousblockhash: this.node.blocks[height - 1]!.hash } : {}),
      };
    };
    return { call } as unknown as BitcoinRpc;
  }

  /** A challenger with the world's folder, which keeps what one started before it left there. */
  start(): Challenger {
    const portal = this.portal;
    const log: ClientLog = (event, details) => void this.events.push({ ...details, event });
    const read = <T>(what: string, answer: () => Promise<T>): Promise<T> => {
      this.evmReads.push(what);
      return answer();
    };
    const minted = (depositTxid: string, id: bigint): unknown => ({ data: { eventName: 'Minted', args: { depositTxid: inputOrder(depositTxid), id } }, topics: [] });
    const reported = (operator: Hex): unknown => ({ data: { eventName: 'PlacesReported', args: { operator, number: 0n, places: '0x' } }, topics: [] });
    const evm = {
      chain: { id: 1 },
      publicClient: {
        getBlock: (which?: { blockTag?: string }) => read(which?.blockTag ? `getBlock ${which.blockTag}` : 'getBlock', () => portal.publicClient.getBlock(which)),
        getBlockNumber: () => read('getBlockNumber', async () => 0n),
        readContract: (call: Call) => read(call.functionName, () => portal.publicClient.readContract(call)),
      },
      logs: (address: string) =>
        read(`logs ${address}`, async () => {
          if (address === ADDRESS(6)) return this.held ? [0, 1, 2].map((i) => reported(ADDRESS(100 + i))) : [];
          if (address !== ADDRESS(1)) return [];
          return [...this.otherMints.map((m) => minted(m.depositTxid, m.id)), ...(portal.status === NONE ? [] : [minted(DEPOSIT, REQUEST)])];
        }),
    };
    const ceremony = {
      requests: () => read('requests', async () => []),
      epochRecords: () => read('epochRecords', async () => this.records),
      batchBlob: (epoch: bigint) =>
        read('batchBlob', async () => {
          this.blobReads.push(epoch);
          if (this.blobDown) throw new Error('No beacon node serves the blob');
          return new Uint8Array();
        }),
      transactions: ADDRESS(5),
    };
    return new Challenger({
      evm,
      ceremony,
      portal: ADDRESS(1),
      circuitCheck: ADDRESS(6),
      bitcoin: this.#rpc(),
      network: REGTEST,
      account: { address: CHALLENGER },
      secret: secretKey('challenger'),
      feeRate: 1,
      tools: { statement: { inputsOf: async () => [] } },
      celestia: {},
      folder: this.folder,
      planPath: join(this.folder, 'plan.json'),
      ...this.options,
      log,
    } as unknown as ChallengerOptions);
  }

  /** A transaction with a deposit's shape that names request `id`, from a coin of its sender's own. It is not a deposit of the bridge. */
  lookalike(id: bigint): string {
    const coin = bytesToHex(secretKey(`lookalike ${id}`));
    this.node.coins.set(`${coin}:0`, { script: '50', sats: UNIT + 3n * TICKET + FEE });
    return this.#keep(makeTx([`${coin}:0`], depositOutputs(id)));
  }

  /** A deposit of request `id`, from a coin of its depositor's own, with a set the challenger can read. */
  anotherDeposit(id: bigint): string {
    const txid = this.lookalike(id);
    this.readable(id, txid);
    return txid;
  }

  /** A transaction that spends one output of another, such as a ticket. */
  spendOf(txid: string, vout: number): string {
    return this.#keep(makeTx([`${txid}:${vout}`], [{ script: '59', sats: TICKET - FEE }]));
  }

  /** The proof transaction of the operator at `place`, which spends the proof coin of its claim, as the deposit's signed set names it from here on. */
  proofOf(place: number): string {
    const proof = this.#keep(makeTx([`${this.claims[place]}:1`], [{ script: '5a', sats: 1_000n }]));
    this.signed.set.operators[place]!.proof = { txid: proof };
    return proof;
  }

  /**
   * The challenge of the claim at `place`, spending its connector and a coin of the challenger's, with
   * the data output that names the payee: the burn and the fee are what it leaves out.
   */
  challengeOf(place: number, fee: FeeSource, payee?: Uint8Array): { txid: string; raw: Uint8Array; vsize: number } {
    const tx = makeTx([`${this.claims[place]}:0`, `${fee.coin.txid}:${fee.coin.vout}`], [
      { script: '56', sats: 1_000n },
      ...(payee ? [{ script: `6a14${bytesToHex(payee)}`, sats: 0n }] : []),
      { script: bytesToHex(fee.changeScript), sats: fee.coin.amountSats - BURN - fee.feeSats },
    ]);
    this.challenges[place] = this.#keep(tx);
    if (fee.feeSats > 0n) this.challengeFees.push({ place, feeSats: fee.feeSats, vsize: tx.vsize });
    return tx;
  }

  /** The fee rate of each challenge of the claim at `place` the challenger built, in satoshis per vbyte. */
  challengeRates(place: number): number[] {
    return this.challengeFees.filter((c) => c.place === place).map((c) => Number(c.feeSats) / c.vsize);
  }

  /** The timeout of the challenged claim at `place`, which spends a proof coin of the claim. */
  timeoutOf(place: number, fee: FeeSource): { txid: string; raw: Uint8Array; vsize: number } {
    const tx = makeTx([`${this.claims[place]}:1`, `${fee.coin.txid}:${fee.coin.vout}`], [{ script: bytesToHex(fee.changeScript), sats: fee.coin.amountSats - fee.feeSats }]);
    this.#keep(tx);
    return tx;
  }

  /** The cancel of the claim at `place`, which spends the connector of its proof. */
  cancelOf(place: number, fee: FeeSource): { txid: string; raw: Uint8Array; vsize: number } {
    const proof = this.signed.set.operators[place]!.proof.txid;
    const tx = makeTx([`${proof}:0`, `${fee.coin.txid}:${fee.coin.vout}`], [{ script: bytesToHex(fee.changeScript), sats: 1_000n + fee.coin.amountSats - fee.feeSats }]);
    this.#keep(tx);
    return tx;
  }

  /** A challenge of the claim at `place` by another party, from a coin of its own, sent to the node. It names no payee of the challenger's. */
  otherChallenge(place: number): string {
    const coin = bytesToHex(secretKey(`another challenger ${place}`));
    this.node.coins.set(`${coin}:0`, { script: '58', sats: 20_000n });
    const tx = makeTx([`${this.claims[place]}:0`, `${coin}:0`], [{ script: '57', sats: 1_000n }]);
    this.node.accept(tx.raw);
    return tx.txid;
  }

  /** Sends a transaction of the world's, such as a claim or a payout, to the node. */
  sent(txid: string): string {
    this.node.accept(this.#raws.get(txid)!);
    return txid;
  }

  /** The IDs of the transactions with a deposit's shape that the challenger's scan keeps in its file. */
  scanned(): string[] {
    return (JSON.parse(readFileSync(join(this.folder, 'claim-scan.json'), 'utf8')) as { deposits: [string, unknown][] }).deposits.map(([txid]) => txid);
  }

  names(): string[] {
    return this.events.map((e) => e.event);
  }

  /** What the challenger reported, but for the steps that failed, which it reports at every look they fail at. */
  done(): string[] {
    return this.names().filter((name) => !name.endsWith('-failed'));
  }

  of(name: string): Event[] {
    return this.events.filter((e) => e.event === name);
  }

  /** Looks until the challenger has nothing more to do at this block, but for steps that fail at every look. */
  async settle(): Promise<void> {
    const progress = (): number => this.events.filter((e) => !e.event.endsWith('-failed')).length + this.portal.calls.length + this.node.mempool.size;
    for (let before = -1, looks = 0; before !== progress(); looks++) {
      if (looks === MAX_LOOKS) throw new Error(`The challenger was still busy after ${MAX_LOOKS} looks at one block`);
      before = progress();
      await this.client.look();
    }
  }

  /** A block with these of the world's transactions and everything the challenger sent, and then what the challenger does. */
  async block(txids: string[] = []): Promise<void> {
    // The stand-ins answer at once, so a test that waits for something that never comes would never
    // give the test runner's timer a turn.
    if (this.node.height >= MAX_HEIGHT) throw new Error(`Still waiting at block ${MAX_HEIGHT}`);
    for (const txid of txids) if (!this.node.mempool.has(txid)) this.sent(txid);
    this.node.mine([...this.node.mempool.keys()]);
    await this.settle();
  }

  async blocks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) await this.block();
  }
}

describe('the challenger, with the claims on a deposit', { timeout: 120_000 }, () => {
  it("follows no deposit that was minted on a record of another transaction than its request's", async () => {
    const world = new World();
    world.signed.set.depositTxid = bytesToHex(secretKey('another deposit'));
    await world.block([world.claims[1]!]);
    await world.blocks(10);
    // The transaction on Bitcoin has a deposit's shape and a ticket spent, and is not the request's deposit either.
    expect(world.names()).toEqual(['deposit of a false record', 'not-a-deposit']);
    expect(world.portal.calls).toEqual([]);
  });

  it('shows a claim the portal holds no match for once it has its confirmations, and then challenges it', async () => {
    const world = new World();
    await world.block([world.claims[1]!]);
    await world.blocks(4);
    expect(world.names()).not.toContain('claim-shown');
    expect(world.portal.calls).toEqual([]);
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    expect(world.portal.claimed).toBe(0b010);
    expect(world.node.mempool.has(String(world.of('claim-challenged')[0]!.challenge))).toBe(true);
  });

  it("waits while a reservation of the claim's operator holds the deposit, and challenges once it has run out", async () => {
    const world = new World();
    world.portal.hold = { held: true, last: false, place: 1, withdrawal: 7n };
    await world.block([world.claims[1]!]);
    world.portal.reservationEnd = BigInt(world.node.height) + 20n;
    await world.blocks(30);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown']);
    world.portal.abandoned = true;
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
  });

  it('challenges at half the first wait, though that reservation is still live, and at once where the plan says early', async () => {
    for (const early of [false, true]) {
      const world = new World(PUBLIC, early ? { early: [`${DEPOSIT}/1`] } : {});
      world.portal.hold = { held: true, last: false, place: 1, withdrawal: 7n };
      await world.block([world.claims[1]!]);
      const claimedAt = world.node.height;
      world.portal.reservationEnd = BigInt(claimedAt) + 20n;
      while (world.of('claim-challenged').length === 0) await world.block();
      expect(world.node.height - claimedAt, early ? 'early' : 'not early').toBe(early ? PUBLIC.minConfirmations - 1 : PUBLIC.firstWaitBlocks / 2);
      expect(world.of('claim-shown'), early ? 'early' : 'not early').toHaveLength(1);
    }
  });

  it('does not wait for a reservation that cannot run out before half the first wait', async () => {
    const world = new World();
    world.portal.hold = { held: true, last: false, place: 1, withdrawal: 7n };
    await world.block([world.claims[1]!]);
    const claimedAt = world.node.height;
    world.portal.reservationEnd = BigInt(claimedAt + PUBLIC.firstWaitBlocks / 2);
    while (world.of('claim-challenged').length === 0) await world.block();
    expect(world.node.height - claimedAt).toBe(PUBLIC.minConfirmations - 1);
  });

  it('leaves alone a claim whose operator holds the deposit for a withdrawal it paid, before or after it shows the claim', async () => {
    for (const matchedAt of [0, 7]) {
      const world = new World();
      world.portal.hold = { held: true, last: matchedAt === 0, place: 1, withdrawal: 7n };
      await world.block([world.claims[1]!]);
      world.portal.reservationEnd = BigInt(world.node.height) + 20n;
      await world.blocks(matchedAt);
      world.portal.hold = { held: true, last: true, place: 1, withdrawal: 7n };
      await world.blocks(200);
      expect(world.of('claim-matched'), `matched after ${matchedAt} blocks`).toHaveLength(1);
      expect(world.of('claim-challenged'), `matched after ${matchedAt} blocks`).toEqual([]);
    }
  });

  it('challenges such a claim where its plan says to, and is paid nothing once it has failed', async () => {
    const world = new World(SHORT, { wrong: [`${DEPOSIT}/1`] });
    world.portal.hold = { held: true, last: true, place: 1, withdrawal: 7n };
    world.portal.paid = 0b010;
    await world.block([world.claims[1]!]);
    while (world.of('failure-proven').length === 0) await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', 'claim-timed-out', 'failure-proven']);
    expect(world.of('failure-proven').map((e) => e.paid)).toEqual(['0']);
    expect(world.portal.balance).toBe(0n);
  });

  it('challenges no claim whose match became final between its two reads of the hold', async () => {
    const world = new World();
    world.portal.hold = { held: true, last: false, place: 1, withdrawal: 7n };
    await world.block([world.claims[1]!]);
    world.portal.reservationEnd = BigInt(world.node.height) + 20n;
    await world.blocks(5);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown']);
    // The payment is proven, and the match made final, right after the challenger's first read.
    world.portal.afterHoldRead = () => {
      world.portal.hold = { held: true, last: true, place: 1, withdrawal: 7n };
      world.portal.afterHoldRead = undefined;
    };
    await world.blocks(3);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-matched']);
  });

  it('proves a payout at once, and neither shows nor challenges a claim made once the spend is in a block', async () => {
    // The other claim enters the payout's own block, or the next.
    for (const offset of [0, 1]) {
      const where = `the other claim ${offset} blocks after the payout`;
      const world = new World();
      world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
      await world.block([world.claims[0]!]);
      await world.blocks(10);
      await world.block(offset === 0 ? [world.payouts[0]!, world.claims[2]!] : [world.payouts[0]!]);
      const paidAt = world.node.height;
      if (offset === 1) await world.block([world.claims[2]!]);
      while (world.portal.status === MINTED) await world.block();
      expect(world.node.height - paidAt, where).toBe(PUBLIC.minConfirmations - 1);
      await world.blocks(20);
      expect(world.portal.calls, where).toEqual(['proveSpend']);
      expect(world.names(), where).toEqual(['deposit-watched', 'claim-matched', 'spend-proven']);
      expect(world.portal.freed, where).toBe(0b110);
    }
  });

  it('shows a claim it challenged before it proves the spend, and waits a few blocks for that', async () => {
    for (const shows of [true, false]) {
      const where = shows ? 'shown once the portal takes it' : 'never shown';
      const world = new World();
      world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
      await world.block([world.claims[0]!]);
      // The portal refuses the challenger's notices until half the first wait, so the claim is challenged unshown.
      world.portal.refusing.add('showClaim');
      await world.block([world.claims[1]!]);
      const claimedAt = world.node.height;
      while (world.of('claim-challenged').length === 0) await world.block();
      expect(world.portal.claimed, where).toBe(0);
      expect(world.node.height - claimedAt, where).toBe(PUBLIC.firstWaitBlocks / 2);
      await world.block([world.payouts[0]!]);
      const paidAt = world.node.height;
      await world.blocks(PUBLIC.minConfirmations + 2);
      expect(world.portal.calls, where).toEqual([]);
      if (shows) world.portal.refusing.clear();
      while (world.portal.status === MINTED) await world.block();
      if (shows) {
        expect(world.portal.calls.slice(0, 2), where).toEqual(['showClaim', 'proveSpend']);
        expect(world.portal.claimed, where).toBe(0b010);
        continue;
      }
      // Not shown as long again as a claim takes to be shown: the spend is not held up any longer.
      expect(world.portal.calls, where).toEqual(['proveSpend']);
      expect(world.node.height - claimedAt, where).toBeGreaterThanOrEqual(2 * PUBLIC.minConfirmations);
      expect(world.node.height - paidAt, where).toBeLessThan(PUBLIC.firstWaitBlocks);
      await world.block();
      expect(world.names(), where).toContain('claim-share-freed');
    }
  });

  it('takes the spend another proved, and leaves a claim it had not shown by then alone', async () => {
    const world = new World();
    world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
    await world.block([world.claims[0]!]);
    await world.block([world.payouts[0]!, world.claims[2]!]);
    await world.blocks(3);
    expect(world.portal.calls).toEqual([]);
    // Someone else proves the spend first.
    Object.assign(world.portal, { status: SPENT, payer: 0, freed: 0b110 });
    await world.blocks(300);
    expect(world.names()).toEqual(['deposit-watched', 'claim-matched', 'spend-proven-by-another']);
    expect(world.portal.calls).toEqual([]);
  });

  it('follows a claim another party challenged first, who may be its own operator, and times it out', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    // The claiming operator challenges its own claim before the challenger can, naming itself.
    await world.block([world.otherChallenge(1)]);
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged-by-another', 'claim-shown']);
    while (world.of('claim-timed-out').length === 0) await world.block();
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged-by-another', 'claim-shown', 'claim-timed-out', 'claim-stopped']);
    // The challenger paid for no challenge of its own, and proves no failure that pays another.
    expect(world.of('claim-challenged')).toEqual([]);
    expect(world.portal.calls).toEqual(['showClaim']);
  });

  it('gives a coin back to the look when a send fails, so the next claim still gets one', async () => {
    const world = new World(PUBLIC, {}, 1);
    await world.block([world.claims[1]!, world.claims[2]!]);
    await world.blocks(4);
    // The connection breaks before the node takes the first challenge.
    world.node.breaks = 'before';
    await world.block();
    expect(world.of('claim-step-failed')[0]!.place).toBe(1);
    expect(world.of('claim-challenged').map((e) => e.place)).toEqual([2]);
    // The first claim's challenge is not in the mempool, and goes out again once the other challenge's change is confirmed.
    await world.block();
    expect(world.of('claim-challenged-again').map((e) => e.place)).toEqual([1]);
  });

  it('looks for a challenge whose send broke after the node took it, and sends no other', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    // The connection breaks after the node takes the challenge.
    world.node.breaks = 'after';
    await world.block();
    expect(world.of('claim-step-failed')).toHaveLength(1);
    expect(world.node.mempool.has(world.challenges[1]!)).toBe(true);
    while (world.of('failure-proven').length === 0) await world.block();
    // The failure is proven with the challenge the node took, and no other was ever built.
    expect(world.of('claim-challenged-again')).toEqual([]);
    expect(world.challengeRates(1)).toEqual([1]);
    expect(world.portal.balance).toBe(SHARE);
  });

  it('times a challenged claim out, proves it failed and is paid the share', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    while (world.of('failure-proven').length === 0) await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', 'claim-timed-out', 'failure-proven']);
    expect(world.portal.balance).toBe(SHARE);
    expect(world.portal.failed).toBe(0b010);
  });

  it('closes a claim whose failure someone else proved, which paid this challenger as its challenge names', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    while (world.of('claim-timed-out').length === 0) await world.block();
    world.portal.failed = 0b010;
    while (!world.names().includes('failure-proven-by-another')) await world.block();
    await world.blocks(10);
    expect(world.portal.calls).toEqual(['showClaim']);
  });

  it('wins nothing for a challenge mined after the deposit was spent, and stops there', async () => {
    const world = new World(SHORT);
    world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
    await world.block([world.claims[0]!, world.claims[1]!]);
    await world.blocks(1);
    const challenge = String(world.of('claim-challenged')[0]!.challenge);
    // The payout is mined before the challenge, which waits a block longer.
    world.sent(world.payouts[0]!);
    world.node.mine([world.payouts[0]!]);
    await world.block([challenge]);
    while (!world.names().includes('challenge-after-spend')) await world.block();
    await world.blocks(SHORT.firstWaitBlocks + SHORT.proofDeadlineBlocks);
    // Closed once the spend was proven, before it paid for a timeout.
    expect(world.of('claim-timed-out')).toEqual([]);
    expect(world.portal.calls).toEqual(['showClaim', 'proveSpend']);
    expect(world.portal.balance).toBe(0n);
  });

  it('closes a claim whose own payout took the deposit before its challenge was mined', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    const challenge = String(world.of('claim-challenged')[0]!.challenge);
    // A miner takes the claim's payout instead of the challenge.
    world.node.mempool.delete(challenge);
    world.sent(world.payouts[1]!);
    await world.block();
    await world.blocks(SHORT.minConfirmations + 2);
    expect(world.portal.status).toBe(STOLEN);
    expect(world.names().filter((n) => ['challenge-never-mined', 'claim-paid-out'].includes(n))).toHaveLength(1);
    const before = world.events.length;
    await world.blocks(SHORT.firstWaitBlocks + SHORT.proofDeadlineBlocks);
    expect(world.events).toHaveLength(before);
  });

  it('challenges a claim it saw past half the first wait at once, and shows it after, unless another proved the spend meanwhile', async () => {
    for (const proven of [false, true]) {
      const world = new World(PUBLIC);
      world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
      await world.block([world.claims[0]!]);
      // The challenger is away while operator 1's claim gets past half the first wait.
      world.sent(world.claims[1]!);
      world.node.mine([world.claims[1]!]);
      for (let i = 0; i < PUBLIC.firstWaitBlocks / 2; i++) world.node.mine([]);
      if (proven) {
        world.sent(world.payouts[0]!);
        world.node.mine([world.payouts[0]!]);
        for (let i = 0; i < PUBLIC.minConfirmations; i++) world.node.mine([]);
        Object.assign(world.portal, { status: SPENT, payer: 0, freed: 0b110 });
      }
      await world.settle();
      const where = proven ? 'spend proven' : 'not proven';
      if (proven) {
        // The claim can pay nothing, and the portal freed its share: a challenge would win nothing.
        expect(world.names(), where).toEqual(['deposit-watched', 'claim-matched', 'spend-proven-by-another']);
        continue;
      }
      // The notice waits for the EVM chain to take it, and the challenge does not wait for the notice.
      expect(world.names(), where).toEqual(['deposit-watched', 'claim-matched', 'claim-challenged', 'claim-shown']);
      expect(world.portal.claimed, where).toBe(0b010);
    }
  });
});

describe('the challenger, keeping a claim challenged until a block holds the challenge', { timeout: 120_000 }, () => {
  it('sends its challenge again when it left the mempool after the proof was posted, so the quick payout is never mined', async () => {
    for (const answer of ['alarm', 'cancel'] as const) {
      const world = new World(SHORT);
      if (answer === 'cancel') {
        // The challenger holds the circuit's tables, and the proof gives up the cancel's secret.
        world.holdCircuits();
        world.outcome = { result: 'invalid', secret: new Uint8Array(32) };
      }
      const proof = world.proofOf(1);
      await world.block([world.claims[1]!]);
      const claimedAt = world.node.height;
      // The operator posts its proof at once, before the claim is challenged.
      await world.block([proof]);
      expect(world.done(), answer).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', ...(answer === 'cancel' ? ['claim-cancelled'] : [])]);
      if (answer === 'alarm') expect(world.names(), answer).toContain('evaluation-failed');
      // The operator outbids the challenge with a copy of its own, and then spends that copy's coin elsewhere: no challenge waits anywhere.
      world.node.mempool.delete(String(world.of('claim-challenged')[0]!.challenge));
      while (world.node.height < claimedAt + SHORT.firstWaitBlocks) await world.block();
      // The quick payout comes due, and its operator sends it.
      try {
        world.sent(world.payouts[1]!);
      } catch {
        // A block has spent its connector.
      }
      await world.blocks(SHORT.minConfirmations + 1);
      expect(world.node.heightOf(world.payouts[1]!), answer).toBeUndefined();
      expect(world.portal.status, answer).toBe(MINTED);
      expect(world.of('claim-challenged-again'), answer).toHaveLength(1);
      if (answer === 'alarm') continue;
      // The challenge sent again and the cancel prove the claim failed.
      while (world.of('failure-proven').length === 0) await world.block();
      expect(world.portal.balance, answer).toBe(SHARE);
    }
  });

  it("challenges a claim itself when another party's challenge of it left its block after the claim was cancelled", async () => {
    const world = new World(SHORT);
    world.holdCircuits();
    world.outcome = { result: 'invalid', secret: new Uint8Array(32) };
    const proof = world.proofOf(1);
    await world.block([world.claims[1]!]);
    const claimedAt = world.node.height;
    // Another party challenges the claim, and the operator answers with a proof the challenger cancels.
    const other = world.otherChallenge(1);
    await world.block([proof]);
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged-by-another', 'claim-shown', 'claim-cancelled', 'claim-stopped']);
    // The blocks with that challenge and the cancel are replaced by blocks with the proof and the cancel alone.
    const cancel = String(world.of('claim-cancelled')[0]!.cancel);
    world.node.reorg(2, [[proof], [cancel]]);
    world.node.mempool.delete(other);
    await world.settle();
    expect(world.names().slice(-2)).toEqual(['challenge-left-its-block', 'claim-challenged']);
    while (world.node.height < claimedAt + SHORT.firstWaitBlocks) await world.block();
    expect(() => world.sent(world.payouts[1]!)).toThrow('bad-txns-inputs-missingorspent');
    // Its own challenge and the cancel prove the claim failed.
    while (world.of('failure-proven').length === 0) await world.block();
    expect(world.portal.balance).toBe(SHARE);
  });

  it('pays twice the fee rate for each challenge of a claim that left the mempool unmined, up to its cap', async () => {
    const world = new World(SHORT, {}, 8, {}, { challengeFeeRateCap: 5 });
    await world.block([world.claims[1]!]);
    const claimedAt = world.node.height;
    await world.block();
    // Before each block the operator outbids the challenge with a copy of its own and then spends that copy's coin elsewhere.
    for (let i = 0; i < 4; i++) {
      world.node.mempool.delete(world.challenges[1]!);
      await world.block();
    }
    // Twice the rate each time until `CAP_BLOCKS_LEFT` blocks of the claim's first wait are left, and the cap from then on.
    expect(world.challengeRates(1)).toEqual([1, 2, 5, 5, 5]);
    expect(world.of('claim-challenged-again').map((e) => e.feeRate)).toEqual([2, 5, 5, 5]);
    // The last one stays, and the quick payout is never mined.
    await world.block();
    expect(world.node.height).toBe(claimedAt + SHORT.firstWaitBlocks);
    expect(() => world.sent(world.payouts[1]!)).toThrow('bad-txns-inputs-missingorspent');
  });

  it('sends a challenge that waits through a block unmined again on the same coin at twice the rate, once a block, until a block takes it', async () => {
    const world = new World(PUBLIC);
    await world.block([world.claims[1]!]);
    await world.blocks(PUBLIC.minConfirmations - 1);
    const first = world.challenges[1]!;
    expect(world.node.mempool.has(first)).toBe(true);
    // Two blocks leave the challenge out, and the challenger looks several times at each.
    for (let i = 0; i < 2; i++) {
      world.node.mine([]);
      for (let looks = 0; looks < 3; looks++) await world.client.look();
    }
    expect(world.challengeRates(1)).toEqual([1, 2, 4]);
    expect(world.of('challenge-raised').map((e) => e.feeRate)).toEqual([2, 4]);
    // Each spends what the first spent, the claim's connector and the same coin, so it took the place of the one before.
    const raised = world.challenges[1]!;
    expect(world.node.seen.get(raised)!.inputs).toEqual(world.node.seen.get(first)!.inputs);
    expect([...world.node.mempool.keys()]).toEqual([raised]);
    // Once a block holds it, it is raised no more.
    await world.block();
    await world.blocks(2);
    expect(world.node.heightOf(raised)).toBeDefined();
    expect(world.challengeRates(1)).toEqual([1, 2, 4]);
  });

  it('pays its cap for a challenge once the first wait is nearly over, raising one that waits there at once, so a block takes it before the quick payout can', async () => {
    for (const challenger of ['in time', 'late'] as const) {
      const world = new World(SHORT, {}, 8, {}, { challengeFeeRateCap: 50 });
      world.sent(world.claims[1]!);
      world.node.mine([world.claims[1]!]);
      const claimedAt = world.node.height;
      // No block takes a challenge of the claim until `CAP_BLOCKS_LEFT` blocks of its first wait are left, and the late challenger looks only then.
      while (world.node.height < claimedAt + SHORT.firstWaitBlocks - CAP_BLOCKS_LEFT) {
        world.node.mine([]);
        if (challenger === 'in time') await world.settle();
      }
      if (challenger === 'late') await world.settle();
      // In time, it doubled the rate at each block, and goes to the cap with the last; late, its first challenge pays the cap.
      expect(world.challengeRates(1), challenger).toEqual(challenger === 'in time' ? [1, 2, 50] : [50]);
      await world.block();
      expect(() => world.sent(world.payouts[1]!), challenger).toThrow('bad-txns-inputs-missingorspent');
    }
  });

  it('keeps its claims up between two slow mints, and sends a challenge the operator took out meanwhile again before the second', async () => {
    for (const waited of [KEEP_UP_EVERY_MS - 1, KEEP_UP_EVERY_MS]) {
      const where = `${waited} ms into the look`;
      const world = new World(PUBLIC);
      // Two deposits nobody has minted are mined with the claim, which is challenged.
      await world.block([world.anotherDeposit(7n), world.anotherDeposit(8n), world.claims[1]!]);
      await world.blocks(PUBLIC.minConfirmations - 1);
      const challenge = world.challenges[1]!;
      expect(world.node.mempool.has(challenge), where).toBe(true);
      // Both come within a day of their deadline, so one look mints them. Right after the first mint,
      // a while into the look, the operator takes the challenge out of the mempool.
      world.now = DEADLINE - MINT_LEAD_SEC;
      let clock = 0;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      world.portal.afterCall = (functionName) => {
        if (functionName !== 'mint' || world.portal.otherMinted.size !== 1) return;
        world.node.mempool.delete(challenge);
        clock += waited;
      };
      try {
        await world.client.look();
      } finally {
        now.mockRestore();
      }
      const steps = world.names().filter((name) => name === 'deposit-minted' || name === 'claim-challenged-again');
      if (waited < KEEP_UP_EVERY_MS) {
        // Too soon to keep up again in this look: the next one sends it.
        expect(steps, where).toEqual(['deposit-minted', 'deposit-minted']);
        expect(world.node.mempool.size, where).toBe(0);
        await world.client.look();
        expect(world.of('claim-challenged-again'), where).toHaveLength(1);
        continue;
      }
      expect(steps, where).toEqual(['deposit-minted', 'claim-challenged-again', 'deposit-minted']);
      expect(world.node.mempool.has(world.challenges[1]!), where).toBe(true);
    }
  });

  it('marks a claim lost, and sends nothing more for it, when its challenge left the mempool and a block has spent the deposit', async () => {
    const world = new World(SHORT);
    world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
    await world.block([world.claims[0]!, world.claims[1]!]);
    await world.block();
    const challenge = String(world.of('claim-challenged')[0]!.challenge);
    // The challenge leaves the mempool, and the payout of operator 0, which the portal allows, takes the deposit.
    world.node.mempool.delete(challenge);
    await world.block([world.payouts[0]!]);
    expect(world.of('challenge-never-mined')).toEqual([expect.objectContaining({ place: 1, challenge })]);
    await world.blocks(SHORT.firstWaitBlocks + SHORT.proofDeadlineBlocks);
    expect(world.of('claim-challenged-again')).toEqual([]);
    expect(world.of('claim-timed-out')).toEqual([]);
    expect(world.node.mempool.size).toBe(0);
    expect(world.portal.status).toBe(SPENT);
  });

  it('knows its own challenge in a block by the address it names, after a restart and after a reorganization took the claim', async () => {
    for (const how of ['restart', 'reorganization'] as const) {
      const world = new World(SHORT);
      await world.block([world.claims[1]!]);
      await world.block();
      const challenge = String(world.of('claim-challenged')[0]!.challenge);
      await world.block();
      expect(world.node.heightOf(challenge), how).toBeDefined();
      if (how === 'restart') {
        world.client = world.start();
        await world.settle();
      } else {
        // The claim's block and the two after it are replaced, and the claim and its challenge are mined again together.
        world.node.reorg(3, [[], [], []]);
        await world.block();
        expect(world.names(), how).toContain('claim-left-its-block');
      }
      expect(world.of('claim-challenge-found'), how).toEqual([expect.objectContaining({ place: 1, challenge })]);
      expect(world.of('claim-challenged-by-another'), how).toEqual([]);
      while (world.of('failure-proven').length === 0) await world.block();
      expect(world.portal.balance, how).toBe(SHARE);
    }
  });
});

describe('the challenger, with what a reorganization or a waiting transaction leaves of a claim', { timeout: 120_000 }, () => {
  it('forgets a claim a reorganization took out of its block, and challenges it again once it is back in one', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    // The claim's block and the one after it are replaced, and neither the claim nor its challenge is mined or waits any more.
    world.node.reorg(2, [[], []]);
    world.node.mempool.clear();
    await world.settle();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', 'claim-left-its-block']);
    // Nothing is sent for a claim that is not there, however long it stays away.
    await world.blocks(SHORT.firstWaitBlocks + SHORT.proofDeadlineBlocks);
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', 'claim-left-its-block']);
    expect(world.of('claim-step-failed')).toEqual([]);
    expect(world.node.mempool.size).toBe(0);
    // Mined again, it is a claim like any other, which the portal was shown already.
    await world.block([world.claims[1]!]);
    expect(world.of('claim-challenged')).toHaveLength(2);
    expect(world.node.mempool.has(String(world.of('claim-challenged')[1]!.challenge))).toBe(true);
  });

  it('does not take a challenge that only waits in the mempool for a challenge of the claim, and sends its own once it can', async () => {
    for (const leaves of ['before the challenger challenges', 'after']) {
      const world = new World(SHORT);
      await world.block([world.claims[1]!]);
      // Another party's challenge of the claim reaches the mempool and no block: its sender can still take it back.
      const other = world.otherChallenge(1);
      await world.settle();
      expect(world.names(), leaves).toEqual(['deposit-watched']);
      if (leaves === 'after') {
        // The challenger's own challenge pays less than the waiting one, so the node refuses it while that one waits.
        world.node.mine([]);
        await world.settle();
        expect(world.done(), leaves).toEqual(['deposit-watched', 'claim-shown']);
        expect(world.of('claim-step-failed').length, leaves).toBeGreaterThan(0);
        expect(world.node.mempool.has(other), leaves).toBe(true);
      }
      world.node.mempool.delete(other);
      await world.block();
      expect(world.done(), leaves).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    }
  });

  it('answers a claim again when its timeout left the mempool unmined, and is paid once a timeout is in a block', async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    while (world.of('claim-timed-out').length === 0) await world.block();
    // Something else spends what the timeout spends before a block takes it, as a proof posted after all would.
    world.node.mempool.delete(String(world.of('claim-timed-out')[0]!.timeout));
    await world.settle();
    expect(world.names()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged', 'claim-timed-out', 'claim-end-never-mined', 'claim-timed-out']);
    expect(world.portal.calls).toEqual(['showClaim']);
    while (world.of('failure-proven').length === 0) await world.block();
    expect(world.portal.balance).toBe(SHARE);
  });

  it("challenges a claim itself when another party's challenge of it left its block", async () => {
    const world = new World(SHORT);
    await world.block([world.claims[1]!]);
    const other = world.otherChallenge(1);
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged-by-another', 'claim-shown']);
    // The block with that challenge is replaced by one without it, and the challenge is not sent again.
    world.node.reorg(1, [[]]);
    world.node.mempool.delete(other);
    await world.settle();
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged-by-another', 'claim-shown', 'challenge-left-its-block', 'claim-challenged']);
  });
});

describe('the challenger, with a deposit that has not minted', { timeout: 120_000 }, () => {
  it('finds a claim on it by the spend of its ticket, mints the deposit, shows the claim and challenges it', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false });
    await world.blocks(PUBLIC.minConfirmations);
    // Nothing is read of a request while nothing has spent a ticket of its deposit.
    expect(world.names()).toEqual([]);
    expect(world.loads).toEqual([]);
    await world.block([world.claims[1]!]);
    expect(world.names()).toEqual(['deposit-watched', 'deposit-minted']);
    expect(world.loads).toEqual([REQUEST]);
    expect(world.portal.calls).toEqual(['mint']);
    await world.blocks(PUBLIC.minConfirmations - 2);
    expect(world.portal.calls).toEqual(['mint']);
    await world.block();
    expect(world.names()).toEqual(['deposit-watched', 'deposit-minted', 'claim-shown', 'claim-challenged']);
    expect(world.portal.calls).toEqual(['mint', 'showClaim']);
    expect(world.portal.claimed).toBe(0b010);
    expect(world.node.mempool.has(String(world.of('claim-challenged')[0]!.challenge))).toBe(true);
  });

  it('challenges the claim at half the first wait whatever became of the mint, and mints and shows the claim once it can', async () => {
    for (const mint of ['not open yet', 'refused']) {
      const world = new World(PUBLIC, {}, 8, { minted: false });
      if (mint === 'not open yet') world.now = OPENS - 1n;
      else world.portal.refusing.add('mint');
      await world.blocks(PUBLIC.minConfirmations);
      await world.block([world.claims[1]!]);
      const claimedAt = world.node.height;
      while (world.of('claim-challenged').length === 0) await world.block();
      expect(world.node.height - claimedAt, mint).toBe(PUBLIC.firstWaitBlocks / 2);
      expect(world.of('claim-challenged')[0]!.pastHalf, mint).toBe(true);
      expect(world.done(), mint).toEqual(['deposit-watched', 'claim-challenged']);
      expect(world.portal.calls, mint).toEqual([]);
      if (mint === 'refused') expect(world.of('mint-step-failed').length, mint).toBeGreaterThan(1);
      world.now = OPENS;
      world.portal.refusing.clear();
      await world.block();
      expect(world.done(), mint).toEqual(['deposit-watched', 'claim-challenged', 'deposit-minted', 'claim-shown']);
      expect(world.portal.calls, mint).toEqual(['mint', 'showClaim']);
    }
  });

  it('mints on the record the portal holds for the request, and says so once where it holds none', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false });
    // The root its epoch ended on does not hold the record the challenger reads, and the portal has worked nothing out.
    delete world.signed.proof;
    await world.blocks(PUBLIC.minConfirmations);
    await world.block([world.claims[1]!]);
    await world.blocks(3);
    expect(world.names()).toEqual(['deposit-watched', 'mint-waits-for-a-record']);
    expect(world.portal.calls).toEqual([]);
    // The portal has worked the deposit out since, with other signatures than the challenger read, and logged them.
    world.checked = { ...world.signed, record: { id: REQUEST, record: recordOf(DEPOSIT, '07'), signatures: new Uint8Array(9 * 64).fill(7) } };
    await world.block();
    expect(world.portal.calls).toEqual(['mint']);
    expect(world.portal.mintedWith).toBe(`0x${'07'.repeat(9 * 64)}`);
  });

  it('reads nothing of the EVM chain for a transaction that only looks like a deposit until its ticket is spent, and forgets it then', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false });
    await world.blocks(2);
    /** What one look reads of the EVM chain, after a block with these transactions. */
    const look = async (txids: string[] = []): Promise<string[]> => {
      for (const txid of txids) world.sent(txid);
      world.node.mine(txids);
      const from = world.evmReads.length;
      await world.client.look();
      return world.evmReads.slice(from);
    };
    const idle = await look();
    const lookalike = world.lookalike(REQUEST);
    expect(await look([lookalike])).toEqual(idle);
    expect(await look()).toEqual(idle);
    // Its ticket is spent: the request is worked out once, and its deposit is another transaction.
    expect(await look([world.spendOf(lookalike, 2)])).toEqual(expect.arrayContaining(['requests', 'readSignedStage2']));
    expect(world.loads).toEqual([REQUEST]);
    expect(world.names()).toEqual(['not-a-deposit']);
    expect(world.of('not-a-deposit')[0]).toMatchObject({ transaction: lookalike, request: '1' });
    // What is spent of it later costs nothing more.
    expect(await look([world.spendOf(lookalike, 3)])).toEqual(idle);
    expect(await look()).toEqual(idle);
    expect(world.loads).toEqual([REQUEST]);
    expect(world.portal.calls).toEqual([]);
  });

  it("waits with a claim made before its epoch completed, and challenges it once the committee's signatures are there", async () => {
    const world = new World(SHORT, {}, 8, { minted: false, completed: false });
    world.now = OPENS - 1n;
    await world.block([world.claims[1]!]);
    await world.blocks(SHORT.firstWaitBlocks / 2 + 1);
    expect(world.names()).toEqual([]);
    expect(world.loads).toEqual([]);
    expect(world.blobReads).toEqual([]);
    world.complete();
    await world.block();
    expect(world.blobReads).toEqual([EPOCH]);
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged']);
    expect(world.of('claim-challenged')[0]!.pastHalf).toBe(true);
  });

  it('marks no deposit spent that a reorganization took off Bitcoin, and follows it on when it is back', async () => {
    const world = new World(SHORT, {}, 8, { minted: false });
    world.now = OPENS - 1n;
    await world.block([world.claims[1]!]);
    expect(world.names()).toEqual(['deposit-watched']);
    // The deposit's block and the claim's are replaced, and neither transaction waits for a block.
    world.node.reorg(2, [[], []]);
    world.node.mempool.clear();
    await world.settle();
    await world.blocks(3);
    expect(world.names()).toEqual(['deposit-watched']);
    await world.block([DEPOSIT]);
    await world.block([world.claims[1]!]);
    const claimedAt = world.node.height;
    while (world.of('claim-challenged').length === 0) await world.block();
    expect(world.node.height - claimedAt).toBe(SHORT.firstWaitBlocks / 2);
    expect(world.names()).toEqual(['deposit-watched', 'claim-challenged']);
  });

  it('goes on with its scan where it stopped when it is started again, and finds a claim mined meanwhile', async () => {
    const world = new World(SHORT, {}, 8, { minted: false });
    world.now = OPENS - 1n;
    await world.blocks(3);
    expect(world.blocksRead).toEqual([0, 1, 2, 3, 4]);
    // The claim is mined while no challenger runs.
    world.sent(world.claims[1]!);
    world.node.mine([world.claims[1]!]);
    world.node.mine([]);
    const claimedAt = world.node.height - 1;
    world.blocksRead.length = 0;
    world.client = world.start();
    await world.settle();
    expect(world.blocksRead).toEqual([5, 6]);
    expect(world.names()).toEqual(['deposit-watched']);
    while (world.of('claim-challenged').length === 0) await world.block();
    expect(world.node.height - claimedAt).toBe(SHORT.firstWaitBlocks / 2);
  });

  it('keeps a deposit it minted in its scan until its deadline, so a restart after a reorganization undid the mint finds its claim', async () => {
    const world = new World(SHORT, {}, 8, { minted: false });
    await world.blocks(SHORT.minConfirmations);
    await world.block([world.claims[1]!]);
    expect(world.portal.calls).toEqual(['mint']);
    await world.blocks(2);
    expect(world.scanned()).toContain(DEPOSIT);
    // A reorganization of the EVM chain takes the mint and the notice out, and the challenger is started again.
    Object.assign(world.portal, { status: NONE, requestState: REQUEST_OPEN, claimed: 0 });
    world.client = world.start();
    await world.settle();
    expect(world.of('deposit-watched')).toHaveLength(2);
    expect(world.of('deposit-minted')).toHaveLength(2);
    expect(world.of('claim-challenge-found')).toHaveLength(1);
  });

  it('forgets a transaction that names a request no epoch has opened once its block is settled, with the spends of its tickets', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false }, { scanReorgBlocks: 3 });
    const junk = world.lookalike(1_000n);
    await world.block([junk]);
    const minedAt = world.node.height;
    await world.block([world.spendOf(junk, 2)]);
    while (world.node.height < minedAt + 2) await world.block();
    expect(world.scanned()).toContain(junk);
    // Its block is no longer one a reorganization the scan notices could replace.
    await world.block();
    expect(world.scanned()).not.toContain(junk);
    expect(world.scanned()).toContain(DEPOSIT);
    const kept = JSON.parse(readFileSync(join(world.folder, 'claim-scan.json'), 'utf8')) as { claims: { deposit: string }[] };
    expect(kept.claims.filter((claim) => claim.deposit === junk)).toEqual([]);
    expect(world.loads).toEqual([]);
  });

  it("finds a deposit in a block its scan never read by the deposit's coin, and watches it at once where its claim is there too", async () => {
    for (const claim of ['after the scan started', 'before'] as const) {
      const world = new World(SHORT, {}, 8, { minted: false }, { scanBackBlocks: 2 });
      world.now = OPENS - 1n;
      world.records[0]!.batchCount = 1;
      // The challenger first looks once the deposit, and in one case its claim, are in blocks under the scan's start.
      if (claim === 'before') {
        world.sent(world.claims[1]!);
        world.node.mine([world.claims[1]!]);
      }
      for (let i = 0; i < 4; i++) world.node.mine([]);
      await world.settle();
      expect(world.blocksRead[0], claim).toBeGreaterThan(world.node.heightOf(DEPOSIT)! + 1);
      expect(world.of('deposit-noted'), claim).toEqual([expect.objectContaining({ deposit: DEPOSIT, request: '1' })]);
      expect(world.names().includes('deposit-watched'), claim).toBe(claim === 'before');
      if (claim === 'after the scan started') await world.block([world.claims[1]!]);
      await world.blocks(SHORT.firstWaitBlocks / 2);
      expect(world.of('claim-challenged'), claim).toHaveLength(1);
    }
  });

  it('mints no more deposits in one look than it is set to, and the others at the looks after', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false }, { mintsPerLook: 1 });
    await world.block([world.anotherDeposit(7n)]);
    await world.blocks(PUBLIC.minConfirmations);
    // Both deposits come within a day of their deadline at once.
    world.now = DEADLINE - MINT_LEAD_SEC;
    world.node.mine([]);
    await world.client.look();
    expect(world.portal.calls).toEqual(['mint']);
    await world.client.look();
    expect(world.portal.calls).toEqual(['mint', 'mint']);
    expect(world.portal.otherMinted).toEqual(new Set([7n]));
  });

  it('mints a deposit nobody has minted in the last day before its deadline, and reads no request with no deposit on Bitcoin', async () => {
    for (const deposit of ['on Bitcoin', 'unsent'] as const) {
      const world = new World(PUBLIC, {}, 8, { minted: false, ...(deposit === 'unsent' ? { deposit } : {}) });
      await world.blocks(PUBLIC.minConfirmations);
      world.now = DEADLINE - MINT_LEAD_SEC - 1n;
      await world.blocks(2);
      expect(world.loads, deposit).toEqual([]);
      world.now = DEADLINE - MINT_LEAD_SEC;
      await world.blocks(2);
      if (deposit === 'unsent') {
        expect(world.loads, deposit).toEqual([]);
        expect(world.portal.calls, deposit).toEqual([]);
        continue;
      }
      expect(world.names(), deposit).toEqual(['deposit-watched', 'deposit-minted']);
      expect(world.portal.calls, deposit).toEqual(['mint']);
    }
  });

  it('never mints a deposit whose coin a payout has taken', async () => {
    const world = new World(SHORT, {}, 8, { minted: false });
    // A claim and its payout take the deposit while no challenger looks.
    for (const txid of [world.claims[1]!, world.payouts[1]!]) {
      world.sent(txid);
      world.node.mine([txid]);
    }
    await world.blocks(SHORT.minConfirmations + 2);
    expect(world.names()).toEqual(['deposit-watched']);
    expect(world.portal.calls).toEqual([]);
  });

  it('leaves a claim alone once the request cannot mint any more, and drops the deposit when a final block is past its deadline', async () => {
    for (const why of ['refused', 'past its deadline']) {
      const world = new World(SHORT, {}, 8, { minted: false });
      if (why === 'refused') world.portal.requestState = REQUEST_REFUSED;
      // The portal takes no mint of it, and the deadline passes right after the claim.
      else world.portal.refusing.add('mint');
      world.now = DEADLINE - 1n;
      await world.block([world.claims[1]!]);
      world.now = DEADLINE + 1n;
      await world.blocks(SHORT.firstWaitBlocks);
      expect(world.done(), why).toEqual(['deposit-watched']);
      expect(world.node.mempool.size, why).toBe(0);
      // Until a final block is past the deadline, the deposit stays watched.
      world.final = DEADLINE;
      await world.block();
      expect(world.done(), why).toEqual(['deposit-watched']);
      world.final = DEADLINE + 1n;
      await world.block();
      expect(world.done(), why).toEqual(['deposit-watched', 'deposit-dropped']);
      // Nothing more is read or sent for it, whatever spends its tickets.
      await world.block([world.claims[2]!]);
      await world.blocks(SHORT.firstWaitBlocks);
      expect(world.done(), why).toEqual(['deposit-watched', 'deposit-dropped']);
      expect(world.loads, why).toEqual([REQUEST]);
      expect(world.node.mempool.size, why).toBe(0);
    }
  });

  it('reads the blob of a completed batch once, and asks again for one it could not read', async () => {
    const world = new World(PUBLIC, {}, 8, { minted: false });
    world.blobDown = true;
    await world.blocks(2);
    const failed = world.blobReads.length;
    expect(failed).toBeGreaterThan(1);
    expect(world.of('batch-blob-read-failed')).toHaveLength(failed);
    world.blobDown = false;
    await world.blocks(3);
    expect(world.blobReads).toHaveLength(failed + 1);
    expect(world.names().filter((name) => !name.endsWith('-failed'))).toEqual([]);
  });
});

describe('the challenger, with a deposit it cannot read all of', { timeout: 120_000 }, () => {
  it('watches a deposit though another fails to load, and tries that one again at each look', async () => {
    const world = new World(SHORT);
    const other = bytesToHex(secretKey('another deposit'));
    world.otherMints.push({ depositTxid: other, id: 7n });
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    expect(world.names().filter((name) => name !== 'deposit-load-failed')).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    expect(world.names()[0]).toBe('deposit-load-failed');
    expect(world.of('deposit-load-failed')[0]).toMatchObject({ deposit: other, request: '7' });
    // One failure for each look since.
    const failures = world.of('deposit-load-failed').length;
    expect(failures).toBeGreaterThan(2);
    expect(world.loads.filter((id) => id === 7n)).toHaveLength(failures);
    // Once it can be read it is watched too.
    world.readable(7n, other);
    await world.block();
    expect(world.of('deposit-load-failed')).toHaveLength(failures);
    expect(world.of('deposit-watched').map((event) => event.deposit)).toEqual([DEPOSIT, other]);
  });

  it('watches a claimed deposit though the request of another claimed one fails to load, and tries that one again at each look', async () => {
    const world = new World(SHORT, {}, 8, { minted: false });
    world.now = OPENS - 1n;
    // The world's own request cannot be read for now, and it comes first.
    world.signedBy.delete(REQUEST);
    const other = world.anotherDeposit(7n);
    await world.block([other]);
    await world.block([world.claims[1]!, world.spendOf(other, 2)]);
    await world.block();
    expect(world.of('deposit-watched').map((event) => event.deposit)).toEqual([other]);
    const failures = world.of('deposit-load-failed');
    expect(failures.length).toBeGreaterThan(1);
    expect(failures.every((event) => event.request === '1')).toBe(true);
    world.signedBy.set(REQUEST, world.signed);
    await world.block();
    expect(world.of('deposit-watched').map((event) => event.deposit)).toEqual([other, DEPOSIT]);
  });

  it('sends a challenge that is due before it reads the circuits of a deposit it finds in the same look', async () => {
    const world = new World(PUBLIC);
    world.portal.hold = { held: true, last: true, place: 0, withdrawal: 7n };
    await world.block([world.claims[0]!]);
    // The challenger is away while operator 1's claim gets past half the first wait, and another deposit mints.
    world.sent(world.claims[1]!);
    world.node.mine([world.claims[1]!]);
    for (let i = 0; i < PUBLIC.firstWaitBlocks / 2; i++) world.node.mine([]);
    const other = bytesToHex(secretKey('another deposit'));
    world.otherMints.push({ depositTxid: other, id: 7n });
    world.readable(7n, other);
    world.order.length = 0;
    await world.client.look();
    expect(world.order[0]).toBe('send');
    expect(world.order.filter((step) => step.startsWith('entries'))).toHaveLength(3);
  });

  it('watches a deposit when the circuit of one of its operators cannot be read, and says which', async () => {
    const world = new World(SHORT);
    world.unreadable = ADDRESS(101);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    expect(world.done()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    expect(world.of('circuit-read-failed')).toEqual([expect.objectContaining({ place: 1 })]);
    expect(String(world.of('circuit-read-failed')[0]!.reason)).toContain(`The entries of ${ADDRESS(101)} cannot be read`);
  });

  it('reads such a circuit again when its operator posts a proof, at each look until it can be read', async () => {
    const world = new World(SHORT);
    world.unreadable = ADDRESS(101);
    const proof = world.proofOf(1);
    await world.block([world.claims[1]!]);
    await world.blocks(1);
    await world.block([proof]);
    await world.block();
    // The proof waits: nothing is known of the circuit, so nothing is decided on it.
    expect(world.done()).toEqual(['deposit-watched', 'claim-shown', 'claim-challenged']);
    expect(world.of('circuit-read-failed').length).toBeGreaterThan(1);
    expect(world.of('evaluation-failed')).toEqual([]);
    // Read at last, it is a circuit whose copy nobody reported places for, which cannot be evaluated.
    world.unreadable = undefined;
    const failures = world.of('circuit-read-failed').length;
    await world.blocks(2);
    expect(world.of('circuit-read-failed')).toHaveLength(failures);
    expect(world.of('evaluation-failed')).toHaveLength(1);
    expect(String(world.of('evaluation-failed')[0]!.reason)).toContain('no places were reported');
  });

  it('refuses to start with a scan that keeps no block it could notice a reorganization by', () => {
    expect(() => new World(PUBLIC, {}, 8, {}, { scanReorgBlocks: 0 })).toThrow('scanReorgBlocks');
  });
});
