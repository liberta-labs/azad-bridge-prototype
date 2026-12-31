// The Aztec side of stage 2's testnet run (SPEC.md section 12, stage 2 build order step 7e): what the
// run's private round asks of zBTC, behind one interface with two makers.
//
// On a public testnet it is zBTC's client (aztec/client/zbtc-client.ts), which runs in WSL or in the
// run image with the Aztec release's own packages and keeps the run's claim and burn secrets in its own state. In the dry
// run on a local chain, Aztec's inbox and outbox are TEST ONLY mocks beside the bridge: a claim needs
// nothing, since the run sees the mint message at the gate, and a burn is a message the mock outbox is
// told was proven, as Aztec's would be once zBTC burned.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { sha256 } from '@noble/hashes/sha2.js';
import { randomPrivateKeyBytes } from '@scure/btc-signer/utils.js';
import { createWalletClient, http, zeroHash, type Address, type Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { bytesToHex } from './bytes.ts';
import { loadArtifact, sendCall, type Evm } from './evm.ts';

/**
 * A burn of one unit of zBTC: its transaction on Aztec, the Bitcoin script and operator's fee it
 * names, its two hashes, and the cancel key behind the refund hash.
 */
export type AztecBurn = { txHash: string; script: Hex; fee: bigint; refundHash: Hex; secretHash: Hex; cancelKey: Hex };

/** Where a burn's message sits in Aztec's outbox, in the shape of `AztecMessages.OutboxProof`. */
export type OutboxProof = { epoch: bigint; numCheckpointsInEpoch: bigint; leafIndex: bigint; path: Hex[] };

/**
 * The gate refuses a burn while what it has sent to Aztec and not taken back (`AztecGate.onAztec`) is
 * short of a unit (SPEC.md section 8, settled). On a sound Aztec that never happens, since every unit
 * of zBTC came through the gate. Whoever brings burns takes this as final and does not send the burn
 * again: its message stays in Aztec's outbox, where it can be brought once the total covers it.
 */
export class BurnRefused extends Error {
  constructor(
    readonly onAztecSats: bigint,
    readonly unitSats: bigint,
  ) {
    super(
      `The gate refuses the burn: it has ${onAztecSats} sats sent to Aztec and not taken back, short of the ${unitSats}-sat unit. ` +
        "The burn's message stays in Aztec's outbox and can be brought once the gate's total covers a unit",
    );
    this.name = 'BurnRefused';
  }
}

/**
 * A burn anyone can read in zBTC's public logs: its transaction on Aztec and that transaction's block,
 * what it names, and where its message sits in Aztec's outbox, once its epoch is proven.
 */
export type LoggedBurn = {
  txHash: string;
  blockNumber: number;
  script: Hex;
  fee: bigint;
  refundHash: Hex;
  secretHash: Hex;
  proof?: OutboxProof;
};

/** What the run asks of zBTC on Aztec. Each call is named by an ID and can be repeated: a repeat returns what the first gave. */
export interface AztecSide {
  readonly kind: 'client' | 'mock';
  /** A new secret kept under `id`, and its claim hash, which a private request carries. */
  newClaim(id: string): Promise<Hex>;
  /** Claims, for the run's account on Aztec, the mint message at leaf `index` sent under `id`'s claim hash; `key` is the message's hash. */
  claim(id: string, index: bigint, key: Hex): Promise<void>;
  /** Burns one of the account's units under a new secret kept under `id`, naming the script to pay and the operator's fee. */
  burn(id: string, script: Hex, fee: bigint): Promise<AztecBurn>;
  /** Waits until the burn's message can be taken from the outbox, and says where it sits. zBTC's client keeps what it found. */
  outboxProof(id: string): Promise<OutboxProof>;
  /** Claims the refund of `amount` sent under the hash of the secret of burn `id`. */
  claimRefund(id: string, amount: bigint, index: bigint, key: Hex): Promise<void>;
  /** Every burn zBTC's public logs show from Aztec block `fromBlock` on, oldest first, whoever made it. */
  burnLogs(fromBlock?: number): Promise<LoggedBurn[]>;
}

/** An outbox proof as zBTC's client prints it, every number a decimal string. */
type ProofJson = { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: Hex[] };

const proofOf = (p: ProofJson): OutboxProof => ({
  epoch: BigInt(p.epoch),
  numCheckpointsInEpoch: BigInt(p.numCheckpointsInEpoch),
  leafIndex: BigInt(p.leafIndex),
  path: p.path,
});

/** The start of the line zBTC's client prints its result on (aztec/client/zbtc-client.ts). */
export const RESULT_MARK = 'ZBTC-CLIENT-RESULT ';

/**
 * zBTC's client, run as `command`, split on spaces, with a command's arguments after it: on Windows,
 * for example, `wsl -e env ZBTC_NETWORK=testnet bash <the checkout, as WSL names it>/aztec/scripts/client.sh`.
 */
export function clientAztecSide(command: string): AztecSide {
  const [file, ...prefix] = command.split(' ').filter((part) => part.length > 0);
  if (!file) throw new Error("No command for zBTC's client");
  const run = promisify(execFile);
  const call = async (...args: string[]): Promise<Record<string, unknown>> => {
    const { stdout } = await run(file, [...prefix, ...args], { maxBuffer: 64 * 1024 * 1024 }).catch((err: { stdout?: string }) => ({ stdout: err.stdout ?? '' }));
    const line = stdout.split('\n').find((l) => l.startsWith(RESULT_MARK));
    if (!line) throw new Error(`zBTC's client gave no result for ${args[0]}`);
    const result = JSON.parse(line.slice(RESULT_MARK.length).trim()) as Record<string, unknown>;
    if (typeof result.error === 'string') throw new Error(`zBTC's client, ${args[0]}: ${result.error}`);
    return result;
  };
  return {
    kind: 'client',
    async newClaim(id) {
      return (await call('new-claim', '--id', id)).claimHash as Hex;
    },
    async claim(id, index, key) {
      await call('claim', '--id', id, '--index', String(index), '--key', key);
    },
    async burn(id, script, fee) {
      const b = await call('burn', '--id', id, '--script', script, '--fee', String(fee));
      return {
        txHash: b.txHash as string,
        script: b.script as Hex,
        fee: BigInt(String(b.fee)),
        refundHash: b.refundHash as Hex,
        secretHash: b.secretHash as Hex,
        cancelKey: b.cancelKey as Hex,
      };
    },
    async outboxProof(id) {
      return proofOf((await call('outbox-proof', '--id', id)) as ProofJson);
    },
    async claimRefund(id, amount, index, key) {
      await call('claim-refund', '--id', id, '--amount', String(amount), '--index', String(index), '--key', key);
    },
    async burnLogs(fromBlock) {
      const { burns } = (await call('burn-logs', ...(fromBlock === undefined ? [] : ['--from', String(fromBlock)]))) as {
        burns: (Omit<LoggedBurn, 'fee' | 'proof'> & { fee: string; proof: ProofJson | null })[];
      };
      return burns.map((b) => ({ ...b, fee: BigInt(b.fee), proof: b.proof ? proofOf(b.proof) : undefined }));
    },
  };
}

/** The mock rollup's version, and the Aztec address the gate takes zBTC's messages from, in a dry run. */
export const MOCK_ROLLUP_VERSION = 7n;
export const MOCK_ZBTC: Hex = `0x${'00'.repeat(30)}2b7c`;
/** Each burn the mock outbox is told of sits under a path of this many siblings. */
const MOCK_PATH_LENGTH = 4;

/**
 * TEST ONLY: deploys Aztec's inbox, outbox and rollup as mocks from `from`, for a bridge deployed beside
 * them with `{ rollup, zbtc: MOCK_ZBTC }` as its Aztec side.
 */
export async function deployMockAztec(evm: Evm, from: HDAccount): Promise<{ inbox: Address; outbox: Address; rollup: Address }> {
  const wallet = createWalletClient({ account: from, chain: evm.chain, transport: http(evm.url) });
  const deploy = async (name: string, args: unknown[]): Promise<Address> => {
    const { abi, bytecode } = loadArtifact(name, 'MockAztecMessages');
    const receipt = await evm.publicClient.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi, bytecode, args }) });
    if (!receipt.contractAddress) throw new Error(`Deploying ${name} failed`);
    return receipt.contractAddress;
  };
  const inbox = await deploy('MockAztecInbox', []);
  const outbox = await deploy('MockAztecOutbox', []);
  return { inbox, outbox, rollup: await deploy('MockAztecRollup', [inbox, outbox, MOCK_ROLLUP_VERSION]) };
}

/** A mock burn as its state file keeps it: the fee as a decimal string, beside where its message sits. */
type MockBurn = Omit<AztecBurn, 'fee'> & { fee: string; proof: { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: Hex[] } };
type MockState = { claims: Record<string, Hex>; burns: Record<string, MockBurn>; leaf: number };

/**
 * TEST ONLY: the Aztec side of a dry run, with Aztec's outbox mocked at `outbox`. It keeps its secrets
 * in `stateFile` and reads the file on every call, so a run started again finds them, and processes
 * that share the file see each other's secrets, as long as their calls do not overlap: the run's own
 * calls and those of the user's tools through the mock client (src/bin/mock-zbtc-client.ts).
 */
export function mockAztecSide(evm: Evm, from: HDAccount, outbox: Address, gate: Address, stateFile: string): AztecSide {
  const read = (): MockState => (existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as MockState) : { claims: {}, burns: {}, leaf: 0 });
  const write = (state: MockState): void => writeFileSync(stateFile, JSON.stringify(state, null, 2));
  /** A random element of Aztec's field: its first byte is zero. */
  const field = (): Hex => `0x00${bytesToHex(randomPrivateKeyBytes()).slice(2)}`;
  const mockAbi = loadArtifact('MockAztecOutbox', 'MockAztecMessages').abi;
  return {
    kind: 'mock',
    async newClaim(id) {
      const state = read();
      state.claims[id] ??= field();
      write(state);
      return state.claims[id]!;
    },
    async claim() {},
    async burn(id, script, fee) {
      const known = read().burns[id];
      if (known) return { ...known, fee: BigInt(known.fee) };
      const cancelKey = randomPrivateKeyBytes();
      const refundHash: Hex = `0x${bytesToHex(sha256(cancelKey))}`;
      const secretHash = field();
      const content = (await evm.publicClient.readContract({
        address: gate,
        abi: loadArtifact('AztecGate').abi,
        functionName: 'burnContent',
        args: [script, fee, refundHash, secretHash],
      })) as Hex;
      const message = { sender: { actor: MOCK_ZBTC, version: MOCK_ROLLUP_VERSION }, recipient: { actor: gate, chainId: BigInt(await evm.publicClient.getChainId()) }, content };
      const hash = (await evm.publicClient.readContract({ address: outbox, abi: mockAbi, functionName: 'messageHash', args: [message] })) as Hex;
      // The leaf is taken in the file before the outbox is told of it, so no other burn takes it too.
      const taking = read();
      const leafIndex = BigInt(taking.leaf++);
      write(taking);
      await sendCall(evm, from, { address: outbox, abi: mockAbi, functionName: 'prove', args: [1n, leafIndex, BigInt(MOCK_PATH_LENGTH), hash] });
      const proof = { epoch: '1', numCheckpointsInEpoch: '1', leafIndex: String(leafIndex), path: Array.from({ length: MOCK_PATH_LENGTH }, () => zeroHash) };
      const state = read();
      state.burns[id] = { txHash: `mock-${id}`, script, fee: String(fee), refundHash, secretHash, cancelKey: `0x${bytesToHex(cancelKey)}`, proof };
      write(state);
      return { ...state.burns[id]!, fee };
    },
    async outboxProof(id) {
      const b = read().burns[id];
      if (!b) throw new Error(`No mock burn named ${id}`);
      return proofOf(b.proof);
    },
    async claimRefund() {},
    // Every mock burn's message is proven when it is made, and the mock has no blocks, so each is in
    // block 0. The state file stands in for zBTC's public logs: what it gives holds no cancel key.
    async burnLogs() {
      return Object.values(read().burns)
        .sort((a, b) => Number(a.proof.leafIndex) - Number(b.proof.leafIndex))
        .map((b) => ({
          txHash: b.txHash,
          blockNumber: 0,
          script: b.script,
          fee: BigInt(b.fee),
          refundHash: b.refundHash,
          secretHash: b.secretHash,
          proof: proofOf(b.proof),
        }));
    },
  };
}
