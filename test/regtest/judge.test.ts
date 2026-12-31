// Which mismatch judge a client reads at an address (src/judge.ts), on the local EVM chain. Start
// the nodes first (npm run regtest:up) and build the contracts (make build in contracts/).
import { createWalletClient, http, type Address } from 'viem';
import { beforeAll, describe, expect, it } from 'vitest';
import { hexToBytes } from '../../src/bytes.ts';
import { makeConfig } from '../../src/config.ts';
import { connectAnvil, loadArtifact, type Evm } from '../../src/evm.ts';
import { readJudge } from '../../src/judge.ts';
import { ROLES } from '../../src/network.ts';

describe('the judge a client reads', () => {
  let evm: Evm;
  beforeAll(async () => {
    evm = await connectAnvil(makeConfig().evm);
  });

  async function deploy(name: string, args: unknown[]): Promise<Address> {
    const { abi, bytecode } = loadArtifact(name);
    const wallet = createWalletClient({ account: evm.account(ROLES.funder), chain: evm.chain, transport: http(evm.url) });
    const receipt = await evm.publicClient.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi, bytecode, args }) });
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`Deploying ${name} failed`);
    return receipt.contractAddress;
  }

  it("is SP1's, with the keys of the programs it takes proofs of, where it holds a claim key", async () => {
    // Reading the keys touches neither the verifier nor the key source, so an account stands in for both.
    const elsewhere = evm.account(ROLES.helper).address;
    const address = await deploy('Sp1MismatchJudge', [elsewhere, `0x${'0b'.repeat(32)}`, `0x${'0a'.repeat(32)}`, elsewhere]);
    expect(await readJudge(evm, address)).toEqual({ kind: 'sp1', address, claimKey: hexToBytes('0a'.repeat(32)), programKey: hexToBytes('0b'.repeat(32)) });
  });

  it('is the stand-in, with the one address it trusts, where it holds none', async () => {
    const relayer = evm.account(ROLES.judgeRelayer).address;
    const address = await deploy('StubMismatchJudge', [relayer]);
    expect(await readJudge(evm, address)).toEqual({ kind: 'stand-in', address, relayer });
  });

  it('is neither at an address that holds no contract', async () => {
    await expect(readJudge(evm, evm.account(ROLES.helper).address)).rejects.toThrow();
  });
});
