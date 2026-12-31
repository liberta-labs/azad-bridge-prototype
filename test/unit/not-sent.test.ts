// When a call that failed is known never to have reached a node (`NotSentError`, thrown by sendCall in
// src/evm.ts). A caller that kept something for the call alone, such as a signer's fresh list of keys
// for a reveal, lets it go on that error and on no other. The node here is made up, and answers no
// request over the network.
import type { Abi } from 'viem';
import { mnemonicToAccount, type HDAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';
import { describe, expect, it } from 'vitest';
import { CELLS_PER_BLOB, encodeBlob, G1_SIZE, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { ANVIL_MNEMONIC, NotSentError, sendCall, UnconfirmedCallError, type ContractCall, type Evm } from '../../src/evm.ts';

/** What the made-up node answers each request with. A test names the answers that differ. */
type Answers = Record<string, () => Promise<unknown>>;

/** A connection to a made-up node on a chain whose nodes take cell proofs, and the requests the node was asked for, in order. */
function nodeWhere(differs: Answers = {}): { evm: Evm; asked: string[] } {
  const asked: string[] = [];
  const answers: Answers = {
    estimateContractGas: async () => 100_000n,
    getTransactionCount: async () => 7,
    getBlock: async () => ({ number: 100n, timestamp: 1_000n, baseFeePerGas: 10n ** 9n }),
    estimateFeesPerGas: async () => ({ maxFeePerGas: 2n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 8n }),
    getBlobBaseFee: async () => 10n,
    sendRawTransaction: async () => `0x${'11'.repeat(32)}`,
    getTransactionReceipt: async () => {
      throw new Error('Transaction receipt could not be found');
    },
    ...differs,
  };
  const publicClient = Object.fromEntries(
    Object.entries(answers).map(([request, answer]) => [
      request,
      async () => {
        asked.push(request);
        return answer();
      },
    ]),
  );
  return { evm: { url: 'http://node.test', chain: foundry, publicClient: { ...publicClient, pollingInterval: 1 }, fusaka: true } as unknown as Evm, asked };
}

/** Each test sends from an account of its own: what the connection remembers of a sender outlasts a test. */
const account = (index: number): HDAccount => mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 60 + index });

// A stand-in for the KZG library: bytes of the sizes a node's wire format asks for.
const prover: BlobProver = {
  commitment: () => new Uint8Array(G1_SIZE).fill(7),
  blobProof: () => new Uint8Array(G1_SIZE),
  cellProofs: () => Array.from({ length: CELLS_PER_BLOB }, (_, i) => new Uint8Array(G1_SIZE).fill(i)),
  pointProof: () => {
    throw new Error('No test here opens an element');
  },
};
const abi = [{ type: 'function', name: 'reveal', stateMutability: 'nonpayable', inputs: [{ name: 'epoch', type: 'uint256' }], outputs: [] }] as const satisfies Abi;
const plain: ContractCall = { address: '0x00000000000000000000000000000000000c0de5', abi, functionName: 'reveal', args: [5n] };
const withBlob: ContractCall = { ...plain, blob: { data: `0x${bytesToHex(encodeBlob(new Uint8Array([1, 2, 3])))}`, prover } };

/** What a send throws. */
const failureOf = (sending: Promise<unknown>): Promise<unknown> =>
  sending.then(
    () => {
      throw new Error('The call went through');
    },
    (err: unknown) => err,
  );

describe('a call that failed', () => {
  it('was not sent when its estimate refused it', async () => {
    const refusal = new Error('execution reverted: Selection__NotRanked()');
    for (const [i, call] of [plain, withBlob].entries()) {
      const { evm, asked } = nodeWhere({
        estimateContractGas: async () => {
          throw refusal;
        },
      });
      const err = await failureOf(sendCall(evm, account(i), call));
      expect(err).toBeInstanceOf(NotSentError);
      expect((err as NotSentError).cause).toBe(refusal);
      expect((err as NotSentError).message).toBe('reveal was not sent: execution reverted: Selection__NotRanked()');
      expect(asked).not.toContain('sendRawTransaction');
    }
  });

  it('was not sent when the read of its account nonce failed', async () => {
    const { evm, asked } = nodeWhere({
      getTransactionCount: async () => {
        throw new Error('fetch failed');
      },
    });
    const err = await failureOf(sendCall(evm, account(2), withBlob));
    expect(err).toBeInstanceOf(NotSentError);
    expect(asked.at(-1)).toBe('getTransactionCount');
  });

  it('was not sent when a read of the fees for its first version failed', async () => {
    // The first version of a call with a ladder is priced from these reads before it is signed.
    for (const [i, read] of ['getBlock', 'estimateFeesPerGas', 'getBlobBaseFee'].entries()) {
      const { evm, asked } = nodeWhere({
        [read]: async () => {
          throw new Error('HTTP request failed. Status: 429');
        },
      });
      const err = await failureOf(sendCall(evm, account(4 + i), withBlob, { gas: 100_000n, reprice: { deadline: 1_120n, cap: 10n ** 15n } }));
      expect(err).toBeInstanceOf(NotSentError);
      expect((err as NotSentError).message).toBe('reveal was not sent: HTTP request failed. Status: 429');
      expect(asked).not.toContain('sendRawTransaction');
    }
  });

  it('may have been sent when the node gave no answer to the transaction it was handed, and is then waited for', async () => {
    // The request reached the node or it did not: a connection that drops says nothing of that. So the
    // version is watched for as any other, until its wait ends. Each read of the latest block shows a
    // later one: a version is looked for in the blocks after its hand-over.
    let block = 100n;
    const { evm, asked } = nodeWhere({
      sendRawTransaction: async () => {
        throw new Error('The request took too long to respond');
      },
      getBlock: async () => ({ number: block++, timestamp: 1_000n, baseFeePerGas: 10n ** 9n }),
    });
    const err = await failureOf(sendCall(evm, account(3), withBlob, { gas: 100_000n, reprice: { deadline: 1_000n, cap: 10n ** 15n, receiptWaitMs: 20 } }));
    expect(asked).toContain('sendRawTransaction');
    expect(asked).toContain('getTransactionReceipt');
    expect(err).toBeInstanceOf(UnconfirmedCallError);
    expect((err as UnconfirmedCallError).hashes).toHaveLength(1);
  });
});
