// TEST ONLY: a stand-in for a beacon node in front of a local Anvil chain. It answers the three calls
// of a beacon node's HTTP API that the clients make (beaconBlobSource in src/blobs.ts) from the chain's
// own blocks and the blobs Anvil keeps, so a local run reads its blobs the way a run on a public
// network does.
//
// A slot here is one second long and the chain's first block is slot 0, so a block's slot is how many
// seconds after that block it was made. Anvil can stamp several blocks with the same second, so a slot
// serves the blobs of every block made in it, where a beacon chain has one block a slot at most.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createPublicClient, http, type Hex } from 'viem';
import { foundry } from 'viem/chains';

/** How long a slot is, in seconds. */
const SECONDS_PER_SLOT = 1n;

export type BeaconStandIn = {
  /** Where it listens. */
  url: string;
  /** The path and query of every request it answered, in order. */
  requests: string[];
  close(): Promise<void>;
};

export type BeaconStandInOptions = {
  /** The port to listen on. Any free one by default. */
  port?: number;
  /** Serves every blob of a block whatever is asked for, as a node does that does not know the query for one. */
  everyBlob?: boolean;
};

/** Starts a stand-in beacon node for the local chain at `evmUrl`, on this machine alone. */
export async function startBeaconStandIn(evmUrl: string, options: BeaconStandInOptions = {}): Promise<BeaconStandIn> {
  const client = createPublicClient({ chain: foundry, transport: http(evmUrl) });
  if ((await client.getChainId()) !== foundry.id) throw new Error('The stand-in beacon node serves a local Anvil chain alone');
  const requests: string[] = [];
  const genesisTime = async (): Promise<bigint> => (await client.getBlock({ blockNumber: 0n })).timestamp;

  /** The versioned hashes of the blobs in each block made at `time`. No block has an earlier time than the one before it. */
  const hashesAt = async (time: bigint): Promise<Hex[][]> => {
    const tip = await client.getBlockNumber({ cacheTime: 0 });
    // The first block made at `time` or later, by halving.
    let low = 0n;
    let high = tip + 1n;
    while (low < high) {
      const middle = (low + high) / 2n;
      if ((await client.getBlock({ blockNumber: middle })).timestamp < time) low = middle + 1n;
      else high = middle;
    }
    const found: Hex[][] = [];
    for (let blockNumber = low; blockNumber <= tip; blockNumber++) {
      const { timestamp, transactions } = await client.getBlock({ blockNumber, includeTransactions: true });
      if (timestamp !== time) break;
      found.push(transactions.flatMap((tx) => tx.blobVersionedHashes ?? []));
    }
    return found;
  };

  /** The blobs of the blocks of `slot`, in the order their transactions carry them, with their versioned hashes. */
  const blobsOf = async (slot: bigint): Promise<{ hash: Hex; blob: Hex }[] | undefined> => {
    const blocks = await hashesAt((await genesisTime()) + slot * SECONDS_PER_SLOT);
    if (blocks.length === 0) return undefined;
    const hashes = blocks.flat();
    return Promise.all(
      hashes.map(async (hash) => {
        const blob = (await client.request({ method: 'anvil_getBlobByHash' as never, params: [hash] as never })) as Hex | null;
        if (!blob) throw new Error(`The chain no longer keeps blob ${hash}`);
        return { hash, blob };
      }),
    );
  };

  const answer = async (path: string, query: URLSearchParams): Promise<{ status: number; body: unknown }> => {
    if (path === '/eth/v1/beacon/genesis') return { status: 200, body: { data: { genesis_time: String(await genesisTime()) } } };
    if (path === '/eth/v1/config/spec') return { status: 200, body: { data: { SECONDS_PER_SLOT: String(SECONDS_PER_SLOT) } } };
    const slot = /^\/eth\/v1\/beacon\/blobs\/(\d+)$/.exec(path)?.[1];
    if (slot === undefined) return { status: 404, body: { code: 404, message: 'Not found' } };
    const blobs = await blobsOf(BigInt(slot));
    if (!blobs) return { status: 404, body: { code: 404, message: 'Block not found' } };
    // The query names the hashes one by one or in one value, with commas between them.
    const wanted = query.getAll('versioned_hashes').flatMap((value) => value.toLowerCase().split(','));
    const served = options.everyBlob || wanted.length === 0 ? blobs : blobs.filter(({ hash }) => wanted.includes(hash.toLowerCase()));
    return { status: 200, body: { execution_optimistic: false, finalized: false, data: served.map(({ blob }) => blob) } };
  };

  const server = createServer((request, response) => {
    const { pathname, searchParams, search } = new URL(request.url ?? '/', 'http://localhost');
    requests.push(`${pathname}${search}`);
    answer(pathname, searchParams)
      .catch((err: Error) => ({ status: 500, body: { code: 500, message: err.message } }))
      .then(({ status, body }) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(body));
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
