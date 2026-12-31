// What a client process hands its connection to the EVM chain from its settings (`connectFromEnv` in
// src/network.ts). The connection is made up: what is tested is what the settings become.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectEvm, type EvmConnection } from '../../src/evm.ts';
import { connectFromEnv, writeDeployment } from '../../src/network.ts';

// A connection to a local chain that answers nothing.
vi.mock('../../src/evm.ts', async (original) => ({
  ...(await original<typeof import('../../src/evm.ts')>()),
  connectEvm: vi.fn(async (connection: EvmConnection) => ({ chain: { id: 31337 }, connection })),
}));

describe("a client's connection to the EVM chain", () => {
  const folder = mkdtempSync(join(tmpdir(), 'client-env-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const deployment = join(folder, 'deployment.json');
  writeDeployment(deployment, {
    network: 'anvil',
    chainId: 31337,
    fromBlock: 12,
    ceremony: '0x00000000000000000000000000000000000CE4E0',
    portal: '0x00000000000000000000000000000000000904A1',
  });
  beforeEach(() => vi.mocked(connectEvm).mockClear());
  /** The connection the client asked for last, the one it works with. */
  const lastConnection = (): EvmConnection => vi.mocked(connectEvm).mock.calls.at(-1)![0];

  it('keeps batch blobs in the folder AZAD_BLOB_FOLDER names, and in none where the setting is unset or blank', async () => {
    await connectFromEnv({ AZAD_EVM_URL: 'http://node.test', AZAD_DEPLOYMENT: deployment, AZAD_BLOB_FOLDER: ' /var/azad/blobs ' });
    expect(lastConnection().blobFolder).toBe('/var/azad/blobs');
    expect(lastConnection().fromBlock).toBe(12n);
    for (const unset of [undefined, '', '  ']) {
      await connectFromEnv({ AZAD_EVM_URL: 'http://node.test', AZAD_DEPLOYMENT: deployment, AZAD_BLOB_FOLDER: unset });
      expect(lastConnection().blobFolder, JSON.stringify(unset)).toBeUndefined();
    }
  });
});
