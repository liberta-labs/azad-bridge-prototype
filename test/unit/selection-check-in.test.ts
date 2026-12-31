// The selection client's check-in hands the send layer the options its caller gives, so that a caller
// can have a check-in priced again while it waits, and gives none where the caller gives none. The send
// layer is a stand-in, so nothing reaches a node, and no contract's build output is read.
import type { Hex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { creditOf } from '../../src/draw.ts';
import { ANVIL_MNEMONIC, sendCall, type Evm, type SendOptions } from '../../src/evm.ts';
import { KeyStore } from '../../src/keyStore.ts';
import { SelectionClient, type OwnCheckIn } from '../../src/selection.ts';

vi.mock('../../src/evm.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/evm.ts')>()),
  loadArtifact: () => ({ abi: [], bytecode: '0x' }),
  sendCall: vi.fn(),
}));

const owner = mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 3 });
const SELECTION = '0x00000000000000000000000000000000005e1ec7';

describe("the selection client's check-in", () => {
  beforeEach(() => {
    vi.mocked(sendCall).mockReset();
    vi.mocked(sendCall).mockResolvedValue('0x01');
  });

  it('hands the send layer the options it is given, and none where it is given none', async () => {
    // A credit of epoch 1's ranking, checked in for in epoch 2's draw with the first key of its list.
    const keys = KeyStore.inMemory();
    const root = keys.create(owner.address, 1n, 2);
    const entry = { solutionHash: `0x${'11'.repeat(32)}` as Hex, miner: owner.address, keyRoot: root, claimNumber: 1n };
    const own: OwnCheckIn[] = [{ pick: 0, credit: creditOf(1n, 0), key: keys.shown(root, 2n)!, entry }];
    const selection = SelectionClient.attach({} as unknown as Evm, owner.address, SELECTION);
    const options: SendOptions = { reprice: { deadline: 1_108n, cap: 10n ** 15n } };
    await selection.checkIn(owner, 2n, own, options);
    await selection.checkIn(owner, 2n, own);
    const calls = vi.mocked(sendCall).mock.calls;
    expect(calls.map(([, from, call]) => [from.address, call.address, call.functionName])).toEqual([
      [owner.address, SELECTION, 'checkIn'],
      [owner.address, SELECTION, 'checkIn'],
    ]);
    expect(calls[0]![3]).toBe(options);
    expect(calls[1]![3]).toBeUndefined();
  });
});
