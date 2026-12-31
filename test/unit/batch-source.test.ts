// Where the signer and the helper take a stage 2 batch's requests from (src/batchSource.ts): the stage 2
// contracts as the chain shows them are read once, and again after a read that failed. The chain, its
// contracts and its requests are made up.
import type { Address, Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { BatchSource } from '../../src/batchSource.ts';
import type { CeremonyClient, CeremonyState, QueuedRequest } from '../../src/ceremonyClient.ts';
import type { Committee } from '../../src/committee.ts';
import { REGTEST } from '../../src/config.ts';

/** How often the stage 2 contracts were read, and whether a read fails, as while a node does not answer. */
const chain = vi.hoisted(() => ({ views: 0, down: true }));

vi.mock('../../src/stage2Chain.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/stage2Chain.ts')>()),
  readStage2: async () => {
    chain.views += 1;
    if (chain.down) throw new Error('The node did not answer');
    return { addresses: { challengeSet: '0x00000000000000000000000000000000000c5e70' }, roster: {}, params: {} };
  },
  readBatch: async () => ({}),
  stage2Request: async () => ({ set: { messages: [] }, operators: [], operatorKeys: [], context: '0x' }),
}));
vi.mock('../../src/requests.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/requests.ts')>()),
  decodeRequest: () => ({}),
}));

describe("a stage 2 batch's requests", () => {
  it('are read from the stage 2 contracts again after a first read of them that failed, and from the same read since', async () => {
    const queued: QueuedRequest = { id: 5n, queueId: 0n, depositor: '0x00000000000000000000000000000000000d0d0d' as Address, claim: `0x${'ab'.repeat(32)}` as Hex, data: new Uint8Array(0) };
    const ceremony = { protocol: async () => ({ stage: 2, signaturesPerRequest: 2 }), requests: async () => [queued] } as unknown as CeremonyClient;
    const batches = new BatchSource(ceremony, REGTEST);
    const state = { batchStart: 5, batchCount: 1, keptFirst: 0, keptCount: 0, openFirst: 0 } as CeremonyState;
    const committee = { outputKey: new Uint8Array(32).fill(2) } as unknown as Committee;
    await expect(batches.requests(7n, state, committee)).rejects.toThrow('The node did not answer');
    chain.down = false;
    expect(await batches.requests(7n, state, committee)).toHaveLength(1);
    expect(chain.views).toBe(2);
    expect(await batches.accusationContext(state, committee, 0)).toEqual(new Uint8Array(0));
    expect(chain.views).toBe(2);
  });
});
