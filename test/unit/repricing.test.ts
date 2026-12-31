// How a call is priced again while it waits for its block (the ladder in src/evm.ts), one that carries a
// blob and one that carries none, and what the node's answer to a call's transaction says of it, against
// a stand-in for an EVM node that answers JSON-RPC behind `fetch`. A test decides when a block comes, what
// it holds, and whether the node's answer to a transaction comes back. No KZG library is loaded: the
// commitment and the proofs are made-up bytes of the right sizes, which is all a node's wire format asks
// of them here.
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createPublicClient,
  fromRlp,
  http,
  HttpRequestError,
  InvalidInputRpcError,
  keccak256,
  parseTransaction,
  RpcRequestError,
  TimeoutError,
  toRlp,
  type Abi,
  type Hex,
} from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CELLS_PER_BLOB, encodeBlob, G1_SIZE, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex } from '../../src/bytes.ts';
import {
  ANVIL_MNEMONIC,
  CAP_LEAD_SECONDS,
  handOverOf,
  ladderPlan,
  MIN_PLAIN_RAISE_PERCENT,
  NotSentError,
  RevertedCallError,
  sendCall,
  UnconfirmedCallError,
  type ContractCall,
  type Evm,
  type Repricing,
} from '../../src/evm.ts';

const GWEI = 10n ** 9n;
const NODE_URL = 'http://node.test';
const WORD: Hex = `0x${'00'.repeat(32)}`;
/** The nonce the stand-in node gives an account's first transaction. Zero would read as no nonce at all in a parsed transaction. */
const FIRST_NONCE = 7;
const quantity = (value: bigint | number): Hex => `0x${value.toString(16)}`;

/**
 * A transaction the node was handed: its type, its fields, and what came beside them (the blob, its
 * commitment and its proofs). One that carries no blob has a blob fee of zero, no blob hashes, and
 * nothing beside it.
 */
type Sent = {
  hash: Hex;
  type: string | undefined;
  nonce: number;
  gas: bigint;
  tip: bigint;
  maxFee: bigint;
  blobFee: bigint;
  to: string;
  data: Hex;
  blobHashes: readonly Hex[];
  beside: Hex;
};

/** What the node answers a request it refuses. */
class Refusal extends Error {
  constructor(
    message: string,
    readonly code = -32000,
  ) {
    super(message);
  }
}

/** Waits until `ready` holds. */
async function until(ready: () => boolean): Promise<void> {
  for (const limit = Date.now() + 10_000; !ready(); ) {
    if (Date.now() > limit) throw new Error('What the test waited for never came');
    await sleep(1);
  }
}

/**
 * A stand-in for an EVM node with one sender. It keeps every transaction it is handed, puts one in a
 * block only when the test says so, and checks nothing about them.
 */
class EvmNode {
  number = 100n;
  time = 1_000n;
  baseFee = GWEI;
  /** The tip per gas it suggests. */
  tip = GWEI / 10n;
  blobBaseFee = 10n;
  balance = 10n ** 18n;
  gasEstimate = 100_000n;
  /** Whether a transaction is in a block as soon as the node has it. */
  mines = false;
  /** What the node answers every transaction it is handed, while this is set. */
  refuses: string | undefined;
  /** How many of the next transactions it is handed the node keeps while its answer never comes back, as when the connection drops. */
  answersLost = 0;
  /** How many of the next transactions it is handed the node keeps while it answers that it knew them already. */
  knownAnswers = 0;
  /**
   * How the next transactions handed to the node fare before it sees them, one each: the connection is
   * refused, or the endpoint answers an HTTP error of this status.
   */
  readonly handOvers: ('refused connection' | number)[] = [];
  /** The transaction count it gives an account, where set: that of a node that has not seen every transaction another node took. */
  counts: number | undefined;
  readonly sent: Sent[] = [];
  readonly receipts = new Map<Hex, { block: bigint; status: Hex }>();
  /** How often each method was asked for. */
  readonly asked = new Map<string, number>();
  /** The transactions whose receipts were asked for since the latest block. */
  lookedFor: Hex[] = [];
  #polls = 0;

  /** A new block, `seconds` after the one before, that holds the transactions named. */
  mine(holds: Hex[] = [], seconds = 12n, status: Hex = '0x1'): void {
    this.number += 1n;
    this.time += seconds;
    for (const hash of holds) this.receipts.set(hash, { block: this.number, status });
    this.#polls = 0;
    this.lookedFor = [];
  }

  /**
   * Waits until whoever watches the chain has dealt with the latest block. A watcher asks for the
   * latest block, deals with it, and only then asks again, so the second time it asks it is done.
   */
  async watched(): Promise<void> {
    await until(() => this.#polls >= 2);
  }

  answer(method: string, params: unknown[]): unknown {
    this.asked.set(method, (this.asked.get(method) ?? 0) + 1);
    switch (method) {
      case 'eth_chainId':
        return quantity(foundry.id);
      case 'eth_blockNumber':
        return quantity(this.number);
      case 'eth_getBlockByNumber':
        if (params[0] === 'latest') this.#polls += 1;
        return {
          number: quantity(this.number),
          hash: WORD,
          parentHash: WORD,
          timestamp: quantity(this.time),
          baseFeePerGas: quantity(this.baseFee),
          gasLimit: quantity(30_000_000),
          gasUsed: '0x0',
          transactions: [],
        };
      case 'eth_maxPriorityFeePerGas':
        return quantity(this.tip);
      case 'eth_gasPrice':
        return quantity(this.baseFee + this.tip);
      case 'eth_blobBaseFee':
        return quantity(this.blobBaseFee);
      case 'eth_estimateGas':
        return quantity(this.gasEstimate);
      case 'eth_getBalance':
        return quantity(this.balance);
      case 'eth_getTransactionCount':
        return quantity(this.counts ?? Math.max(FIRST_NONCE, ...this.sent.map((tx) => tx.nonce + 1)));
      case 'eth_sendRawTransaction':
        return this.#take(params[0] as Hex);
      case 'eth_getTransactionReceipt': {
        const hash = params[0] as Hex;
        this.lookedFor.push(hash);
        const receipt = this.receipts.get(hash);
        if (!receipt) return null;
        return {
          transactionHash: hash,
          blockNumber: quantity(receipt.block),
          blockHash: WORD,
          status: receipt.status,
          gasUsed: quantity(90_000),
          cumulativeGasUsed: quantity(90_000),
          effectiveGasPrice: quantity(this.baseFee),
          transactionIndex: '0x0',
          logs: [],
          type: '0x3',
        };
      }
      case 'eth_getTransactionByHash': {
        const tx = this.sent.find((each) => each.hash === params[0]);
        if (!tx) return null;
        const receipt = this.receipts.get(tx.hash);
        return {
          hash: tx.hash,
          nonce: quantity(tx.nonce),
          to: tx.to,
          input: tx.data,
          gas: quantity(tx.gas),
          value: '0x0',
          type: tx.type === 'eip1559' ? '0x2' : '0x3',
          blockNumber: receipt ? quantity(receipt.block) : null,
          blockHash: receipt ? WORD : null,
          transactionIndex: receipt ? '0x0' : null,
        };
      }
      default:
        throw new Refusal(`The method ${method} is not served`, -32601);
    }
  }

  /**
   * Takes a transaction: one that carries no blob as it was signed, and a blob transaction in the form
   * with cell proofs, its fields, then a version, the blobs, their commitments and the proofs.
   */
  #take(raw: Hex): Hex {
    if (this.refuses) throw new Refusal(this.refuses);
    let signed: Hex = raw;
    let beside: Hex = '0x';
    if (raw.startsWith('0x03')) {
      const [fields, ...rest] = fromRlp(`0x${raw.slice(4)}`, 'hex') as [Hex[], ...Hex[][]];
      signed = `0x03${toRlp(fields).slice(2)}`;
      beside = toRlp(rest);
    }
    const tx = parseTransaction(signed);
    const hash = keccak256(signed);
    this.sent.push({
      hash,
      type: tx.type,
      nonce: tx.nonce!,
      gas: tx.gas!,
      tip: tx.maxPriorityFeePerGas!,
      maxFee: tx.maxFeePerGas!,
      blobFee: tx.maxFeePerBlobGas ?? 0n,
      to: tx.to!,
      data: tx.data!,
      blobHashes: tx.blobVersionedHashes ?? [],
      beside,
    });
    if (this.mines) this.mine([hash]);
    if (this.knownAnswers > 0) {
      this.knownAnswers -= 1;
      throw new Refusal('already known');
    }
    return hash;
  }
}

/** Puts a stand-in node behind `fetch`, where the clients' connection asks it. */
function behindFetch(node: EvmNode): EvmNode {
  const answer = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params?: unknown[] };
    const fails = method === 'eth_sendRawTransaction' ? node.handOvers.shift() : undefined;
    if (fails !== undefined) {
      node.asked.set(method, (node.asked.get(method) ?? 0) + 1);
      // A refused connection carries no request, and an endpoint's error answer comes before the node's.
      if (fails === 'refused connection') throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }) });
      return new Response('upstream failure', { status: fails });
    }
    let result: unknown;
    try {
      result = node.answer(method, params ?? []);
    } catch (err) {
      return Response.json({ jsonrpc: '2.0', id, error: { code: err instanceof Refusal ? err.code : -32603, message: (err as Error).message } });
    }
    if (method === 'eth_sendRawTransaction' && node.answersLost > 0) {
      node.answersLost -= 1;
      // The node has the transaction, and the connection drops before its answer comes back.
      throw new TypeError('fetch failed');
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  };
  vi.stubGlobal('fetch', vi.fn(answer));
  return node;
}

/** A connection to the stand-in node, on a chain whose nodes take cell proofs, that asks for news every millisecond. */
function connection(): Evm {
  const publicClient = createPublicClient({ chain: foundry, transport: http(NODE_URL), pollingInterval: 1 });
  return {
    url: NODE_URL,
    chain: foundry,
    publicClient,
    account: (index) => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index }),
    fromBlock: 0n,
    logs: async () => [],
    blobs: { blob: () => Promise.reject(new Error('No test here reads a blob')) },
    fusaka: true,
  };
}

/** Each test sends from an account of its own: what the connection remembers of a sender outlasts a test. */
const account = (index: number): HDAccount => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: index });

/** What a send throws. */
const failureOf = (sending: Promise<unknown>): Promise<unknown> =>
  sending.then(
    () => {
      throw new Error('The call went through');
    },
    (err: unknown) => err,
  );

const prover: BlobProver = {
  commitment: () => new Uint8Array(G1_SIZE).fill(7),
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => Array.from({ length: CELLS_PER_BLOB }, (_, i) => new Uint8Array(G1_SIZE).fill(i)),
  pointProof: () => {
    throw new Error('No test here opens an element');
  },
};
const abi = [{ type: 'function', name: 'post', stateMutability: 'nonpayable', inputs: [{ name: 'epoch', type: 'uint256' }], outputs: [] }] as const satisfies Abi;
const call: ContractCall = {
  address: '0x00000000000000000000000000000000000c0de5',
  abi,
  functionName: 'post',
  args: [5n],
  blob: { data: `0x${bytesToHex(encodeBlob(new Uint8Array([1, 2, 3])))}`, prover },
};
/** The gas limit a call gets whose estimate is the stand-in node's. */
const GAS = 250_000n;
/** A cap under which a call of that gas limit may tip 16 gwei for each unit of gas. */
const CAP = GAS * 16n * GWEI;

afterEach(() => vi.unstubAllGlobals());

describe('a call that carries a blob and has a ladder', () => {
  it('is sent once when it lands at once', async () => {
    const node = behindFetch(new EvmNode());
    node.mines = true;
    const hash = await sendCall(connection(), account(1), call, { reprice: { deadline: node.time + 120n, cap: CAP } });
    expect(node.sent.map((tx) => tx.hash)).toEqual([hash]);
    expect(node.sent[0]!.gas).toBe(GAS);
  });

  it('is sent again under the same nonce while it does not land, each fee at least doubled, up to the cap and never past it', async () => {
    const node = behindFetch(new EvmNode());
    let landedAt: bigint | undefined;
    const reprice: Repricing = { deadline: node.time + 120n, cap: CAP, landed: (tip) => (landedAt = tip) };
    const sending = sendCall(connection(), account(2), call, { reprice });
    await until(() => node.sent.length === 1);
    // The steps are due 32, 64 and 96 seconds after the hand-over: at the third, the sixth and the
    // eighth block. The tenth block is at the deadline.
    const versions: number[] = [];
    for (let block = 1; block <= 11; block++) {
      node.mine();
      await node.watched();
      versions.push(node.sent.length);
    }
    expect(versions).toEqual([1, 1, 2, 2, 2, 3, 3, 4, 4, 4, 4]);

    // One nonce, one call, and one blob with its commitment and proofs: a version differs from another in its fees alone.
    const [first, second] = node.sent as [Sent, Sent];
    for (const version of node.sent) {
      expect([version.nonce, version.gas, version.to, version.data]).toEqual([FIRST_NONCE, GAS, first.to, first.data]);
      expect(version.blobHashes).toEqual(first.blobHashes);
      expect(version.beside).toBe(first.beside);
    }
    expect(new Set(node.sent.map((version) => version.hash)).size).toBe(4);
    expect(node.sent.map((version) => version.tip)).toEqual([node.tip, GWEI, 4n * GWEI, 16n * GWEI]);
    node.sent.slice(1).forEach((version, i) => {
      const before = node.sent[i]!;
      expect(version.tip >= 2n * before.tip).toBe(true);
      expect(version.maxFee >= 2n * before.maxFee).toBe(true);
      expect(version.blobFee >= 2n * before.blobFee).toBe(true);
    });
    // The last step tips the whole cap over the gas limit, and no version tips more.
    expect(node.sent.map((version) => version.tip * version.gas <= CAP)).toEqual([true, true, true, true]);
    expect(node.sent[3]!.tip * GAS).toBe(CAP);

    // A block takes the second version, not the last one, and the call returns with that one.
    node.mine([second.hash]);
    expect(await sending).toBe(second.hash);
    expect(landedAt).toBe(GWEI);
  });

  it('is not raised once its deadline has come, and its last version is left to land', async () => {
    const node = behindFetch(new EvmNode());
    const sending = sendCall(connection(), account(3), call, { reprice: { deadline: node.time + 120n, cap: CAP } });
    await until(() => node.sent.length === 1);
    // The next block is at the deadline, by when every step is due.
    node.mine([], 120n);
    await node.watched();
    node.mine();
    await node.watched();
    expect(node.sent).toHaveLength(1);
    // It lands late and reverts, as a call with no ladder does. The error says what the version a block
    // took used and offered, which is what it paid its block's builder at the most.
    const reverted = sending.then(
      () => undefined,
      (err: unknown) => err,
    );
    node.mine([node.sent[0]!.hash], 12n, '0x0');
    const err = await reverted;
    expect(err).toBeInstanceOf(RevertedCallError);
    expect((err as RevertedCallError).message).toBe(`post reverted in block ${node.number}`);
    expect([(err as RevertedCallError).tip, (err as RevertedCallError).receipt.gasUsed]).toEqual([node.tip, 90_000n]);
  });

  it('does not take a step its sender\'s balance does not cover, and takes it once the balance does', async () => {
    const node = behindFetch(new EvmNode());
    // Enough for the first version at the most it can cost, and not for the step after it.
    node.balance = GAS * 2n * GWEI;
    const sending = sendCall(connection(), account(4), call, { reprice: { deadline: node.time + 120n, cap: CAP } });
    await until(() => node.sent.length === 1);
    for (let block = 1; block <= 4; block++) {
      node.mine();
      await node.watched();
    }
    // The first step was due at the third block and at the fourth, and the balance was read for it both times.
    expect(node.sent).toHaveLength(1);
    expect(node.asked.get('eth_getBalance')).toBe(2);
    node.balance = 10n ** 18n;
    node.mine();
    await node.watched();
    expect(node.sent.map((version) => version.tip)).toEqual([node.tip, GWEI]);
    node.mine([node.sent[1]!.hash]);
    expect(await sending).toBe(node.sent[1]!.hash);
  });

  it('raises a sender\'s calls in the order of their nonces, and none behind one whose step could not be taken', async () => {
    const node = behindFetch(new EvmNode());
    const evm = connection();
    const options = { reprice: { deadline: node.time + 120n, cap: CAP } };
    const sending = [sendCall(evm, account(5), call, options), sendCall(evm, account(5), call, options)];
    await until(() => node.sent.length === 2);
    const [lower, higher] = [FIRST_NONCE, FIRST_NONCE + 1];
    for (let block = 1; block <= 5; block++) {
      node.mine();
      await node.watched();
    }
    // Both took their first step at the third block.
    expect(node.sent.map((tx) => tx.nonce)).toEqual([lower, higher, lower, higher]);

    // At the sixth block the second step is due, and the node refuses the lower call's. The higher call's is not tried.
    node.refuses = 'replacement transaction underpriced';
    node.mine();
    await node.watched();
    expect(node.asked.get('eth_sendRawTransaction')).toBe(5);
    expect(node.sent).toHaveLength(4);

    // The step is tried again at the next block. The version the node refused is not waited for:
    // each call is looked for by the two versions the node has.
    node.refuses = undefined;
    node.mine();
    await node.watched();
    expect(node.lookedFor).toHaveLength(4);
    expect(node.sent.map((tx) => tx.nonce)).toEqual([lower, higher, lower, higher, lower, higher]);
    expect(node.sent.slice(4).map((tx) => tx.tip)).toEqual([4n * GWEI, 4n * GWEI]);

    node.mine(node.sent.slice(4).map((tx) => tx.hash));
    expect(await Promise.all(sending)).toEqual(node.sent.slice(4).map((tx) => tx.hash));
  });

  it('starts at the tip its caller names, and at the cap when it is handed over late, and never above the cap', async () => {
    const node = behindFetch(new EvmNode());
    node.mines = true;
    const evm = connection();
    await sendCall(evm, account(6), call, { reprice: { deadline: node.time + 120n, cap: CAP, startTip: 3n * GWEI } });
    // Closer to its deadline than the cap is due before it, a call offers the cap at once.
    await sendCall(evm, account(6), call, { reprice: { deadline: node.time + CAP_LEAD_SECONDS, cap: CAP } });
    await sendCall(evm, account(6), call, { reprice: { deadline: node.time + 120n, cap: CAP, startTip: 40n * GWEI } });
    expect(node.sent.map((tx) => tx.tip)).toEqual([3n * GWEI, 16n * GWEI, 16n * GWEI]);
    // Above its tip, a first version offers what a call with no ladder does: the node's base fee and a fifth.
    expect(node.sent[0]!.maxFee).toBe((node.baseFee * 12n) / 10n + 3n * GWEI);
    expect(node.sent[0]!.blobFee).toBe(2n * node.blobBaseFee + 1n);
  });

  it('gives up when no block takes it, and names every version that can still land', async () => {
    const node = behindFetch(new EvmNode());
    const sending = sendCall(connection(), account(7), call, { reprice: { deadline: node.time + 30n, cap: CAP, receiptWaitMs: 20 } });
    const failure = sending.then(
      () => undefined,
      (err: unknown) => err,
    );
    await until(() => node.sent.length === 1);
    // Every step is due at the first block, and the call goes straight to the cap.
    node.mine();
    await node.watched();
    expect(node.sent.map((tx) => tx.tip)).toEqual([node.tip, 16n * GWEI]);
    // The next block is past the deadline, and the wait ends a moment later.
    node.mine([], 24n);
    const err = await failure;
    expect(err).toBeInstanceOf(UnconfirmedCallError);
    expect((err as UnconfirmedCallError).hashes).toEqual(node.sent.map((tx) => tx.hash));
    expect((err as UnconfirmedCallError).hash).toBe(node.sent[1]!.hash);
    expect((err as UnconfirmedCallError).message).toContain(`post was sent as ${node.sent[0]!.hash}, ${node.sent[1]!.hash}, and no receipt came`);
  });

  it('is watched and raised under its nonce when the node took its first version and the answer never came, and the next call takes the next nonce', async () => {
    const node = behindFetch(new EvmNode());
    const evm = connection();
    const reprice: Repricing = { deadline: node.time + 120n, cap: CAP };
    node.answersLost = 1;
    const sending = sendCall(evm, account(11), call, { reprice });
    await until(() => node.sent.length === 1);
    // The sender's next call reads its count from a node that has not seen the first, and still goes out
    // under the next nonce: the first call keeps its own.
    node.counts = FIRST_NONCE;
    const next = sendCall(evm, account(11), call, { reprice });
    await until(() => node.sent.length === 2);
    expect(node.sent.map((tx) => tx.nonce)).toEqual([FIRST_NONCE, FIRST_NONCE + 1]);
    // Both are raised at their first step, each under its own nonce.
    for (let block = 1; block <= 3; block++) {
      node.mine();
      await node.watched();
    }
    expect(node.sent.map((tx) => [tx.nonce, tx.tip])).toEqual([
      [FIRST_NONCE, node.tip],
      [FIRST_NONCE + 1, node.tip],
      [FIRST_NONCE, GWEI],
      [FIRST_NONCE + 1, GWEI],
    ]);
    // The first call is waited for as any other, and returns once a block takes a version of it.
    node.mine(node.sent.slice(2).map((tx) => tx.hash));
    expect(await Promise.all([sending, next])).toEqual(node.sent.slice(2).map((tx) => tx.hash));
  });
});

describe('a call that carries no blob and has a ladder', () => {
  const { blob: _, ...plain } = call;

  it('is sent again under the same nonce while it does not land, as a transaction with no blob, each fee at least a tenth above the last, up to the cap and never past its deadline', async () => {
    const node = behindFetch(new EvmNode());
    // Enough for the most the cap's version can cost, its gas at its fee per gas, and not a wei more: no
    // blob gas is counted.
    node.balance = GAS * 18n * GWEI;
    let landedAt: bigint | undefined;
    // A quarter of the cap, a third, a half and the cap: steps closer to each other than the doubling a
    // call that carries a blob raises by.
    const reprice: Repricing = { deadline: node.time + 120n, cap: CAP, steps: [4n, 3n, 2n, 1n], landed: (tip) => (landedAt = tip) };
    const sending = sendCall(connection(), account(8), plain, { reprice });
    await until(() => node.sent.length === 1);
    // The steps are due 24, 48, 72 and 96 seconds after the hand-over: at the second, the fourth, the
    // sixth and the eighth block. The tenth block is at the deadline.
    const versions: number[] = [];
    for (let block = 1; block <= 11; block++) {
      node.mine();
      await node.watched();
      versions.push(node.sent.length);
    }
    expect(versions).toEqual([1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 5]);

    // One nonce, one call and one gas limit, and no blob: a version differs from another in its fees alone.
    const [first, , third] = node.sent as [Sent, Sent, Sent];
    for (const version of node.sent) {
      expect([version.type, version.nonce, version.gas, version.to, version.data]).toEqual(['eip1559', FIRST_NONCE, GAS, first.to, first.data]);
      expect([version.blobHashes, version.beside]).toEqual([[], '0x']);
    }
    expect(new Set(node.sent.map((version) => version.hash)).size).toBe(5);
    expect(node.sent.map((version) => version.tip)).toEqual([node.tip, 4n * GWEI, (16n * GWEI) / 3n, 8n * GWEI, 16n * GWEI]);
    node.sent.slice(1).forEach((version, i) => {
      const before = node.sent[i]!;
      expect(version.tip * 100n >= before.tip * (100n + MIN_PLAIN_RAISE_PERCENT)).toBe(true);
      expect(version.maxFee * 100n >= before.maxFee * (100n + MIN_PLAIN_RAISE_PERCENT)).toBe(true);
    });
    // The last step tips the whole cap over the gas limit, and no version tips more.
    expect(node.sent.map((version) => version.tip * version.gas <= CAP)).toEqual([true, true, true, true, true]);
    expect(node.sent[4]!.tip * GAS).toBe(CAP);

    // A block takes the third version, and the call returns with that one.
    node.mine([third.hash]);
    expect(await sending).toBe(third.hash);
    expect(landedAt).toBe((16n * GWEI) / 3n);
  });

  it('is handed over again, the same bytes, at each new block until the node takes it, where the node refuses it while a blob transaction of its sender waits', async () => {
    const node = behindFetch(new EvmNode());
    node.refuses = 'address already reserved';
    const sending = sendCall(connection(), account(12), plain, { reprice: { deadline: node.time + 120n, cap: CAP } });
    await until(() => (node.asked.get('eth_sendRawTransaction') ?? 0) >= 1);
    expect(node.sent).toHaveLength(0);
    // At the next block the node does not know it, and takes the same transaction handed over again.
    node.refuses = undefined;
    node.mine();
    await node.watched();
    expect(node.sent.map((tx) => [tx.type, tx.nonce, tx.tip])).toEqual([['eip1559', FIRST_NONCE, node.tip]]);
    // Once the node knows it, it is not handed over again.
    const handedOver = node.asked.get('eth_sendRawTransaction');
    node.mine();
    await node.watched();
    expect(node.asked.get('eth_sendRawTransaction')).toBe(handedOver);
    node.mine([node.sent[0]!.hash]);
    expect(await sending).toBe(node.sent[0]!.hash);
  });

  it('leaves the call with no node where the node refuses it for what it is', async () => {
    const node = behindFetch(new EvmNode());
    node.refuses = 'insufficient funds for gas * price + value: balance 0, tx cost 2500000000000000, overshot 2500000000000000';
    expect(await failureOf(sendCall(connection(), account(13), plain, { reprice: { deadline: node.time + 120n, cap: CAP } }))).toBeInstanceOf(NotSentError);
    expect(node.asked.get('eth_getTransactionReceipt')).toBeUndefined();
  });
});

describe('a call that carries no blob and has no ladder', () => {
  const { blob: _, ...plain } = call;

  it("is sent once, at the fees the node's prices give, however long it waits", async () => {
    const node = behindFetch(new EvmNode());
    const sending = sendCall(connection(), account(14), plain);
    await until(() => node.sent.length === 1);
    for (let block = 1; block <= 4; block++) {
      node.mine();
      await sleep(20);
    }
    expect(node.sent).toHaveLength(1);
    const only = node.sent[0]!;
    expect([only.type, only.nonce, only.gas]).toEqual(['eip1559', FIRST_NONCE, GAS]);
    expect([only.tip, only.maxFee]).toEqual([node.tip, (node.baseFee * 12n) / 10n + node.tip]);
    // Its sender's balance is of no interest to it.
    expect(node.asked.get('eth_getBalance')).toBeUndefined();
    node.mine([only.hash]);
    expect(await sending).toBe(only.hash);
  });
});

describe('a call that carries a blob and has no ladder', () => {
  it('is sent once, at the fees the node\'s prices give, however long it waits', async () => {
    const node = behindFetch(new EvmNode());
    const sending = sendCall(connection(), account(9), call);
    await until(() => node.sent.length === 1);
    for (let block = 1; block <= 4; block++) {
      node.mine();
      await sleep(20);
    }
    expect(node.sent).toHaveLength(1);
    const only = node.sent[0]!;
    expect([only.nonce, only.gas]).toEqual([FIRST_NONCE, GAS]);
    expect([only.tip, only.maxFee, only.blobFee]).toEqual([node.tip, (node.baseFee * 12n) / 10n + node.tip, 2n * node.blobBaseFee + 1n]);
    // Its sender's balance is of no interest to it.
    expect(node.asked.get('eth_getBalance')).toBeUndefined();
    node.mine([only.hash]);
    expect(await sending).toBe(only.hash);
  });

  it('is not estimated when its caller has set its gas', async () => {
    const node = behindFetch(new EvmNode());
    node.mines = true;
    const hash = await sendCall(connection(), account(10), call, { gas: 123_456n });
    expect(node.asked.get('eth_estimateGas')).toBeUndefined();
    expect(node.sent.map((tx) => [tx.hash, tx.gas])).toEqual([[hash, 123_456n]]);
  });
});

describe("what the node answers a call's first version", () => {
  /** A ladder for a call handed over at the stand-in node's time, with two minutes to its deadline. */
  const ladderAt = (node: EvmNode): { reprice: Repricing } => ({ reprice: { deadline: node.time + 120n, cap: CAP } });

  it('leaves the call with no node where the node refuses it for what it is, and the next call takes its nonce', async () => {
    const node = behindFetch(new EvmNode());
    const evm = connection();
    const refusals = [
      'insufficient funds for gas * price + value: balance 0, tx cost 2500000000000000, overshot 2500000000000000',
      'intrinsic gas too low: gas 21000, minimum needed 53000',
      'max fee per gas less than block base fee: address 0x00000000000000000000000000000000000c0de5, maxFeePerGas: 1, baseFee: 7',
      'max fee per blob gas less than block blob gas fee',
      'rlp: expected input list for types.BlobTx',
    ];
    for (const [i, refusal] of refusals.entries()) {
      node.refuses = refusal;
      const err = await failureOf(sendCall(evm, account(20 + i), call, ladderAt(node)));
      expect(err).toBeInstanceOf(NotSentError);
      expect((err as NotSentError).message).toContain(refusal.split(':')[0]);
    }
    // None of them is waited for.
    expect(node.asked.get('eth_getTransactionReceipt')).toBeUndefined();
    node.refuses = undefined;
    node.mines = true;
    await sendCall(evm, account(20), call, ladderAt(node));
    expect(node.sent.map((tx) => tx.nonce)).toEqual([FIRST_NONCE]);
  });

  it('leaves the call with no node where the connection is refused or the endpoint refuses the request with an HTTP error of the 4xx class', async () => {
    const node = behindFetch(new EvmNode());
    const evm = connection();
    for (const [i, fails] of (['refused connection', 429, 413] as const).entries()) {
      node.handOvers.push(fails);
      expect(await failureOf(sendCall(evm, account(30 + i), call, ladderAt(node)))).toBeInstanceOf(NotSentError);
    }
    expect(node.asked.get('eth_sendRawTransaction')).toBe(3);
    expect(node.sent).toHaveLength(0);
    expect(node.asked.get('eth_getTransactionReceipt')).toBeUndefined();
  });

  it('is waited for as handed over where the node answers that it knows it already', async () => {
    const node = behindFetch(new EvmNode());
    node.knownAnswers = 1;
    const sending = sendCall(connection(), account(40), call, ladderAt(node));
    await until(() => node.sent.length === 1);
    node.mine();
    await node.watched();
    // The node holds it, so it is not handed over again.
    expect(node.asked.get('eth_sendRawTransaction')).toBe(1);
    node.mine([node.sent[0]!.hash]);
    expect(await sending).toBe(node.sent[0]!.hash);
  });

  it('is waited for, and handed over again at each new block until the node knows it, where the endpoint answers an HTTP error of the 5xx class', async () => {
    const node = behindFetch(new EvmNode());
    // A gateway gives the error, and the node behind it never saw the transaction.
    node.handOvers.push(502);
    const sending = sendCall(connection(), account(41), call, ladderAt(node));
    await until(() => node.asked.get('eth_sendRawTransaction') === 1);
    expect(node.sent).toHaveLength(0);
    // At the next block the node does not know it, and is handed the same transaction again.
    node.mine();
    await node.watched();
    expect(node.asked.get('eth_sendRawTransaction')).toBe(2);
    expect(node.sent).toHaveLength(1);
    // Once the node knows it, it is not handed over again.
    node.mine();
    await node.watched();
    expect(node.asked.get('eth_sendRawTransaction')).toBe(2);
    node.mine([node.sent[0]!.hash]);
    expect(await sending).toBe(node.sent[0]!.hash);
  });

  it('is waited for, and handed over again until the node takes it, where the node refuses it while another transaction holds its nonce, or says nothing of it', async () => {
    for (const [i, refusal] of ['replacement transaction underpriced', 'nonce too low: next nonce 8, tx nonce 7', 'address already reserved'].entries()) {
      const node = behindFetch(new EvmNode());
      node.refuses = refusal;
      const sending = sendCall(connection(), account(42 + i), call, ladderAt(node));
      await until(() => node.asked.get('eth_sendRawTransaction') === 1);
      expect(node.sent).toHaveLength(0);
      // At the next block the node takes it.
      node.refuses = undefined;
      node.mine();
      await node.watched();
      expect(node.sent).toHaveLength(1);
      node.mine([node.sent[0]!.hash]);
      expect(await sending).toBe(node.sent[0]!.hash);
    }
  });
});

describe('a call with no ladder whose transaction the node does not take', () => {
  const { blob: _, ...plain } = call;

  it('was not sent where the node refused it for what it is, and failed as the node answered where the answer says nothing of it', async () => {
    const node = behindFetch(new EvmNode());
    node.refuses = 'insufficient funds for gas * price + value';
    expect(await failureOf(sendCall(connection(), account(50), plain))).toBeInstanceOf(NotSentError);
    expect(await failureOf(sendCall(connection(), account(51), call))).toBeInstanceOf(NotSentError);
    node.refuses = 'transaction underpriced';
    const err = await failureOf(sendCall(connection(), account(52), plain));
    expect(err).not.toBeInstanceOf(NotSentError);
    expect((err as Error).message).toContain('transaction underpriced');
  });
});

describe("what a node's answer to a transaction says of it", () => {
  /** A node's JSON-RPC answer with `message`, in an HTTP answer of `status` where one is named. */
  const answered = (message: string, status?: number): RpcRequestError =>
    new RpcRequestError({ body: {}, error: { code: -32000, message }, url: NODE_URL, ...(status === undefined ? {} : { status }) });

  it('is read from the texts of the nodes, whatever their case', () => {
    const texts: [string, ReturnType<typeof handOverOf>][] = [
      // geth and reth
      ['already known', 'taken'],
      ['nonce too low: next nonce 8, tx nonce 7', 'nonce taken'],
      ['replacement transaction underpriced', 'nonce taken'],
      ['insufficient funds for gas * price + value: balance 0, tx cost 10, overshot 10', 'not sent'],
      ['intrinsic gas too low: gas 21000, minimum needed 22000', 'not sent'],
      ['max fee per gas less than block base fee: address 0x0, maxFeePerGas: 1, baseFee: 7', 'not sent'],
      ['max fee per blob gas less than block blob gas fee: address 0x0 blobGasFeeCap: 1, blobBaseFee: 2', 'not sent'],
      ['transaction underpriced: tip needed 2, tip permitted 1', 'unknown'],
      ['address already reserved', 'unknown'],
      ['nonce too high: tx nonce 9, gapped nonce 8', 'unknown'],
      // Nethermind
      ['AlreadyKnown', 'taken'],
      ['OldNonce, Current nonce: 8, nonce of rejected tx: 7', 'nonce taken'],
      ['InsufficientFunds, Account balance: 0, cumulative cost: 10', 'not sent'],
      // Besu
      ['Known transaction', 'taken'],
      ['Nonce too low', 'nonce taken'],
      ['Upfront cost exceeds account balance', 'not sent'],
      ['Gas price below current base fee', 'not sent'],
      // Erigon
      ['existing tx with same hash', 'taken'],
      ['could not replace existing tx', 'nonce taken'],
      ['insufficient funds', 'not sent'],
      // A text of nobody's.
      ['unknown transaction type', 'unknown'],
    ];
    expect(texts.map(([text]) => [text, handOverOf(new InvalidInputRpcError(answered(text)))])).toEqual(texts);
  });

  it('is that it reached no node where the connection was refused or the endpoint answered an HTTP error of the 4xx class, and nothing where it answered one of the 5xx class or none', () => {
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' }) });
    expect(handOverOf(new HttpRequestError({ body: {}, url: NODE_URL, cause: refused }))).toBe('not sent');
    expect(handOverOf(new HttpRequestError({ body: {}, url: NODE_URL, status: 429 }))).toBe('not sent');
    expect(handOverOf(answered('rate limit reached', 429))).toBe('not sent');
    // The node's own words decide first.
    expect(handOverOf(answered('already known', 400))).toBe('taken');
    expect(handOverOf(answered('insufficient funds', 502))).toBe('not sent');
    expect(handOverOf(new HttpRequestError({ body: {}, url: NODE_URL, status: 502 }))).toBe('unknown');
    expect(handOverOf(answered('upstream timed out', 504))).toBe('unknown');
    expect(handOverOf(new TimeoutError({ body: {}, url: NODE_URL }))).toBe('unknown');
    expect(handOverOf(new HttpRequestError({ body: {}, url: NODE_URL, cause: new TypeError('fetch failed') }))).toBe('unknown');
    expect(handOverOf(new Error('socket hang up'))).toBe('unknown');
  });
});

describe('the plan of a ladder', () => {
  /** A call whose deadline is 120 seconds after it is handed over at time 1,000, and whose cap lets it tip 16 gwei. */
  const reprice: Repricing = { deadline: 1_120n, cap: CAP };
  const capTip = 16n * GWEI;
  const tipsOf = (shaped: Repricing, suggested: bigint): bigint[] => ladderPlan(shaped, capTip, suggested, 1_000n).later.map((step) => step.tip);

  it('spreads a sixteenth of the cap, a quarter and the cap between the hand-over and two slots before the deadline', () => {
    expect(ladderPlan(reprice, capTip, GWEI / 10n, 1_000n)).toEqual({
      tip: GWEI / 10n,
      later: [
        { tip: GWEI, at: 1_032n },
        { tip: 4n * GWEI, at: 1_064n },
        { tip: 16n * GWEI, at: 1_096n },
      ],
    });
  });

  it('takes its steps and the time the cap is due from its caller', () => {
    expect(ladderPlan({ ...reprice, steps: [8n, 2n], capLeadSeconds: 60n }, capTip, GWEI / 10n, 1_000n).later).toEqual([
      { tip: 2n * GWEI, at: 1_030n },
      { tip: 8n * GWEI, at: 1_060n },
    ]);
  });

  it('leaves out a step that is not a replacement\'s raise above what is offered before it, and keeps the cap', () => {
    // The node suggests more than the first step, and more than half the second.
    expect(tipsOf(reprice, 3n * GWEI)).toEqual([16n * GWEI]);
    // Steps closer to each other than the raise: counting down from the cap, a step stays only where
    // the raise above it still fits under the step kept after it.
    const close: Repricing = { ...reprice, steps: [4n, 3n, 2n, 1n] };
    expect(tipsOf(close, GWEI)).toEqual([4n * GWEI, 8n * GWEI, 16n * GWEI]);
    expect(tipsOf({ ...close, minRaisePercent: 150n }, GWEI)).toEqual([capTip / 3n, 16n * GWEI]);
    expect(tipsOf({ ...close, minRaisePercent: 10n }, GWEI)).toEqual([4n * GWEI, capTip / 3n, 8n * GWEI, 16n * GWEI]);
  });

  it('never offers more than the cap, and nothing after a first version the cap is less than a raise above', () => {
    expect(ladderPlan({ ...reprice, startTip: 40n * GWEI }, capTip, GWEI, 1_000n)).toEqual({ tip: capTip, later: [] });
    expect(ladderPlan({ ...reprice, startTip: 9n * GWEI }, capTip, GWEI, 1_000n)).toEqual({ tip: 9n * GWEI, later: [] });
    expect(ladderPlan(reprice, capTip, 9n * GWEI, 1_000n)).toEqual({ tip: 9n * GWEI, later: [] });
  });

  it('starts a call handed over late at the cap, and at no step once its deadline has come', () => {
    expect(ladderPlan(reprice, capTip, GWEI / 10n, 1_100n)).toEqual({ tip: capTip, later: [] });
    expect(ladderPlan(reprice, capTip, GWEI / 10n, 1_120n)).toEqual({ tip: GWEI / 10n, later: [] });
  });

  it('refuses a step that is more than the cap', () => {
    expect(() => ladderPlan({ ...reprice, steps: [4n, 0n] }, capTip, GWEI, 1_000n)).toThrow(/one or more/);
  });
});
