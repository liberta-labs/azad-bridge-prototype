// zBTC's client (aztec/client/zbtc-client.ts) on Aztec's local network, each command run as the testnet
// runner runs it. The STUB portal stands in for the bridge's gate: it sends the mint and the refund in
// place of the portal and the desk, and takes the burn in place of the desk.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import { createAztecNodeClient, waitForNode } from '@aztec-labs/aztec.js/node';
import { type Abi, type Hex, createPublicClient, createWalletClient, decodeEventLog, getContractAddress, http } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

const AZTEC_ROOT = new URL('..', import.meta.url).pathname;
const REPO_ROOT = new URL('../..', import.meta.url).pathname;
const NODE_URL = process.env.AZTEC_NODE_URL ?? 'http://127.0.0.1:8080';
const L1_RPC_URL = process.env.L1_RPC_URL ?? 'http://127.0.0.1:8546';
/** Another unit than the client's default, so the deploy's --unit is what the portal's messages have to match. */
const UNIT = 200_000n;
const DUST_LIMIT = 546n;
const RESULT_MARK = 'ZBTC-CLIENT-RESULT ';

const run = promisify(execFile);
const stateDir = mkdtempSync(join(tmpdir(), 'zbtc-client-'));

/** Runs one client command and returns its result. */
async function client(...argv: string[]): Promise<Record<string, unknown>> {
  return await clientIn(stateDir, ...argv);
}

/** Runs one client command with its state, wallet included, in `dir`. */
async function clientIn(dir: string, ...argv: string[]): Promise<Record<string, unknown>> {
  const { stdout } = await run('node', ['client/zbtc-client.ts', ...argv], {
    cwd: AZTEC_ROOT,
    env: { ...process.env, ZBTC_NETWORK: 'local', ZBTC_STATE_DIR: dir, LOG_LEVEL: 'warn' },
    maxBuffer: 64 * 1024 * 1024,
  }).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
  const line = stdout.split('\n').find((l) => l.startsWith(RESULT_MARK));
  if (!line) throw new Error(`no result from ${argv[0]}`);
  const result = JSON.parse(line.slice(RESULT_MARK.length));
  if (result.error) throw new Error(`${argv[0]}: ${result.error}`);
  return result;
}

// The stand-in gate is deployed from Anvil's tenth account, which neither the tests nor the client use.
const minter = createWalletClient({
  account: mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 9 }),
  chain: foundry,
  transport: http(L1_RPC_URL),
});
const l1 = createPublicClient({ chain: foundry, transport: http(L1_RPC_URL) });
const portalJson = JSON.parse(readFileSync(`${REPO_ROOT}contracts/out/StubAztecPortal.sol/StubAztecPortal.json`, 'utf8'));
const portal = { abi: portalJson.abi as Abi, bytecode: portalJson.bytecode.object as Hex, address: '0x' as Hex };

async function send(functionName: string, args: unknown[], eventName: string): Promise<Record<string, unknown>> {
  const hash = await minter.writeContract({ address: portal.address, abi: portal.abi, functionName, args, account: minter.account!, chain: foundry });
  const receipt = await l1.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
  const event = receipt.logs
    .filter((l) => l.address.toLowerCase() === portal.address.toLowerCase())
    .map((l) => decodeEventLog({ abi: portal.abi, data: l.data, topics: l.topics }))
    .find((e) => e.eventName === eventName);
  if (!event) throw new Error(`no ${eventName}`);
  return event.args as unknown as Record<string, unknown>;
}

const script: Hex = `0x0014${'22'.repeat(20)}`;
let burn: Record<string, unknown>;

before(async () => {
  await waitForNode(createAztecNodeClient(NODE_URL));
  const nonce = await l1.getTransactionCount({ address: minter.account!.address });
  portal.address = getContractAddress({ from: minter.account!.address, nonce: BigInt(nonce) });
  const deployment = await client('deploy', '--gate', portal.address, '--unit', String(UNIT));
  const { l1ContractAddresses } = await createAztecNodeClient(NODE_URL).getNodeInfo();
  const hash = await minter.deployContract({
    abi: portal.abi,
    bytecode: portal.bytecode,
    account: minter.account!,
    chain: foundry,
    args: [{ rollup: l1ContractAddresses.rollupAddress.toString(), zbtc: deployment.zbtc, minter: minter.account!.address, depositUnit: UNIT, dustLimit: DUST_LIMIT }],
  });
  const receipt = await l1.waitForTransactionReceipt({ hash });
  assert.equal(receipt.contractAddress?.toLowerCase(), portal.address.toLowerCase());
});

describe('the client, as the testnet runner runs it', () => {
  it('claims a mint message under a claim hash it made', async () => {
    const { claimHash } = await client('new-claim', '--id', 'deposit');
    const { key, index } = await send('sendMint', [claimHash], 'MintSent');
    const { balance } = await client('claim', '--id', 'deposit', '--index', String(index), '--key', String(key));
    assert.equal(balance, String(UNIT));
  });

  it('burns, and the portal takes the burn from what anyone reads in its public log', async () => {
    burn = await client('burn', '--id', 'first', '--script', script, '--fee', '20000');
    assert.equal((await client('balance')).balance, '0');
    const logged = async () => {
      const { burns, unmatched } = (await client('burn-logs')) as { burns: Record<string, unknown>[]; unmatched: number };
      assert.equal(unmatched, 0);
      const mine = burns.filter((b) => b.txHash === burn.txHash);
      assert.equal(mine.length, 1);
      return mine[0]!;
    };
    // The burn's public log shows anyone what the burn names.
    const first = await logged();
    assert.deepEqual(
      { script: first.script, fee: first.fee, refundHash: first.refundHash, secretHash: first.secretHash },
      { script, fee: '20000', refundHash: burn.refundHash, secretHash: burn.secretHash },
    );

    // Once the epoch is proven, the log's reader also gets where the message sits in the outbox, and the
    // user's client keeps it with the burn.
    const proof = await client('outbox-proof', '--id', 'first');
    const kept = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8')).burns.first.outboxProof;
    assert.deepEqual(kept, proof);
    assert.deepEqual(await client('outbox-proof', '--id', 'first'), proof);
    const read = await logged();
    assert.deepEqual(read.proof, proof);

    // An operator brings the burn from the log alone.
    const p = read.proof as { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: Hex[] };
    const recorded = await send(
      'consumeBurn',
      [
        read.script,
        BigInt(read.fee as string),
        read.refundHash,
        read.secretHash,
        { epoch: BigInt(p.epoch), numCheckpointsInEpoch: BigInt(p.numCheckpointsInEpoch), leafIndex: BigInt(p.leafIndex), path: p.path },
      ],
      'BurnRecorded',
    );
    assert.equal(recorded.refundHash, burn.refundHash);
  });

  it('claims a refund sent under the burn\'s hash of its secret', async () => {
    const { key, index } = await send('sendRefund', [burn.secretHash, UNIT], 'RefundSent');
    const { balance } = await client('claim-refund', '--id', 'first', '--amount', String(UNIT), '--index', String(index), '--key', String(key));
    assert.equal(balance, String(UNIT));
  });

  it('gets its burns back into a state started afresh, from the seed phrase and its wallet\'s records', async () => {
    // A fresh state and wallet that know only where zBTC is: the user's notes and burns are gone.
    const fresh = mkdtempSync(join(tmpdir(), 'zbtc-client-restored-'));
    const { deployment } = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
    writeFileSync(join(fresh, 'state.json'), JSON.stringify({ deployment, claims: {}, burns: {} }));
    const { burns } = (await clientIn(fresh, 'burns')) as { burns: Record<string, unknown>[] };
    const found = burns.find((b) => b.txHash === burn.txHash);
    assert.ok(found, 'the burn is back');
    assert.deepEqual(
      { script: found.script, fee: found.fee, refundHash: found.refundHash, secretHash: found.secretHash },
      { script, fee: '20000', refundHash: burn.refundHash, secretHash: burn.secretHash },
    );
    // The secret it made again claims a second refund sent under the burn's hash of it.
    const { key, index } = await send('sendRefund', [burn.secretHash, 3_000n], 'RefundSent');
    const { balance } = await clientIn(fresh, 'claim-refund', '--id', String(found.id), '--amount', '3000', '--index', String(index), '--key', String(key));
    assert.equal(balance, String(UNIT + 3_000n));
  });
});
