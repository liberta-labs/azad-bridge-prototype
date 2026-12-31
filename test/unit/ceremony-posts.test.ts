// What the ceremony client reads of an epoch's posts (src/ceremonyClient.ts): both kinds from one read of
// the event log, so a partial-signature post it shows comes with every nonce post made before it. The node
// is made up, and the blobs are real.
import type { Address, Hex, Log } from 'viem';
import { describe, expect, it } from 'vitest';
import { sharedBlobProver } from '../../src/blobKzg.ts';
import { encodeBlob, versionedHash } from '../../src/blobs.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { CeremonyClient } from '../../src/ceremonyClient.ts';
import type { Evm } from '../../src/evm.ts';
import { address, CEREMONY, logOf, SELECTION } from './chain-stand-in.ts';

describe("an epoch's posts", () => {
  it('come from one read of the event log, of both kinds and of that epoch alone', async () => {
    const prover = sharedBlobProver();
    const hashOf = (blob: Uint8Array): Hex => `0x${bytesToHex(versionedHash(prover.commitment(blob)))}`;
    // Epoch 7 has one message: a nonce post holds one nonce, and a partial-signature post one partial signature.
    const [nonces, partials, earlier] = [new Uint8Array(66).fill(1), new Uint8Array(32).fill(2), new Uint8Array(66).fill(3)];
    const blobs = [nonces, partials, earlier].map(encodeBlob);
    const [nonceHash, partialHash, earlierHash] = blobs.map(hashOf) as [Hex, Hex, Hex];
    const served = new Map(blobs.map((blob, i): [Hex, Uint8Array] => [[nonceHash, partialHash, earlierHash][i]!, blob]));
    const logs: Log[] = [
      logOf('NoncesPosted', { epoch: 6n, round: 1, rank: 0, blobHash: earlierHash }, 400n),
      logOf('NoncesPosted', { epoch: 7n, round: 2, rank: 1, blobHash: nonceHash }, 500n),
      logOf('PartialSignaturesPosted', { epoch: 7n, round: 2, rank: 1, blobHash: partialHash }, 501n),
    ];
    let reads = 0;
    const built: Record<string, Address> = { SELECTION, EMITTER: address('33'), TRANSACTIONS: address('44') };
    const evm = {
      // The contracts it was built with, and the epoch's message count.
      publicClient: { readContract: async ({ functionName }: { functionName: string }) => built[functionName] ?? 1n },
      logs: async () => {
        reads += 1;
        return logs;
      },
      blobs: { blob: async (hash: Hex) => served.get(hash)! },
    } as unknown as Evm;
    const ceremony = await CeremonyClient.attach(evm, CEREMONY);

    const posts = await ceremony.posts(7n);
    expect(reads).toBe(1);
    const shown = (list: typeof posts.nonces) => list.map(({ round, rank, blobHash, data }) => ({ round, rank, blobHash, data }));
    expect(shown(posts.nonces)).toEqual([{ round: 2, rank: 1, blobHash: nonceHash, data: nonces }]);
    expect(shown(posts.partials)).toEqual([{ round: 2, rank: 1, blobHash: partialHash, data: partials }]);
  }, 60_000);
});
