// How a client sends a blob to a local chain and reads it back (src/evm.ts, src/blobs.ts): in the form
// the chain's nodes take, and through a beacon node's API as on a public network, here from a stand-in
// in front of the chain (src/beaconStandIn.ts). Start a local chain first (npm run regtest:up). Any
// Anvil serves: one on a fork before Fusaka is handed a blob with one proof, and a later one with its
// cell proofs.
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkBeaconNode } from '../../src/beaconCheck.ts';
import { startBeaconStandIn, type BeaconStandIn } from '../../src/beaconStandIn.ts';
import { sharedBlobProver, warmUpBlobs } from '../../src/blobKzg.ts';
import { checkedBlobSource, encodeBlob, versionedHash, type BlobProver } from '../../src/blobs.ts';
import { bytesToHex } from '../../src/bytes.ts';
import { makeConfig } from '../../src/config.ts';
import { connectAnvil, connectEvm, sendBlob, type Evm } from '../../src/evm.ts';

const hex = (bytes: Uint8Array): Hex => `0x${bytesToHex(bytes)}`;
const madeUp = (size: number, step: number): Uint8Array => new Uint8Array(size).map((_, i) => (i * step + 3) & 0xff);
/** What the node says of a blob whose proof does not hold. */
const REFUSED = /invalid KZG proof/;

describe('a blob sent to a local chain and read back', { timeout: 300_000 }, () => {
  const { url } = makeConfig().evm;
  const prover = sharedBlobProver();
  const blobs = [madeUp(990, 7), madeUp(64, 5), madeUp(2000, 11)].map(encodeBlob);
  const hashes = blobs.map((blob) => hex(versionedHash(prover.commitment(blob))));
  let evm: Evm;
  let standIn: BeaconStandIn;
  let blockOf: bigint[];
  /** Has the next block made `seconds` after the last one, on the chain's own clock. */
  const nextBlockAfter = async (seconds: bigint): Promise<void> => {
    const { timestamp } = await evm.publicClient.getBlock();
    await evm.testClient!.setNextBlockTimestamp({ timestamp: timestamp + seconds });
  };

  beforeAll(async () => {
    evm = await connectAnvil({ url });
    standIn = await startBeaconStandIn(url);
    // A node can take long over the first blob it is handed, as a deployment allows for.
    await warmUpBlobs(evm, evm.account(0), prover);
    // The first blob in a block of its own, and the other two in one block, from two senders. A slot of
    // the stand-in is one second, and where it serves every blob of one, a client finds its own by its
    // place in its block. So each of the two blocks gets a second that no other block shares.
    await nextBlockAfter(1n);
    const first = await sendBlob(evm, evm.account(0), { to: evm.account(0).address }, { data: hex(blobs[0]!), prover });
    const alone = await evm.publicClient.waitForTransactionReceipt({ hash: first });
    await evm.testClient!.setAutomine(false);
    const pair = await Promise.all([1, 2].map((i) => sendBlob(evm, evm.account(i), { to: evm.account(i).address }, { data: hex(blobs[i]!), prover })));
    await nextBlockAfter(1n);
    await evm.testClient!.mine({ blocks: 1 });
    await nextBlockAfter(1n);
    await evm.testClient!.mine({ blocks: 1 });
    await evm.testClient!.setAutomine(true);
    const together = await Promise.all(pair.map((hash) => evm.publicClient.waitForTransactionReceipt({ hash })));
    for (const receipt of [alone, ...together]) expect(receipt.status).toBe('success');
    blockOf = [alone.blockNumber, ...together.map((receipt) => receipt.blockNumber)];
  }, 300_000);

  afterAll(async () => {
    await evm?.testClient?.setAutomine(true);
    await standIn?.close();
  });

  it('goes in the form the fork of the chain takes', async () => {
    const { hardFork } = (await evm.publicClient.request({ method: 'anvil_nodeInfo' } as never)) as { hardFork: string };
    expect(evm.fusaka).toBe(!['cancun', 'prague'].includes(hardFork.toLowerCase()));
    expect(blockOf[1]).toBe(blockOf[2]);
    const { transactions } = await evm.publicClient.getBlock({ blockNumber: blockOf[1]!, includeTransactions: true });
    expect(transactions.map((tx) => tx.type)).toEqual(['eip4844', 'eip4844']);
    expect(transactions.flatMap((tx) => tx.blobVersionedHashes).sort()).toEqual(hashes.slice(1).sort());
  });

  it('is refused by the node with a proof that is not its own', async () => {
    const at = evm.account(3).address;
    const send = (wrong: Partial<BlobProver>): Promise<Hex> => sendBlob(evm, evm.account(3), { to: at }, { data: hex(blobs[0]!), prover: { ...prover, ...wrong } });
    const swapped = (blob: Uint8Array): Uint8Array[] => {
      const [first, second, ...rest] = prover.cellProofs(blob);
      return [second!, first!, ...rest];
    };
    const ofAnother = (): Uint8Array => prover.blobProof(blobs[1]!, prover.commitment(blobs[1]!));
    const sent = await evm.publicClient.getTransactionCount({ address: at, blockTag: 'pending' });
    await expect(send(evm.fusaka ? { cellProofs: swapped } : { blobProof: ofAnother })).rejects.toThrow(REFUSED);
    expect(await evm.publicClient.getTransactionCount({ address: at, blockTag: 'pending' })).toBe(sent);
    // The same blob goes through with its own.
    const { status } = await evm.publicClient.waitForTransactionReceipt({ hash: await send({}) });
    expect(status).toBe('success');
  });

  it('is read from the chain itself where no beacon node is named', async () => {
    const source = checkedBlobSource((await connectEvm({ url, fromBlock: 0n })).blobs, prover);
    for (const [i, hash] of hashes.entries()) expect(await source.blob(hash, blockOf[i]!)).toEqual(blobs[i]);
    expect(standIn.requests).toEqual([]);
  });

  it("is read through a beacon node's API by the slot of its block", async () => {
    const source = checkedBlobSource((await connectEvm({ url, fromBlock: 0n, beaconUrl: standIn.url })).blobs, prover);
    for (const [i, hash] of hashes.entries()) expect(await source.blob(hash, blockOf[i]!)).toEqual(blobs[i]);
    expect(standIn.requests.filter((path) => path === '/eth/v1/beacon/genesis')).toHaveLength(1);
    expect(standIn.requests.filter((path) => path === '/eth/v1/config/spec')).toHaveLength(1);
    const asked = standIn.requests.filter((path) => path.startsWith('/eth/v1/beacon/blobs/'));
    expect(asked).toHaveLength(3);
    for (const [i, path] of asked.entries()) expect(path.endsWith(`?versioned_hashes=${hashes[i]}`)).toBe(true);
  });

  it('is found among the blobs of its block when the node serves them all', async () => {
    const all = await startBeaconStandIn(url, { everyBlob: true });
    try {
      const source = checkedBlobSource((await connectEvm({ url, fromBlock: 0n, beaconUrl: all.url })).blobs, prover);
      for (const [i, hash] of hashes.entries()) expect(await source.blob(hash, blockOf[i]!)).toEqual(blobs[i]);
      expect(await checkBeaconNode(evm, all.url, prover)).toMatchObject({ block: blockOf[1], blobs: 2, servesOne: false });
    } finally {
      await all.close();
    }
  });

  it('is served as a run needs it, which the check of a beacon node shows', async () => {
    const { block, blobs: carried, servesOne, atOnce } = await checkBeaconNode(evm, standIn.url, prover);
    expect({ block, carried, servesOne }).toEqual({ block: blockOf[1], carried: 2, servesOne: true });
    expect(atOnce).toMatchObject({ clients: 15, posts: 2, failed: 0 });
    // A node that answers nothing fails the check, whatever the chain carries.
    await expect(checkBeaconNode(evm, url, prover)).rejects.toThrow(/did not serve/);
  });

  it('is not served for a block that carries none, or under another hash', async () => {
    const source = (await connectEvm({ url, fromBlock: 0n, beaconUrl: standIn.url })).blobs;
    await expect(source.blob(hashes[0]!, blockOf[1]!)).rejects.toThrow(/holds no blob/);
    await expect(source.blob(hashes[0]!, 0n)).rejects.toThrow(/holds no blob/);
  });

  it('is served when another block was made in the same second', async () => {
    const sender = evm.account(4);
    const send = async (blob: Uint8Array): Promise<{ number: bigint; timestamp: bigint }> => {
      const hash = await sendBlob(evm, sender, { to: sender.address }, { data: hex(blob), prover });
      const { blockNumber } = await evm.publicClient.waitForTransactionReceipt({ hash });
      return evm.publicClient.getBlock({ blockNumber });
    };
    const first = await send(blobs[0]!);
    await nextBlockAfter(0n);
    const second = await send(blobs[1]!);
    expect(second).toMatchObject({ number: first.number + 1n, timestamp: first.timestamp });
    const source = checkedBlobSource((await connectEvm({ url, fromBlock: 0n, beaconUrl: standIn.url })).blobs, prover);
    expect(await source.blob(hashes[0]!, first.number)).toEqual(blobs[0]);
    expect(await source.blob(hashes[1]!, second.number)).toEqual(blobs[1]);
  });
});
