// Checks that a beacon node serves the blobs the clients read (src/blobs.ts), before a run depends on
// it. It reads blobs the chain already carries, whoever posted them, through the clients' own code, which
// checks each against its versioned hash. It signs and sends nothing.
import type { Hex } from 'viem';
import { beaconBlobSource, beaconNode, checkedBlobSource, type BlobProver } from './blobs.ts';
import type { Evm } from './evm.ts';

/** How many of the chain's newest blocks are looked through for blobs. */
const NEWEST_BLOCKS = 32n;
/** How old the blobs it asks for are, in days. Ethereum's nodes keep a blob for 4096 epochs, a little over 18 days. */
const AGES_DAYS = [1, 7, 14, 18];
const DAY_SEC = 86_400n;
/** About how many clients a stage 2 run starts, and how many posts of a round each reads at most here. */
const CLIENTS = 15;
const POSTS = 10;

export type BeaconCheck = {
  /** The one of the newest blocks that carries the most blobs, and how many it carries. Its first and its last were read. */
  block: bigint;
  blobs: number;
  /** Whether the node serves one blob alone when asked for one, and not every blob of its block. Unknown where the block carries one. */
  servesOne: boolean | undefined;
  /** For each age the chain has a blob of: whether the node served it. */
  ages: { days: number; served: boolean }[];
  /** A round's posts read by a run's clients at once: how many clients, blobs each, clients that failed, and how long it took. */
  atOnce: { clients: number; posts: number; failed: number; ms: number };
};

/** Checks the beacon node at `url` against the chain `evm` is connected to. Throws when it does not serve a new blob. */
export async function checkBeaconNode({ publicClient }: Pick<Evm, 'publicClient'>, url: string, prover: BlobProver): Promise<BeaconCheck> {
  const hashesOf = async (blockNumber: bigint): Promise<Hex[]> =>
    (await publicClient.getBlock({ blockNumber, includeTransactions: true })).transactions.flatMap((tx) => tx.blobVersionedHashes ?? []);
  const timeOf = async (blockNumber: bigint): Promise<bigint> => (await publicClient.getBlock({ blockNumber })).timestamp;
  /** The first block from `from` on that carries a blob, among as many as are looked through. */
  const firstWithBlobs = async (from: bigint): Promise<{ block: bigint; hashes: Hex[] } | undefined> => {
    for (let block = from; block <= tip && block < from + NEWEST_BLOCKS; block++) {
      const hashes = await hashesOf(block);
      if (hashes.length > 0) return { block, hashes };
    }
    return undefined;
  };
  const source = checkedBlobSource(beaconBlobSource(publicClient, url), prover);

  const tip = await publicClient.getBlockNumber({ cacheTime: 0 });
  let fullest: { block: bigint; hashes: Hex[] } = { block: tip, hashes: [] };
  for (let block = tip; block >= 0n && block > tip - NEWEST_BLOCKS; block--) {
    const hashes = await hashesOf(block);
    if (hashes.length > fullest.hashes.length) fullest = { block, hashes };
  }
  const { block, hashes } = fullest;
  if (hashes.length === 0) throw new Error(`None of the chain's newest ${NEWEST_BLOCKS} blocks carries a blob`);
  for (const hash of new Set([hashes[0]!, hashes.at(-1)!])) await source.blob(hash, block);
  const servesOne = hashes.length > 1 ? (await beaconNode(publicClient, url).served(hashes.at(-1)!, block)).length === 1 : undefined;

  const ages: BeaconCheck['ages'] = [];
  const [first, newest] = [await timeOf(0n), await timeOf(tip)];
  for (const days of AGES_DAYS) {
    const time = newest - BigInt(days) * DAY_SEC;
    if (time < first) continue;
    // The first block made at that time or later, by halving.
    let [low, high] = [0n, tip];
    while (low < high) {
      const middle = (low + high) / 2n;
      if ((await timeOf(middle)) < time) low = middle + 1n;
      else high = middle;
    }
    const old = await firstWithBlobs(low);
    if (old) ages.push({ days, served: await source.blob(old.hashes[0]!, old.block).then(() => true, () => false) });
  }

  // Each with a source of its own, as each client has.
  const posts = hashes.slice(0, POSTS);
  const clients = Array.from({ length: CLIENTS }, () => beaconBlobSource(publicClient, url));
  const started = performance.now();
  const reads = await Promise.allSettled(clients.map((client) => Promise.all(posts.map((hash) => client.blob(hash, block)))));
  const failed = reads.filter((read) => read.status === 'rejected').length;
  return { block, blobs: hashes.length, servesOne, ages, atOnce: { clients: CLIENTS, posts: posts.length, failed, ms: Math.round(performance.now() - started) } };
}
