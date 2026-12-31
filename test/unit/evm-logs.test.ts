// The event log reader every client reads the chain through, checked against a stand-in node.
import { describe, expect, it } from 'vitest';
import { HttpRequestError, type Address, type Log } from 'viem';
import { logReader } from '../../src/evm.ts';

const CONTRACT: Address = '0x00000000000000000000000000000000000C0DE5';

/** A node that holds one log in each of the given blocks, and records what it is asked for. */
function node(blocksWithLogs: bigint[], tip: bigint) {
  const state = { tip, blocks: new Set(blocksWithLogs), asked: [] as { from: bigint; to: bigint }[], cacheTimes: [] as (number | undefined)[] };
  const client = {
    getBlockNumber: async (options?: { cacheTime?: number }) => {
      state.cacheTimes.push(options?.cacheTime);
      return state.tip;
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
      state.asked.push({ from: fromBlock, to: toBlock });
      return [...state.blocks]
        .filter((block) => block >= fromBlock && block <= toBlock)
        .sort((a, b) => (a < b ? -1 : 1))
        .map((blockNumber) => ({ blockNumber }) as Log);
    },
  };
  return { state, client: client as unknown as Parameters<typeof logReader>[0] };
}

const blocksOf = (logs: Log[]): bigint[] => logs.map((log) => log.blockNumber!);

describe('reading event logs', () => {
  it('returns every log from the first block on, oldest first', async () => {
    const { client } = node([90n, 100n, 105n, 120n], 120n);
    const read = logReader(client, 100n, undefined);
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 105n, 120n]);
  });

  it('asks for at most the chunk size at a time, and for every block once', async () => {
    const { state, client } = node([100n, 109n, 110n, 125n], 125n);
    const read = logReader(client, 100n, 10n);
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 109n, 110n, 125n]);
    expect(state.asked).toEqual([
      { from: 100n, to: 109n },
      { from: 110n, to: 119n },
      { from: 120n, to: 125n },
    ]);
  });

  it('reads only the blocks at the tip again', async () => {
    const { state, client } = node([100n, 150n, 198n], 200n);
    const read = logReader(client, 100n, undefined);
    await read(CONTRACT);
    state.asked.length = 0;
    state.tip = 203n;
    state.blocks.add(202n);
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 150n, 198n, 202n]);
    // Blocks up to 192 were settled by the first read, eight below its tip.
    expect(state.asked).toEqual([{ from: 193n, to: 203n }]);
  });

  it('drops a log a reorganization removed from the tip, and keeps a settled one', async () => {
    const { state, client } = node([100n, 199n], 200n);
    const read = logReader(client, 100n, undefined);
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 199n]);
    // The post in block 199 is replaced by another in block 200. The node forgets block 100 too,
    // which a real one would not, to show the settled log comes from what was kept.
    state.blocks.clear();
    state.blocks.add(200n);
    state.tip = 201n;
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 200n]);
  });

  it('keeps each address apart, and does not repeat logs when two reads overlap', async () => {
    const { state, client } = node([100n, 150n], 200n);
    const read = logReader(client, 100n, undefined);
    const [a, b] = await Promise.all([read(CONTRACT), read(CONTRACT)]);
    expect(blocksOf(a)).toEqual([100n, 150n]);
    expect(blocksOf(b)).toEqual([100n, 150n]);
    state.tip = 220n;
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 150n]);
    expect(blocksOf(await read('0x00000000000000000000000000000000000C0DE6'))).toEqual([100n, 150n]);
  });

  it('asks the node for its tip every time, past the client\'s cache', async () => {
    const { state, client } = node([100n], 120n);
    const read = logReader(client, 100n, undefined);
    await read(CONTRACT);
    await read(CONTRACT);
    // A cached tip from before a block that has since landed would leave its logs out.
    expect(state.cacheTimes).toEqual([0, 0]);
  });

  it('asks again for a chunk the endpoint refused for coming too often, and only for that chunk', async () => {
    const { state, client } = node([100n, 109n, 110n, 125n], 125n);
    const getLogs = (client as unknown as { getLogs: (a: { fromBlock: bigint; toBlock: bigint }) => Promise<Log[]> }).getLogs;
    let refusals = 2;
    (client as unknown as { getLogs: typeof getLogs }).getLogs = async (args) => {
      if (args.fromBlock === 110n && refusals > 0) {
        refusals -= 1;
        state.asked.push({ from: args.fromBlock, to: args.toBlock });
        throw new HttpRequestError({ url: 'http://node.test', status: 429, details: 'Rate limit exceeded' });
      }
      return getLogs(args);
    };
    const read = logReader(client, 100n, 10n, 1);
    expect(blocksOf(await read(CONTRACT))).toEqual([100n, 109n, 110n, 125n]);
    expect(state.asked).toEqual([
      { from: 100n, to: 109n },
      { from: 110n, to: 119n },
      { from: 110n, to: 119n },
      { from: 110n, to: 119n },
      { from: 120n, to: 125n },
    ]);
  });

  it('gives up on a chunk the endpoint keeps refusing', async () => {
    const { client } = node([100n], 105n);
    (client as unknown as { getLogs: () => Promise<Log[]> }).getLogs = async () => {
      throw new HttpRequestError({ url: 'http://node.test', status: 429, details: 'Rate limit exceeded' });
    };
    const read = logReader(client, 100n, 10n, 1);
    await expect(read(CONTRACT)).rejects.toThrow(HttpRequestError);
  });

  it('reads nothing before the chain reaches the first block', async () => {
    const { state, client } = node([], 50n);
    const read = logReader(client, 100n, undefined);
    expect(await read(CONTRACT)).toEqual([]);
    expect(state.asked).toEqual([]);
  });
});
