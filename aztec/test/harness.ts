// Sets up zBTC, the fee reserve, the fee credit and the portal on Aztec's local network, and the helpers
// the tests share.
//
// Parties:
// - The deployer, the local network's first funded test account, deploys the Aztec contracts and pays
//   for its own transactions, including the ones that bring L1 messages into a block.
// - Users are fresh accounts with no Fee Juice of their own: whatever they do is paid by the reserve
//   or by their credit in the fee credit contract.
// - On L1, the minter (STUB) sends mint and refund messages, a funder bridges Fee Juice, and a bringer,
//   who is nobody's user, brings burn messages to the portal.

import { readFileSync } from 'node:fs';
import { NO_FROM } from '@aztec-labs/aztec.js/account';
import { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { type ContractArtifact, loadContractArtifact } from '@aztec-labs/aztec.js/abi';
import { Contract } from '@aztec-labs/aztec.js/contracts';
import { computeSecretHash } from '@aztec-labs/aztec.js/crypto';
import { L1FeeJuicePortalManager, type L2AmountClaim } from '@aztec-labs/aztec.js/ethereum';
import { Fq, Fr } from '@aztec-labs/aztec.js/fields';
import { createLogger } from '@aztec-labs/aztec.js/log';
import { waitForL1ToL2MessageReady } from '@aztec-labs/aztec.js/messaging';
import { type AztecNode, createAztecNodeClient, waitForNode } from '@aztec-labs/aztec.js/node';
import { getFeeJuiceBalance } from '@aztec-labs/aztec.js/utils';
import { getInitialTestAccountsData } from '@aztec-labs/accounts/testing';
import { createExtendedL1Client } from '@aztec-labs/ethereum/client';
import { Gas, GasFees } from '@aztec-labs/stdlib/gas';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { EmbeddedWallet } from '@aztec-labs/wallets/embedded';
import type { CompleteAddress } from '@aztec-labs/stdlib/contract';
import { type BurnSecret, burnContent, burnSecret } from '../client/burns.ts';
export type { BurnSecret } from '../client/burns.ts';
import {
  type Abi,
  type Account,
  type Hex,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  getContractAddress,
  http,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { foundry } from 'viem/chains';

const AZTEC_ROOT = new URL('..', import.meta.url).pathname;
const REPO_ROOT = new URL('../..', import.meta.url).pathname;

export const NODE_URL = process.env.AZTEC_NODE_URL ?? 'http://127.0.0.1:8080';
export const L1_RPC_URL = process.env.L1_RPC_URL ?? 'http://127.0.0.1:8546';

/** The deposit unit and dust limit of the stage 2 settings, in satoshis. */
export const UNIT = 5_000_000n;
export const DUST_LIMIT = 546n;

/**
 * Anvil's well-known test mnemonic. The local network's own sequencer uses its first account, so the
 * tests use later ones and never race it for nonces.
 */
const TEST_MNEMONIC = 'test test test test test test test test test test test junk';
const l1Account = (index: number): Account => mnemonicToAccount(TEST_MNEMONIC, { addressIndex: index });

export const log = createLogger('azad-btc:zbtc-test');

// -------------------- Artifacts --------------------

function aztecArtifact(name: string): ContractArtifact {
  return loadContractArtifact(JSON.parse(readFileSync(`${AZTEC_ROOT}target/${name}.json`, 'utf8')));
}

function portalArtifact(): { abi: Abi; bytecode: Hex } {
  const json = JSON.parse(readFileSync(`${REPO_ROOT}contracts/out/StubAztecPortal.sol/StubAztecPortal.json`, 'utf8'));
  return { abi: json.abi, bytecode: json.bytecode.object };
}

export const artifacts = {
  zbtc: aztecArtifact('zbtc_contract-Zbtc'),
  reserve: aztecArtifact('fee_reserve_contract-FeeReserve'),
  credit: aztecArtifact('fee_credit_contract-FeeCredit'),
  setupThenRevert: aztecArtifact('setup_then_revert_contract-SetupThenRevert'),
  portal: portalArtifact(),
};

// -------------------- Setup --------------------

/** The caps the reserve is deployed with, and the gas settings a reserve-paid transaction uses. */
export type Caps = {
  daGas: number;
  l2Gas: number;
  feePerDaGas: bigint;
  feePerL2Gas: bigint;
  priorityFeePerDaGas: bigint;
  priorityFeePerL2Gas: bigint;
};

export type Setup = {
  node: AztecNode;
  wallet: EmbeddedWallet;
  deployer: AztecAddress;
  zbtc: Contract;
  reserve: Contract;
  credit: Contract;
  caps: Caps;
  l1: {
    publicClient: ReturnType<typeof createPublicClient>;
    minter: ReturnType<typeof createWalletClient>;
    bringer: ReturnType<typeof createWalletClient>;
    feeJuice: L1FeeJuicePortalManager;
    chainId: number;
  };
  portal: { address: Hex; abi: Abi };
  rollupVersion: bigint;
};

function walletClient(index: number) {
  return createWalletClient({ account: l1Account(index), chain: foundry, transport: http(L1_RPC_URL) });
}

/**
 * Deploys everything. `capsFor` picks the reserve's caps from the network's current minimum fees per
 * unit of gas, which a transaction must at least offer, and the most gas the network admits in one
 * transaction.
 */
export async function setUp(capsFor: (minFees: GasFees, maxTxGas: Gas) => Caps): Promise<Setup> {
  const node = createAztecNodeClient(NODE_URL);
  await waitForNode(node);
  const { txsLimits } = await node.getNodeInfo();
  const caps = capsFor(await node.getCurrentMinFees(), new Gas(txsLimits.gas.daGas, txsLimits.gas.l2Gas));
  log.info(`reserve caps: ${JSON.stringify(caps, (_, v) => (typeof v === 'bigint' ? v.toString() : v))}`);
  const wallet = await EmbeddedWallet.create(node, { ephemeral: true, pxe: { proverEnabled: false } });

  const [first] = await getInitialTestAccountsData();
  const deployerManager = await wallet.createSchnorrInitializerlessAccount(first.secret, first.salt, first.signingKey);
  const deployer = deployerManager.address;

  const publicClient = createPublicClient({ chain: foundry, transport: http(L1_RPC_URL) });
  const minter = walletClient(5);
  const bringer = walletClient(6);
  const funder = createExtendedL1Client([L1_RPC_URL], l1Account(7), foundry);
  const feeJuice = await L1FeeJuicePortalManager.new(node, funder, log);
  const { l1ContractAddresses, rollupVersion } = await node.getNodeInfo();

  // zBTC needs the portal's address and the portal needs zBTC's, so the portal's is worked out first
  // from its deployer's next nonce.
  const nonce = await publicClient.getTransactionCount({ address: minter.account!.address });
  const portalAddress = getContractAddress({ from: minter.account!.address, nonce: BigInt(nonce) });

  const { contract: zbtc } = await Contract.deploy(wallet, artifacts.zbtc, [
    EthAddress.fromString(portalAddress),
    UNIT,
    DUST_LIMIT,
  ]).send({ from: deployer });

  const deployHash = await minter.deployContract({
    abi: artifacts.portal.abi,
    bytecode: artifacts.portal.bytecode,
    account: minter.account!,
    chain: foundry,
    args: [
      {
        rollup: l1ContractAddresses.rollupAddress.toString(),
        zbtc: zbtc.address.toString(),
        minter: minter.account!.address,
        depositUnit: UNIT,
        dustLimit: DUST_LIMIT,
      },
    ],
  });
  const deployReceipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
  if (deployReceipt.contractAddress?.toLowerCase() !== portalAddress.toLowerCase()) {
    throw new Error(`portal landed at ${deployReceipt.contractAddress}, not ${portalAddress}`);
  }

  const { contract: reserve } = await Contract.deploy(wallet, artifacts.reserve, [
    zbtc.address,
    caps.daGas,
    caps.l2Gas,
    caps.feePerDaGas,
    caps.feePerL2Gas,
    caps.priorityFeePerDaGas,
    caps.priorityFeePerL2Gas,
  ]).send({ from: deployer });

  const { contract: credit } = await Contract.deploy(wallet, artifacts.credit, []).send({ from: deployer });

  return {
    node,
    wallet,
    deployer,
    zbtc,
    reserve,
    credit,
    caps,
    l1: { publicClient, minter, bringer, feeJuice, chainId: foundry.id },
    portal: { address: portalAddress, abi: artifacts.portal.abi },
    rollupVersion: BigInt(rollupVersion),
  };
}

/** A fresh account with no Fee Juice. Its key is fixed in its address, so it needs no deployment. */
export async function newUser(s: Setup): Promise<AztecAddress> {
  return (await newUserWithKeys(s)).account.address;
}

/**
 * A fresh account, as `newUser` makes one, with everything that is public about it: its address, the
 * partial address and public keys the address is made from, and the key that signs for it. Also the
 * secret and salt it was made from, with which another wallet makes the same account.
 */
export async function newUserWithKeys(
  s: Setup,
): Promise<{ account: CompleteAddress; secret: Fr; salt: Fr; signingKey: Fq }> {
  const secret = Fr.random();
  const salt = Fr.random();
  const signingKey = Fq.random();
  const manager = await s.wallet.createSchnorrInitializerlessAccount(secret, salt, signingKey);
  return { account: await manager.getCompleteAddress(), secret, salt, signingKey };
}

// -------------------- Gas --------------------

/** Gas settings for a transaction the reserve pays, within its caps unless overridden. */
export function reserveGas(s: Setup, overrides: Partial<Caps> & { teardownL2Gas?: number } = {}) {
  const c = { ...s.caps, ...overrides };
  return {
    gasLimits: new Gas(c.daGas, c.l2Gas),
    teardownGasLimits: new Gas(0, overrides.teardownL2Gas ?? 0),
    maxFeesPerGas: new GasFees(c.feePerDaGas, c.feePerL2Gas),
    maxPriorityFeesPerGas: new GasFees(c.priorityFeePerDaGas, c.priorityFeePerL2Gas),
  };
}

/**
 * Gas settings for a transaction paid from a credit: room for a transfer or a credit's loading, at the
 * reserve's fees per unit of gas. A credit is charged the whole fee limit, so the limits stay close to
 * what such a transaction uses.
 */
export function creditGas(s: Setup) {
  return {
    gasLimits: new Gas(8_000, 1_200_000),
    teardownGasLimits: new Gas(0, 0),
    maxFeesPerGas: new GasFees(s.caps.feePerDaGas, s.caps.feePerL2Gas),
    maxPriorityFeesPerGas: new GasFees(0n, 0n),
  };
}

/** The most a transaction with these settings can cost: what the fee credit charges a credit. */
export function feeLimitOf(settings: { gasLimits: Gas; maxFeesPerGas: GasFees }): bigint {
  return (
    BigInt(settings.gasLimits.daGas) * settings.maxFeesPerGas.feePerDaGas +
    BigInt(settings.gasLimits.l2Gas) * settings.maxFeesPerGas.feePerL2Gas
  );
}

export async function feeJuiceOf(s: Setup, address: AztecAddress): Promise<bigint> {
  return await getFeeJuiceBalance(address, s.node);
}

// -------------------- L1 to Aztec --------------------

/**
 * Makes the local network build a block. It builds only when a transaction waits, and a message from
 * L1 can be claimed only once a block has taken it in. The deployer sends itself nothing.
 */
export async function nudge(s: Setup): Promise<void> {
  await s.zbtc.methods.transfer(s.deployer, 0n).send({ from: s.deployer });
}

async function waitForMessage(s: Setup, key: Hex): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await nudge(s);
    if (await waitForL1ToL2MessageReady(s.node, Fr.fromString(key), { timeoutSeconds: 10 }).catch(() => false)) {
      return;
    }
  }
  throw new Error(`L1 to L2 message ${key} never became ready`);
}

/** A depositor's secret and the claim hash its deposit request carries. */
export async function newClaimSecret(): Promise<{ secret: Fr; claimHash: Fr }> {
  const secret = Fr.random();
  return { secret, claimHash: await computeSecretHash(secret) };
}

/** Sends a call on L1 and returns the arguments of the first `eventName` that `contract` logged in it. */
export async function sendL1(
  s: Setup,
  from: ReturnType<typeof createWalletClient>,
  contract: { address: Hex; abi: Abi },
  functionName: string,
  args: unknown[],
  eventName: string,
): Promise<Record<string, unknown>> {
  const hash = await from.writeContract({
    address: contract.address,
    abi: contract.abi,
    functionName,
    args,
    account: from.account!,
    chain: foundry,
  });
  const receipt = await s.l1.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${functionName} reverted`);
  const event = receipt.logs
    .filter(l => l.address.toLowerCase() === contract.address.toLowerCase())
    .map(l => decodeEventLog({ abi: contract.abi, data: l.data, topics: l.topics }))
    .find(e => e.eventName === eventName);
  if (!event) throw new Error(`no ${eventName} event`);
  return event.args as unknown as Record<string, unknown>;
}

/** STUB: the minter sends a mint message under `claimHash`, as a confirmed deposit would. */
export async function sendMint(s: Setup, claimHash: Fr): Promise<{ key: Hex; index: bigint }> {
  const { key, index } = (await sendL1(s, s.l1.minter, s.portal, 'sendMint', [claimHash.toString()], 'MintSent')) as {
    key: Hex;
    index: bigint;
  };
  await waitForMessage(s, key);
  return { key, index };
}

/** STUB: the minter sends a refund of `amount` under `secretHash`, as a cancel or a paid withdrawal would. */
export async function sendRefund(s: Setup, secretHash: Hex, amount: bigint): Promise<{ key: Hex; index: bigint }> {
  const { key, index } = (await sendL1(s, s.l1.minter, s.portal, 'sendRefund', [secretHash, amount], 'RefundSent')) as {
    key: Hex;
    index: bigint;
  };
  await waitForMessage(s, key);
  return { key, index };
}

/** Waits until an L1-to-L2 message can be claimed. */
export async function messageReady(s: Setup, key: Hex): Promise<void> {
  await waitForMessage(s, key);
}

/** Bridges Fee Juice from L1 to `to`, under a fresh secret, and waits until it can be claimed. */
export async function bridgeFeeJuice(s: Setup, to: AztecAddress): Promise<L2AmountClaim> {
  const claim = await s.l1.feeJuice.bridgeTokensPublic(to, undefined, true);
  await waitForMessage(s, claim.messageHash);
  return claim;
}

// -------------------- Aztec to L1 --------------------

/** Pads a Bitcoin output script with zeros to the 34 bytes zBTC's burn takes. */
export function paddedScript(script: Hex): { bytes: number[]; length: number } {
  const raw = Buffer.from(script.slice(2), 'hex');
  const bytes = new Array(34).fill(0);
  raw.forEach((b, i) => (bytes[i] = b));
  return { bytes, length: raw.length };
}

/** A SegWit version 0 key-hash script. */
export function segwitScript(): Hex {
  return `0x0014${Buffer.from(Fr.random().toBuffer().subarray(0, 20)).toString('hex')}`;
}

/** The seed phrase the tests' burn secrets come from, as a wallet's own seed phrase would make them. */
export const TEST_SEED = TEST_MNEMONIC;

/** A new burn secret, from the tests' seed and a random number, with what zBTC's burn makes of it. */
export async function newBurnSecret(): Promise<BurnSecret> {
  return await burnSecret(TEST_SEED, Fr.random());
}

/** Where a message sits in Aztec's outbox, in the shape of `AztecMessages.OutboxProof`. */
export type OutboxProof = { epoch: bigint; numCheckpointsInEpoch: bigint; leafIndex: bigint; path: Hex[] };

/** Waits until the epoch of the message zBTC sent in `txHash` to `recipient` is settled, and returns where it sits. */
export async function outboxProof(s: Setup, txHash: unknown, recipient: Hex, content: Fr): Promise<OutboxProof> {
  const leaf = await computeL2ToL1MessageHash({
    l2Sender: s.zbtc.address,
    l1Recipient: EthAddress.fromString(recipient),
    content,
    rollupVersion: new Fr(s.rollupVersion),
    chainId: new Fr(s.l1.chainId),
  });
  let witness;
  for (let i = 0; i < 120 && !witness; i++) {
    witness = await s.node.getL2ToL1MembershipWitness(txHash as never, leaf);
    if (!witness) await new Promise(r => setTimeout(r, 1000));
  }
  if (!witness) throw new Error('the burn epoch was never settled');
  return {
    epoch: BigInt(witness.epochNumber),
    numCheckpointsInEpoch: BigInt(witness.numCheckpointsInEpoch),
    leafIndex: witness.leafIndex,
    path: witness.siblingPath.toFields().map((f: Fr) => f.toString() as Hex),
  };
}

/**
 * Waits until the epoch of the burn sent in `txHash` is settled, and brings its message to the portal
 * from the bringer's account. Returns the burn's number in the portal.
 */
export async function bringBurn(
  s: Setup,
  txHash: unknown,
  script: Hex,
  fee: bigint,
  burn: Pick<BurnSecret, 'refundHash' | 'secretHash'>,
): Promise<bigint> {
  const content = burnContent(script, fee, burn.refundHash, burn.secretHash);
  const proof = await outboxProof(s, txHash, s.portal.address, content);
  const args = await sendL1(
    s,
    s.l1.bringer,
    s.portal,
    'consumeBurn',
    [script, fee, burn.refundHash, burn.secretHash, proof],
    'BurnRecorded',
  );
  return args.id as bigint;
}

export { NO_FROM };
