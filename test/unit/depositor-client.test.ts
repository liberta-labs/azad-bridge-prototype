// The depositor's tool from its request's signed set to the mint (src/clients/depositorClient.ts):
// which record it mints on, what it does with a deposit that Bitcoin or the portal already has, and
// where it keeps the blob its mint is proven with. Against the stand-in node (fakeNode.ts) and a
// stand-in for the portal with ChallengePortal's rule for the record a mint carries.
//
// The signed set is made up, and so are the committee's signatures in it: the tool's own check of the
// epoch's places and of every signature is stood in for, and nothing here tests it. What is tested is
// what the tool does once that check has passed.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { sha256 } from '@noble/hashes/sha2.js';
import { keccak256, zeroHash, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordLeaf, type SignedRecord } from '../../src/batchRecords.ts';
import { fromShown, type Inclusion } from '../../src/bitcoinProof.ts';
import { beaconBlobSources, blobData, blobSourcesInTurn, encodeBlob, G1_SIZE, versionedHash, type BlobProver } from '../../src/blobs.ts';
import { blobStore } from '../../src/blobStore.ts';
import { bytesToHex, concatBytes } from '../../src/bytes.ts';
import { KEPT_QUEUE, type CeremonyClient } from '../../src/ceremonyClient.ts';
import { DepositorClient, DepositTakenError, ownBlobFolder, resumeSetting, type DepositResult } from '../../src/clients/depositorClient.ts';
import { buildCommittee } from '../../src/committee.ts';
import { REGTEST } from '../../src/config.ts';
import { ANVIL_CHAIN_ID } from '../../src/evm.ts';
import { FINAL_ITEM_SIZE } from '../../src/hints.ts';
import { splitItems } from '../../src/merkle.ts';
import type { PortalClient, SignedRequest } from '../../src/portalClient.ts';
import { encodeRequest } from '../../src/requests.ts';
import type { BitcoinRpc } from '../../src/rpc.ts';
import { inputOrder } from '../../src/stage2Bitcoin.ts';
import { buildTransactionSet } from '../../src/txset.ts';
import { coinOf, FakeHeaders, FakeNode, makeTx } from './fakeNode.ts';
import { depositor, makeSigners, params, RECIPIENT, request } from './fixtures.ts';

const fake = vi.hoisted(() => ({ world: undefined as unknown as World }));

// The request's epoch and its signed set, as the world has them.
vi.mock('../../src/signedSet.ts', async (original) => ({
  ...(await original<typeof import('../../src/signedSet.ts')>()),
  signingEpochOfQueued: async () => fake.world.signingEpoch(),
  readSignedStage2: async () => fake.world.readSigned(),
}));

type Event = { event: string } & Record<string, unknown>;

const hex = (bytes: Uint8Array): Hex => `0x${bytesToHex(bytes)}`;

const EPOCH = 5n;
/** The request's queue ID, and the ID its batch gave it. */
const QUEUE_ID = 3n;
const ID = 7n;
const ACCOUNT: Address = `0x${'d0'.repeat(20)}`;
/** The confirmations the stand-in portal asks of a deposit. */
const CONFIRMATIONS = 2;
const UNIT = params.depositUnitSats;

/** One request of the depositor's, its transactions under a committee of three, and its deposit as the depositor signs it. */
const tool = depositor();
const REQUEST = request();
const COIN = REQUEST.fundingInputs[0]!;
const CLAIM: Hex = `0x${REQUEST.claim}`;
const committee = buildCommittee(makeSigners(3, 'committee').map((signer) => signer.publicKey));
const SET = buildTransactionSet(committee, REQUEST, ID, params);
const DEPOSIT = SET.depositTxid;
const DEPOSIT_RAW = tool.signDeposit(REQUEST, SET, params).raw;

/**
 * Two sets of made-up signatures over the request's messages, r and s of each: the one the epoch's
 * blob holds, and another, as a committee that signed the same messages twice leaves two.
 */
const SIGNATURE_SIZE = 64;
const madeUp = (step: number): Uint8Array => new Uint8Array(SET.messages.length * SIGNATURE_SIZE).map((_, i) => (i * step + 3) & 0xff);
const ON_WORD = madeUp(7);
const OTHER = madeUp(11);

/** The signatures as a signed set carries them for the contracts: each after its message, with a word after it. */
const itemsOf = (signatures: Uint8Array): Uint8Array =>
  concatBytes(...SET.messages.map((message, i) => concatBytes(message, signatures.subarray(i * SIGNATURE_SIZE, (i + 1) * SIGNATURE_SIZE), new Uint8Array(32))));

/** The request's record with these signatures, for the request's deposit or for another transaction. */
const recordWith = (signatures: Uint8Array, depositTxid: string = DEPOSIT): SignedRecord => ({
  id: ID,
  record: {
    claim: CLAIM,
    isPrivate: false,
    depositTxid: inputOrder(depositTxid),
    operators: `0x${'00'.repeat(28)}`,
    transactions: keccak256('0x01'),
    signatures: keccak256(hex(signatures)),
  },
  signatures,
});
const leafOf = (signed: SignedRecord): Hex => hex(recordLeaf(signed.id, signed.record));
/** A stand-in for a record's proof under the epoch's root. */
const PROOF: Hex[] = [`0x${'ee'.repeat(32)}`];

/** A commitment made up from a hash of the blob, so no KZG library is loaded. */
const prover: BlobProver = {
  commitment: (blob) => {
    const commitment = new Uint8Array(G1_SIZE);
    commitment.set(sha256(blob));
    return commitment;
  },
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => [],
  pointProof: () => {
    throw new Error('No test here opens an element');
  },
};
/** The blob the epoch's committee gave its word for, which holds the batch's signatures. */
const BLOB = encodeBlob(ON_WORD);
const BLOB_HASH = hex(versionedHash(prover.commitment(BLOB)));

async function until(ready: () => boolean): Promise<void> {
  for (let i = 0; !ready(); i++) {
    if (i > 2_000) throw new Error('Timed out waiting for the tool');
    await sleep(5);
  }
}

/**
 * The portal for one request, with ChallengePortal's rules for it: a request is worked out once, a
 * request that was worked out mints on the record found then and on no other, one that was not mints on
 * a record proven under the epoch's root, and a settled request is neither worked out nor minted.
 */
class FakePortal {
  /** The leaf of the record the epoch's root holds. Zero when the root holds none for the request. */
  underRoot: Hex = leafOf(recordWith(ON_WORD));
  /** The hash of the record a check found, and the signatures the portal logged with it or with the mint. */
  checked: Hex = zeroHash;
  logged?: Uint8Array;
  /** The record the deposit minted on. */
  mintedOn?: SignedRecord;
  /** Run as this tool's check arrives, before the portal looks at it: someone else's check, landing first. */
  checkFirst?: () => void;
  /** Run after each answer to whether the deposit has minted: the portal can change between two of the tool's reads. */
  afterMintedRead?: () => void;
  /** Every call the tool sent, by name, the refused ones among them. */
  readonly calls: string[] = [];
  readonly #world: World;

  constructor(world: World) {
    this.#world = world;
  }

  /** Works the request out with these signatures, as anyone's check does. */
  checkWith(signatures: Uint8Array): void {
    this.checked = leafOf(recordWith(signatures));
    this.logged = signatures;
  }

  /** The deposit as minted on these signatures by someone else. */
  mintFor(signatures: Uint8Array): void {
    this.mintedOn = recordWith(signatures);
    this.logged ??= signatures;
  }

  readonly minConfirmations = async (): Promise<number> => CONFIRMATIONS;
  readonly confirmations = async (blockHash: Uint8Array): Promise<number> => Number(this.#world.headers.confirmations(hex(blockHash)));
  readonly mintDeadline = async (): Promise<bigint> => 10n ** 12n;
  readonly mintOpens = async (): Promise<bigint> => 0n;
  readonly minted = async (txid: Uint8Array): Promise<boolean> => {
    const minted = this.mintedOn !== undefined && hex(txid) === hex(fromShown(DEPOSIT));
    this.afterMintedRead?.();
    return minted;
  };
  readonly checkedRecord = async (): Promise<Hex> => this.checked;
  readonly mints = async (): Promise<unknown[]> => (this.mintedOn ? [{ requestId: ID, depositTxid: fromShown(DEPOSIT), recipient: RECIPIENT, amount: UNIT }] : []);

  readonly check = async (_from: unknown, shown: SignedRequest): Promise<Hex> => {
    this.calls.push('check');
    if (this.mintedOn) throw new Error('reverted: RequestSettled');
    this.checkFirst?.();
    if (BigInt(this.checked) !== 0n) throw new Error('reverted: AlreadyChecked');
    // The r and s of each item the tool showed.
    this.checkWith(concatBytes(...splitItems(shown.signatures, FINAL_ITEM_SIZE).map((item) => item.subarray(32, 32 + SIGNATURE_SIZE))));
    return '0x';
  };

  readonly mintOnRecord = async (_from: unknown, _epoch: bigint, signed: SignedRecord, proof: Hex[], inclusion: Inclusion): Promise<Hex> => {
    this.calls.push('mint');
    if (this.mintedOn) throw new Error('reverted: RequestSettled');
    const leaf = leafOf(signed);
    const holds = BigInt(this.checked) !== 0n ? leaf === this.checked : leaf === this.underRoot && proof.length > 0;
    if (!holds || keccak256(hex(signed.signatures)) !== signed.record.signatures) throw new Error('reverted: WrongRecord');
    const { headers } = this.#world;
    if (headers.confirmations(hex(inclusion.blockHash)) < BigInt(CONFIRMATIONS)) throw new Error('reverted: TooFewConfirmations');
    if (!headers.block(hex(inclusion.blockHash))!.txids.includes(DEPOSIT)) throw new Error('reverted: NotInBlock');
    this.mintedOn = signed;
    this.logged ??= signed.signatures;
    return '0x';
  };
}

const folders: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A node that holds the request's coin, the portal, and the depositor's tool with the request queued. */
class World {
  readonly node = new FakeNode([{ txid: COIN.txid, vout: COIN.vout, script: COIN.script, sats: BigInt(COIN.amountSats) }]);
  readonly headers = new FakeHeaders(this.node);
  readonly portal = new FakePortal(this);
  readonly events: Event[] = [];
  /** How many times the tool read the request's signed set, and how many transactions it sent the node. */
  reads = 0;
  sends = 0;
  /** How the tool's ceremony client reads the batch's blob. */
  batchBlob: () => Promise<Uint8Array> = async () => BLOB;
  /** Called as the tool sends the node a transaction, before the node takes it. */
  onSend?: () => void;
  /** The folder the tool's connection names for blobs, if any. */
  readonly folder: string | undefined;
  client: DepositorClient;

  constructor(folder?: string) {
    fake.world = this;
    this.folder = folder;
    this.client = this.start();
  }

  /** The tool, as a process that has just started. */
  start(): DepositorClient {
    const ceremony = {
      protocol: async () => ({ stage: 2 }),
      requests: async () => [{ queueId: QUEUE_ID, depositor: ACCOUNT, claim: CLAIM, data: encodeRequest(REQUEST) }],
      epochRecord: async () => ({ epoch: EPOCH, completed: { blobHash: BLOB_HASH } }),
      batchBlob: () => this.batchBlob(),
      prover,
      evm: { publicClient: { getBlock: async () => ({ timestamp: 1_000n }) }, ...(this.folder ? { blobFolder: this.folder } : {}) },
    };
    return new DepositorClient({
      ceremony: ceremony as unknown as CeremonyClient,
      portal: this.portal as unknown as PortalClient,
      bitcoin: this.rpc(),
      network: REGTEST,
      depositor: tool,
      account: { address: ACCOUNT } as HDAccount,
      depositFeeSats: 1_000n,
      pollMs: 1,
      log: (event, details) => void this.events.push({ ...details, event }),
    });
  }

  /**
   * The node as the tool calls it. The stand-in node answers for an unspent coin with nothing in it, and
   * for a transaction it was sent with nothing, so this adds what Bitcoin Core gives: a coin's
   * confirmations and the tip, and the transaction's ID.
   */
  rpc(): BitcoinRpc {
    const { node } = this;
    const call = async (method: string, args: unknown[] = []): Promise<unknown> => {
      if (method === 'gettxout') {
        const [txid, vout, withWaiting] = args as [string, number, boolean];
        const coin = coinOf(txid, vout);
        const inBlock = node.coins.has(coin);
        if (withWaiting === false ? !inBlock : node.isSpent(coin)) return null;
        return { confirmations: inBlock ? node.height - (node.heightOf(txid) ?? 0) + 1 : 0, bestblock: node.blocks.at(-1)!.hash };
      }
      if (method === 'sendrawtransaction') {
        this.sends++;
        this.onSend?.();
        await node.rpc.call(method, args);
        return node.decode(String(args[0])).txid;
      }
      return node.rpc.call(method, args);
    };
    return { call } as unknown as BitcoinRpc;
  }

  signingEpoch(): { epoch: bigint; id: bigint } {
    return { epoch: EPOCH, id: ID };
  }

  /**
   * The request's signed set as the chain gives it when it is read: with the signatures the portal
   * logged, or else the blob's, and then with the record's proof where the epoch's root holds the record.
   */
  async readSigned(): Promise<unknown> {
    this.reads++;
    const { logged } = this.portal;
    const signatures = logged ?? blobData(await this.batchBlob()).slice(0, ON_WORD.length);
    const record = recordWith(signatures);
    const proven = !logged && leafOf(record) === this.portal.underRoot;
    return {
      requestId: ID,
      epoch: EPOCH,
      committee: [0, 1, 2],
      outputKeyX: hex(committee.outputKey),
      request: REQUEST,
      operators: [0, 1, 2],
      signingCommittee: committee,
      params: { depositUnitSats: params.depositUnitSats, ticketSats: params.ticketSats, operatorScripts: params.operatorScripts },
      set: SET,
      context: new Uint8Array(),
      record,
      ...(proven ? { proof: PROOF } : {}),
      signatures: [],
      items: itemsOf(signatures),
    };
  }

  names(): string[] {
    return this.events.map((e) => e.event);
  }

  /** Carries the queued request on, as a run of the tool that is started for it does. */
  resume(signal: AbortSignal = AbortSignal.timeout(20_000)): Promise<DepositResult> {
    return this.client.resume(QUEUE_ID, signal);
  }

  /** The deposit as the depositor signed it, sent to the node by an earlier run. */
  sendDeposit(): void {
    this.node.accept(DEPOSIT_RAW);
  }

  /** A block with these transactions, and blocks on it until the header source counts enough for a mint. */
  confirm(txids: string[] = []): void {
    this.node.mine(txids);
    for (let i = 1; i < CONFIRMATIONS; i++) this.node.mine([]);
  }

  /** The hash of the block the deposit is in, as Bitcoin Core shows it. */
  depositBlock(): string {
    return this.node.blocks[this.node.heightOf(DEPOSIT)!]!.hash;
  }

  /** A transaction that spends the deposit's output, as an operator's payout does, sent to the node. Returns its ID. */
  sendPayout(): string {
    const payout = makeTx([coinOf(DEPOSIT, 0)], [{ script: '51', sats: UNIT }]);
    this.node.accept(payout.raw);
    return payout.txid;
  }

  /** Such a transaction, in a block. */
  takeDeposit(): void {
    this.node.mine([this.sendPayout()]);
  }
}

const signaturesOf = (signed: SignedRecord | undefined): string => bytesToHex(signed!.signatures);

describe("the record the depositor's tool mints on", { timeout: 30_000 }, () => {
  it('is the one the portal worked out, when someone had it check other signatures of the committee after the coins were sent', async () => {
    const world = new World();
    const minted = world.resume();
    await until(() => world.node.mempool.has(DEPOSIT));
    // The tool found its record under the root and sent its coins. Only then is the portal shown the other set.
    world.portal.checkWith(OTHER);
    world.confirm([DEPOSIT]);
    expect((await minted).mintedSats).toBe(UNIT);
    expect(signaturesOf(world.portal.mintedOn)).toBe(bytesToHex(OTHER));
    // One mint, with no attempt on the record under the root, which the portal takes no more.
    expect(world.portal.calls).toEqual(['mint']);
    expect(world.names()).not.toContain('mint failed, trying again');
    expect(world.sends).toBe(1);
  });

  it('sends no mint while the portal holds a record the tool does not rebuild from the chain', async () => {
    const world = new World();
    const minted = world.resume();
    await until(() => world.node.mempool.has(DEPOSIT));
    // A record of another transaction, with nothing in the log for the request.
    world.portal.checked = leafOf(recordWith(OTHER, 'cd'.repeat(32)));
    world.confirm([DEPOSIT]);
    await expect(minted).rejects.toThrow(/does not rebuild/);
    expect(world.portal.calls).toEqual([]);
    expect(world.names()).toContain('mint failed, trying again');
  });

  it('is its own, worked out by the portal at its asking, when the root does not hold it', async () => {
    const world = new World();
    world.portal.underRoot = zeroHash;
    const minted = world.resume();
    await until(() => world.node.mempool.has(DEPOSIT));
    expect(world.portal.calls).toEqual(['check']);
    world.confirm([DEPOSIT]);
    await minted;
    expect(signaturesOf(world.portal.mintedOn)).toBe(bytesToHex(ON_WORD));
    expect(world.reads).toBe(1);
  });

  it("is the portal's, when another check landed before its own with other signatures of the committee", async () => {
    const world = new World();
    world.portal.underRoot = zeroHash;
    world.portal.checkFirst = () => world.portal.checkWith(OTHER);
    const minted = world.resume();
    // The tool reads the request again, finds the portal's record to be its own with the logged signatures, and sends.
    await until(() => world.node.mempool.has(DEPOSIT));
    expect(world.reads).toBe(2);
    world.confirm([DEPOSIT]);
    await minted;
    expect(signaturesOf(world.portal.mintedOn)).toBe(bytesToHex(OTHER));
    expect(world.portal.calls).toEqual(['check', 'mint']);
  });

  it('sends no coin when the portal worked out a record of another deposit', async () => {
    const world = new World();
    world.portal.underRoot = zeroHash;
    world.portal.checkFirst = () => {
      world.portal.checked = leafOf(recordWith(OTHER, 'cd'.repeat(32)));
      world.portal.logged = OTHER;
    };
    await expect(world.resume()).rejects.toThrow(/another record/);
    expect(world.reads).toBe(2);
    expect(world.sends).toBe(0);
    expect(world.node.seen.size).toBe(0);
  });
});

describe("a request the depositor's tool carries on", { timeout: 30_000 }, () => {
  it('gives the mint of a deposit that has minted, and neither asks the portal for anything nor sends', async () => {
    const world = new World();
    world.sendDeposit();
    world.confirm([DEPOSIT]);
    world.portal.mintFor(ON_WORD);
    expect(await world.resume()).toEqual({
      requestId: ID,
      epoch: EPOCH,
      committee: [0, 1, 2],
      depositAddress: SET.depositAddress,
      depositTxid: DEPOSIT,
      blockHash: world.depositBlock(),
      recipient: RECIPIENT,
      mintedSats: UNIT,
    });
    expect(world.names()).toEqual(['signatures verified', 'deposit already minted', 'minted']);
    expect(world.portal.calls).toEqual([]);
    expect(world.sends).toBe(0);
  });

  it('gives the mint of a deposit that minted and that a payout has spent since, with its block, and sends nothing', async () => {
    const world = new World();
    world.sendDeposit();
    world.confirm([DEPOSIT]);
    world.portal.mintFor(ON_WORD);
    world.takeDeposit();
    expect(await world.resume()).toMatchObject({ requestId: ID, depositTxid: DEPOSIT, blockHash: world.depositBlock(), mintedSats: UNIT });
    expect(world.portal.calls).toEqual([]);
    expect(world.sends).toBe(0);
    expect(world.node.mempool.size).toBe(0);
  });

  it('sends nothing for a deposit whose output a block spent before it minted, and says what it found', async () => {
    const world = new World();
    world.sendDeposit();
    world.confirm([DEPOSIT]);
    world.takeDeposit();
    const carried = world.resume();
    await expect(carried).rejects.toThrow(DepositTakenError);
    await expect(carried).rejects.toMatchObject({ requestId: ID, depositTxid: DEPOSIT });
    await expect(carried).rejects.toThrow(/a block spent its deposit output before it minted/);
    expect(world.sends).toBe(0);
    expect(world.node.mempool.size).toBe(0);
    expect(world.portal.calls).toEqual([]);
  });

  it('stops watching a deposit whose output a block spends before it minted, and sends nothing more for it', async () => {
    const world = new World();
    world.sendDeposit();
    const carried = world.resume();
    await until(() => world.names().includes('deposit already sent'));
    // The deposit confirms, and an operator's payout spends its output in the next block, before the
    // header source counts enough confirmations for a mint.
    world.node.mine([DEPOSIT]);
    world.takeDeposit();
    await expect(carried).rejects.toThrow(DepositTakenError);
    expect(world.names()).not.toContain('deposit pulled in');
    expect(world.sends).toBe(0);
    expect(world.portal.calls).toEqual([]);
  });

  it('gives the mint of a deposit that someone minted while the tool watched it, though a block spent its output since', async () => {
    const world = new World();
    world.sendDeposit();
    const carried = world.resume();
    await until(() => world.names().includes('deposit already sent'));
    world.node.mine([DEPOSIT]);
    world.portal.mintFor(ON_WORD);
    world.takeDeposit();
    expect(await carried).toMatchObject({ depositTxid: DEPOSIT, blockHash: world.depositBlock(), mintedSats: UNIT });
    expect(world.sends).toBe(0);
    expect(world.portal.calls).toEqual([]);
  });

  it('mints a deposit whose output is spent only by a transaction that waits for a block', async () => {
    const world = new World();
    world.sendDeposit();
    world.confirm([DEPOSIT]);
    world.sendPayout();
    expect(await world.resume()).toMatchObject({ depositTxid: DEPOSIT, blockHash: world.depositBlock(), mintedSats: UNIT });
    expect(world.names()).toContain('deposit already sent');
    expect(world.portal.calls).toEqual(['mint']);
    expect(world.sends).toBe(0);
  });

  it('gives the mint when the deposit minted while the tool looked at Bitcoin, though its output is spent', async () => {
    const world = new World();
    world.sendDeposit();
    world.confirm([DEPOSIT]);
    world.takeDeposit();
    // Someone's mint lands right after the tool first asked the portal, before it reads the deposit's coins.
    world.portal.afterMintedRead = () => {
      world.portal.afterMintedRead = undefined;
      world.portal.mintFor(ON_WORD);
    };
    expect(await world.resume()).toMatchObject({ depositTxid: DEPOSIT, blockHash: world.depositBlock(), mintedSats: UNIT });
    expect(world.sends).toBe(0);
  });

  it('sends nothing when a coin of the deposit went to another transaction', async () => {
    const world = new World();
    // The coin goes back to the wallet, as a cancel of the deposit sends it.
    const cancel = makeTx([coinOf(COIN.txid, COIN.vout)], [{ script: COIN.script, sats: BigInt(COIN.amountSats) - 1_000n }]);
    world.node.accept(cancel.raw);
    world.node.mine([cancel.txid]);
    await expect(world.resume()).rejects.toThrow(/not among Bitcoin's unspent coins/);
    expect(world.sends).toBe(0);
    expect(world.portal.calls).toEqual([]);
  });

  it('does not send a deposit again that waits for a block, and mints it once it has its confirmations', async () => {
    const world = new World();
    world.sendDeposit();
    const minted = world.resume();
    await until(() => world.names().includes('deposit already sent'));
    world.confirm([DEPOSIT]);
    expect(await minted).toMatchObject({ depositTxid: DEPOSIT, blockHash: world.depositBlock(), mintedSats: UNIT });
    expect(world.sends).toBe(0);
  });
});

describe("the blob the depositor's tool proves its record with", { timeout: 30_000 }, () => {
  it('is in its folder before its coins are sent, and a run started again with every beacon node down mints from it', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'depositor-client-'));
    folders.push(folder);
    const file = join(folder, `${BLOB_HASH}.blob`);
    const world = new World(folder);
    let keptAtSend: boolean | undefined;
    world.onSend = () => (keptAtSend = existsSync(file));
    const stop = new AbortController();
    const first = world.resume(stop.signal);
    await until(() => world.node.mempool.has(DEPOSIT));
    expect(keptAtSend).toBe(true);
    expect(world.names()).toContain('batch blob kept');
    // The tool stops with its coins sent and nothing minted.
    stop.abort();
    await expect(first).rejects.toBeDefined();

    // Started again, its ceremony client reads the blob through the store over its folder and two
    // beacon nodes, and neither node answers.
    const fetched = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    vi.stubGlobal('fetch', fetched);
    const chain = { getBlock: async () => ({ timestamp: 7_000n }) } as never;
    const store = blobStore({ source: blobSourcesInTurn(beaconBlobSources(chain, ['https://one.example', 'https://two.example'])), folder, prover });
    world.batchBlob = () => store.blob(BLOB_HASH, 1n);
    world.client = world.start();
    const minted = world.resume();
    await until(() => world.names().includes('deposit already sent'));
    world.confirm([DEPOSIT]);
    expect((await minted).mintedSats).toBe(UNIT);
    expect(signaturesOf(world.portal.mintedOn)).toBe(bytesToHex(ON_WORD));
    expect(fetched).not.toHaveBeenCalled();
    expect(world.sends).toBe(1);
  });

  it('is kept nowhere by a tool whose connection names no folder, which says so and sends', async () => {
    const world = new World();
    const minted = world.resume();
    await until(() => world.node.mempool.has(DEPOSIT));
    expect(world.names()).toContain('batch blob not kept');
    expect(world.names()).not.toContain('batch blob kept');
    world.confirm([DEPOSIT]);
    await minted;
  });
});

describe("the depositor command's settings", () => {
  it('name the request to carry on by its queue ID, in either queue, and none when unset', () => {
    expect(resumeSetting('AZAD_DEPOSIT_RESUME', undefined)).toBeUndefined();
    expect(resumeSetting('AZAD_DEPOSIT_RESUME', ' ')).toBeUndefined();
    expect(resumeSetting('AZAD_DEPOSIT_RESUME', ' 12 ')).toBe(12n);
    expect(resumeSetting('AZAD_DEPOSIT_RESUME', String(KEPT_QUEUE | 3n))).toBe(KEPT_QUEUE | 3n);
    expect(() => resumeSetting('AZAD_DEPOSIT_RESUME', '0x12')).toThrow(/AZAD_DEPOSIT_RESUME must be a request's queue ID/);
    expect(() => resumeSetting('AZAD_DEPOSIT_RESUME', '-1')).toThrow(/queue ID/);
  });

  it('give it a blob folder of its own for each deployment on a public chain, and none on a local chain', () => {
    const portal: Address = '0x00000000000000000000000000000000000Ab0A1';
    const folder = ownBlobFolder(11_155_111, portal);
    expect(folder?.replaceAll('\\', '/')).toMatch(/\/\.state\/11155111-0x00000000000000000000000000000000000ab0a1\/depositor\/blobs$/);
    expect(ownBlobFolder(560_048, portal)).not.toBe(folder);
    expect(ownBlobFolder(ANVIL_CHAIN_ID, portal)).toBeUndefined();
  });
});
