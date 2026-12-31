// The input of the reduced proof program, and the program itself run as a process of its own
// (SPEC.md section 2.7, item 6; section 12, stage 2 build order step 7b). The program is what an
// operator proves when its claim on a deposit is challenged: that it paid a withdrawal matched to
// that deposit. Its checks are in rust/circuit-check/withdrawal-check, and this file gathers what
// they read:
//   - the stage 2 contracts' storage, with eth_getProof against a block's state root: the
//     withdrawal at the desk, its match and the history of its matches at the portal, the
//     deposit's batch, the operator's place in the register and its circuit's commit at the
//     transaction set, the copies that commit kept at the circuit check, and the header source's
//     chain;
//   - the deposit's transaction, whose data output names its request, and the request's part of
//     its batch's assignment with its Merkle proof;
//   - the payment on Bitcoin, its block's Merkle branch and the headers on top of it;
//   - for a withdrawal matched again, how each earlier match ended on Bitcoin.
//
// STUB: Ethereum's finality. One trusted key signs the state root the program reads, in the place
// of a proof of Ethereum's consensus (SPEC.md section 8, open). Its secret comes from a public
// label, so the program built with it is for local chains alone.
//
// WITHDRAWAL_PROGRAM names the program built from rust/circuit-check's `withdrawal` binary, the
// way CIRCUIT_PROGRAM names rust/circuit (src/circuitProgram.ts): `wsl -e <its path in WSL>` runs
// a Linux build from Windows.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RawTx, Transaction } from '@scure/btc-signer';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { decodeEventLog, decodeFunctionData, encodeAbiParameters, getAddress, getContractAddress, keccak256, toHex, type Address, type Hex, type Log } from 'viem';
import { privateKeyToAddress, sign } from 'viem/accounts';
import { doubleSha256, inclusionOf, toShown } from './bitcoinProof.ts';
import { bytesToHex, hexToBytes } from './bytes.ts';
import { programFrom, programPath, type CircuitProgram } from './circuitProgram.ts';
import { ANVIL_CHAIN_ID, loadArtifact, type Evm } from './evm.ts';
import { merkleProof, splitItems } from './merkle.ts';
import type { BitcoinRpc } from './rpc.ts';
import { txOf } from './stage2Bitcoin.ts';
import { assignedPlaces, rosterOf, PLACE_BYTES } from './stage2Chain.ts';

/** The blocks a payment's block and those on top of it must number, its own counted. */
export const PAYMENT_CONFIRMATIONS = 6;
/** The same for each transaction that shows an earlier match ended. */
export const FAILURE_CONFIRMATIONS = 144;

/** STUB: the label whose SHA-256 is the finality key's secret. */
export const STUB_FINALITY_LABEL = 'azad-btc/stub-finality';
/** What the finality key signs ahead of the chain ID, the block number and the state root. */
const FINALITY_TAG = toHex(utf8ToBytes('azad-btc stub finality'), { size: 32 }) as Hex;

/** The storage slots the program reads (rust/circuit-check/withdrawal-check/src/settings.rs). */
const SLOTS = {
  deskWithdrawals: 2n,
  portalHolds: 2n,
  portalDeposits: 3n,
  portalMatchHistory: 4n,
  setBatches: 0n,
  setCommits: 2n,
  setOperators: 4n,
  checkCommits: 4n,
  headersTip: 0n,
  headersHashAt: 1n,
};
/** Where in a commit of the circuit check the first of the two words of kept copies is. */
const COMMIT_KEPT = 3n;

/** Where the deploy script creates each contract the program reads, counted from the circuit check. */
const AFTER_CIRCUIT_CHECK = { headers: -3n, challengeSet: 1n, portal: 3n, desk: 4n };

/** STUB: the finality key's secret. */
export function stubFinalitySecret(): Uint8Array {
  return sha256(utf8ToBytes(STUB_FINALITY_LABEL));
}

/** STUB: the finality key's address, which every build of the program names. */
export function stubFinalityAddress(): Address {
  return privateKeyToAddress(toHex(stubFinalitySecret()));
}

/** STUB: the finality key's word for a state root: its signature over the chain, the block and the root. */
export async function vouchForStateRoot(chainId: bigint, blockNumber: bigint, stateRoot: Hex, secret: Uint8Array = stubFinalitySecret()): Promise<Hex> {
  const hash = keccak256(
    encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes32' }], [FINALITY_TAG, chainId, blockNumber, stateRoot]),
  );
  return sign({ hash, privateKey: `0x${bytesToHex(secret)}`, to: 'hex' });
}

// -------------------- The input --------------------

export type InclusionInput = { tx: Hex; index: number; siblings: Hex[]; height: number; headers: Hex[] };
export type MatchEndInput = { claimFailed: { challenge: InclusionInput; end: InclusionInput } } | { depositSpent: { spend: InclusionInput } };
export type EarlierMatchInput = { deposit: Hex; claimTxids: Hex[]; proofTxids: Hex[]; end: MatchEndInput };
export type AccountProofInput = {
  address: Address;
  nonce: number;
  balance: Hex;
  storageRoot: Hex;
  codeHash: Hex;
  proof: Hex[];
  storage: { slot: Hex; value: Hex; proof: Hex[] }[];
};

/** What the program reads, in the JSON form `withdrawal` takes (rust/circuit-check/withdrawal-check/src/input.rs). */
export type WithdrawalProofInput = {
  chainId: number;
  deployer: Address;
  circuitCheckNonce: number;
  finality: { blockNumber: number; stateRoot: Hex; signature: Hex };
  accounts: AccountProofInput[];
  withdrawal: number;
  depositTx: Hex;
  batchFirst: number;
  assignment: Hex;
  assignmentProof: Hex[];
  payment: InclusionInput;
  earlier: EarlierMatchInput[];
};

/** The contracts the program reads. */
export type WithdrawalProofContracts = { circuitCheck: Address; headers: Address; challengeSet: Address; portal: Address; desk: Address };

/**
 * Where the gatherer reads: the chain the contracts are on, from `evm.fromBlock`, and a Bitcoin node
 * that has every transaction it reads, by a transaction index or, on a pruned node, among its recent
 * blocks (`txOf`).
 */
export type WithdrawalProofSources = { evm: Evm; bitcoin: BitcoinRpc; contracts: WithdrawalProofContracts; deployer: Address };

export type GatherOptions = {
  /** The block whose state the program reads. The latest when left out. */
  blockNumber?: bigint;
  /** STUB: signs the state root. The stub key's own signature when left out. */
  vouch?: Vouch;
};

const hexOf = (b: Uint8Array): Hex => `0x${bytesToHex(b)}`;
const word = (n: bigint): Hex => toHex(n, { size: 32 });
const mappingSlot = (key: Hex, slot: bigint | Hex): Hex => keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [key, BigInt(slot)]));
const plus = (slot: Hex, n: bigint): Hex => toHex((BigInt(slot) + n) % (1n << 256n), { size: 32 });

/** The header source's slot for the block it has at `height`. */
export function hashAtSlot(height: number): Hex {
  return mappingSlot(word(BigInt(height)), SLOTS.headersHashAt);
}

/** The slot `field` words into operator `operator`'s entry in the transaction set's register: 0 for its address, 3 for its payout script. */
export function operatorEntrySlot(operator: number, field: bigint): Hex {
  return plus(keccak256(word(SLOTS.setOperators)), 4n * BigInt(operator) + field);
}

/** The slots a `bytes` value of `length` bytes kept at `slot` takes: its own, and past 31 bytes those its hash names. */
export function bytesSlots(slot: Hex, length: number): Hex[] {
  const slots: Hex[] = [slot];
  if (length >= 32) for (let i = 0n; i * 32n < BigInt(length); i++) slots.push(plus(keccak256(slot), i));
  return slots;
}

/** A transaction in the form its ID is the hash of: without witnesses. */
export function withoutWitnesses(raw: Uint8Array): Uint8Array {
  return RawTx.encode({ ...RawTx.decode(raw), segwitFlag: false, witnesses: undefined });
}

/**
 * Gathers the program's input for withdrawal `id`, as its operator proves it when its claim on the
 * deposit the withdrawal is matched to now is challenged. The header source must hold the blocks
 * the program asks for on top of each transaction it reads.
 */
export async function gatherWithdrawalProof(src: WithdrawalProofSources, id: bigint, options: GatherOptions = {}): Promise<WithdrawalProofInput> {
  const { evm, bitcoin, contracts: c } = src;
  const client = evm.publicClient;
  const chainId = BigInt(await client.getChainId());
  const circuitCheckNonce = await nonceOf(evm, src.deployer, c);
  const block = await client.getBlock(options.blockNumber === undefined ? { blockTag: 'latest' } : { blockNumber: options.blockNumber });
  const at = block.number!;
  const read = async (address: Address, contract: string, functionName: string, args: unknown[]): Promise<unknown> =>
    client.readContract({ address, abi: loadArtifact(contract).abi, functionName, args, blockNumber: at });
  const slots = new Map<Address, Set<Hex>>();
  const need = (address: Address, ...wanted: Hex[]): void => {
    const set = slots.get(address) ?? new Set<Hex>();
    for (const s of wanted) set.add(s);
    slots.set(address, set);
  };
  const needBytes = (address: Address, slot: Hex, length: number): void => need(address, ...bytesSlots(slot, length));

  // The withdrawal, its match and the history of its matches.
  const w = (await read(c.desk, 'WithdrawalDesk', 'withdrawal', [id])) as { status: number; operator: number; deposit: Hex; script: Hex };
  if (w.status !== 2) throw new Error(`Withdrawal ${id} is not paid`);
  const operator = w.operator;
  const record = mappingSlot(word(id), SLOTS.deskWithdrawals);
  need(c.desk, record, plus(record, 1n), plus(record, 2n));
  needBytes(c.desk, plus(record, 3n), (w.script.length - 2) / 2);
  need(c.portal, mappingSlot(w.deposit, SLOTS.portalHolds), mappingSlot(word(id), SLOTS.portalMatchHistory));
  const portalLogs = await logsUpTo(evm, c.portal, at);
  const matched = events(portalLogs, 'ChallengePortal', 'MatchFinal')
    .filter((e) => e.args.withdrawalId === id)
    .map((e) => e.args.depositTxid as Hex);
  if (matched.length === 0 || matched[matched.length - 1]!.toLowerCase() !== w.deposit.toLowerCase()) {
    throw new Error(`Withdrawal ${id}'s last final match is not the deposit it names`);
  }

  // The deposit's request, its batch, and the operator's place in the register.
  const depositShown = toShown(hexToBytes(w.deposit.slice(2)));
  const deposit = await txOf(bitcoin, depositShown);
  if (!deposit) throw new Error(`The node does not have deposit ${depositShown}`);
  const depositTx = withoutWitnesses(hexToBytes(deposit.hex));
  const data = Transaction.fromRaw(depositTx, { allowUnknownOutputs: true }).getOutput(1).script!;
  const request = BigInt(`0x${bytesToHex(data.subarray(34, 42))}`);
  const batch = await batchOf(evm, c.challengeSet, request, at);
  const size = batch.assignment.length / batch.count;
  const parts = splitItems(batch.assignment, size);
  const index = Number(request - batch.first);
  if (size % PLACE_BYTES !== 0) throw new Error(`Batch ${batch.first}'s assignment is not whole places`);
  need(c.challengeSet, mappingSlot(word(batch.first), SLOTS.setBatches), word(SLOTS.setOperators), operatorEntrySlot(operator, 0n));

  // The operator's circuit: its commit's place in the operator's stock, and the copies the commit kept.
  const perRequest = size / PLACE_BYTES;
  const assigned = assignedPlaces({ ...batch, epoch: 0n, root: '0x' }, index, perRequest).find((p) => p.operator === operator);
  if (!assigned) throw new Error(`Operator ${operator} does not serve request ${request}`);
  const roster = rosterOf(evm, c.challengeSet, perRequest);
  const [{ account }, { number }] = await Promise.all([roster.operator(operator), roster.commit(operator, assigned.commit)]);
  need(c.challengeSet, mappingSlot(word(BigInt(assigned.commit)), mappingSlot(word(BigInt(operator)), SLOTS.setCommits)));
  const kept = plus(mappingSlot(word(number), mappingSlot(word(BigInt(account)), SLOTS.checkCommits)), COMMIT_KEPT);
  need(c.circuitCheck, kept, plus(kept, 1n));

  // The payment, under the blocks the program asks for.
  const paid = events(await logsUpTo(evm, c.desk, at), 'WithdrawalDesk', 'WithdrawalPaid').find((e) => e.args.id === id);
  if (!paid) throw new Error(`No proof of withdrawal ${id}'s payment is logged`);
  const paymentTxid = hexToBytes((paid.args.paymentTxid as Hex).slice(2));
  const payment = await inclusionWithBlocks(bitcoin, toShown(paymentTxid), PAYMENT_CONFIRMATIONS);
  need(c.headers, word(SLOTS.headersTip), hashAtSlot(payment.last));

  // How each earlier match ended.
  const earlier: EarlierMatchInput[] = [];
  for (const deposit of matched.slice(0, -1)) {
    const ended = await earlierEnd(evm, bitcoin, c.portal, portalLogs, deposit, operator);
    const depositRecord = mappingSlot(deposit, SLOTS.portalDeposits);
    need(c.portal, depositRecord, plus(depositRecord, 1n));
    for (const last of ended.lasts) need(c.headers, hashAtSlot(last));
    if ('depositSpent' in ended.end) {
      const registered = (await read(c.challengeSet, 'ChallengeSet', 'operatorAt', [BigInt(operator)])) as { script: Hex };
      needBytes(c.challengeSet, operatorEntrySlot(operator, 3n), (registered.script.length - 2) / 2);
    }
    earlier.push({ deposit, claimTxids: ended.claimTxids, proofTxids: ended.proofTxids, end: ended.end });
  }

  const accounts: AccountProofInput[] = [];
  for (const [address, wanted] of slots) accounts.push(await proveAccount(evm, address, [...wanted], at));
  const vouch = options.vouch ?? ((chain, number, root) => vouchForStateRoot(chain, number, root));
  return {
    chainId: Number(chainId),
    deployer: src.deployer,
    circuitCheckNonce: Number(circuitCheckNonce),
    finality: { blockNumber: Number(at), stateRoot: block.stateRoot, signature: await vouch(chainId, at, block.stateRoot) },
    accounts,
    withdrawal: Number(id),
    depositTx: hexOf(depositTx),
    batchFirst: Number(batch.first),
    assignment: hexOf(parts[index]!),
    assignmentProof: merkleProof(parts, index).map(hexOf),
    payment: payment.input,
    earlier,
  };
}

/** An account and some slots of its storage, proven against the state root of block `at`. */
export async function proveAccount(evm: Evm, address: Address, slots: Hex[], at: bigint): Promise<AccountProofInput> {
  const proof = await evm.publicClient.getProof({ address, storageKeys: slots, blockNumber: at });
  return {
    address,
    nonce: proof.nonce,
    balance: word(proof.balance),
    storageRoot: proof.storageHash,
    codeHash: proof.codeHash,
    proof: proof.accountProof,
    storage: proof.storageProof.map((s) => ({ slot: toHex(BigInt(s.key), { size: 32 }), value: word(s.value), proof: s.proof })),
  };
}

/** The slots of withdrawal `id`'s record at the desk the program reads: its first, which holds its status and fee, the next, which holds its operator, its deposit two after the first, and its script three after. */
export function withdrawalSlots(id: bigint): { record: Hex; operator: Hex; deposit: Hex; script: Hex } {
  const record = mappingSlot(word(id), SLOTS.deskWithdrawals);
  return { record, operator: plus(record, 1n), deposit: plus(record, 2n), script: plus(record, 3n) };
}

/** The deployer's count of transactions when it created the circuit check, checked against the other contracts. */
async function nonceOf(evm: Evm, deployer: Address, c: WithdrawalProofContracts): Promise<bigint> {
  const sent = BigInt(await evm.publicClient.getTransactionCount({ address: deployer }));
  for (let n = 0n; n < sent; n++) {
    if (getContractAddress({ from: deployer, nonce: n }).toLowerCase() !== c.circuitCheck.toLowerCase()) continue;
    for (const [name, offset] of Object.entries(AFTER_CIRCUIT_CHECK)) {
      const expected = getContractAddress({ from: deployer, nonce: n + offset });
      if (expected.toLowerCase() !== c[name as keyof typeof AFTER_CIRCUIT_CHECK].toLowerCase()) {
        throw new Error(`The ${name} is not where the deploy script creates it beside the circuit check`);
      }
    }
    return n;
  }
  throw new Error(`${deployer} did not create the circuit check ${c.circuitCheck}`);
}

async function logsUpTo(evm: Evm, address: Address, at: bigint): Promise<Log[]> {
  return (await evm.logs(address)).filter((log) => log.blockNumber !== null && log.blockNumber <= at);
}

type Event = { eventName: string; args: Record<string, unknown>; transactionHash: Hex };

function events(logs: Log[], contract: string, eventName: string): Event[] {
  const abi = loadArtifact(contract).abi;
  const found: Event[] = [];
  for (const log of logs) {
    try {
      const e = decodeEventLog({ abi, data: log.data, topics: log.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
      if (e.eventName === eventName) found.push({ ...e, transactionHash: log.transactionHash! });
    } catch {
      // Another event of the contract's.
    }
  }
  return found;
}

/** The batch that holds request `request`, from the transaction set's log. */
async function batchOf(evm: Evm, challengeSet: Address, request: bigint, at: bigint): Promise<{ first: bigint; count: number; assignment: Uint8Array }> {
  for (const e of events(await logsUpTo(evm, challengeSet, at), 'ChallengeSet', 'BatchOpened')) {
    const first = e.args.first as bigint;
    const count = Number(e.args.count as bigint);
    if (request >= first && request < first + BigInt(count)) return { first, count, assignment: hexToBytes((e.args.assignment as Hex).slice(2)) };
  }
  throw new Error(`No batch holds request ${request}`);
}

/** A transaction, its block's Merkle branch, and the `confirmations` headers from its block up. */
export async function inclusionWithBlocks(bitcoin: BitcoinRpc, txidShown: string, confirmations: number): Promise<{ input: InclusionInput; last: number }> {
  const info = await txOf(bitcoin, txidShown);
  if (!info?.blockHash) throw new Error(`Transaction ${txidShown} is not in a block the node has`);
  const at = await inclusionOf(bitcoin, txidShown, info.blockHash);
  const headers: Hex[] = [hexOf(at.header)];
  for (let h = at.height + 1; h < at.height + confirmations; h++) {
    headers.push(`0x${await bitcoin.call<string>('getblockheader', [await bitcoin.call<string>('getblockhash', [h]), false])}`);
  }
  const tx = withoutWitnesses(hexToBytes(info.hex));
  return { input: { tx: hexOf(tx), index: at.index, siblings: at.proof.map(hexOf), height: at.height, headers }, last: at.height + confirmations - 1 };
}

/**
 * How an earlier match of the operator's ended, from the call that showed it to the portal: the
 * operator's failed claim on the deposit, or else a spend of the deposit. Each comes with the
 * deposit's transactions, as that call handed them in.
 */
async function earlierEnd(
  evm: Evm,
  bitcoin: BitcoinRpc,
  portal: Address,
  logs: Log[],
  deposit: Hex,
  operator: number,
): Promise<{ claimTxids: Hex[]; proofTxids: Hex[]; end: MatchEndInput; lasts: number[] }> {
  const abi = loadArtifact('ChallengePortal').abi;
  const callOf = async (hash: Hex): Promise<{ functionName: string; args: readonly unknown[] }> => {
    const tx = await evm.publicClient.getTransaction({ hash });
    if (tx.to?.toLowerCase() !== portal.toLowerCase()) throw new Error(`Transaction ${hash} did not call the portal itself`);
    return decodeFunctionData({ abi, data: tx.input }) as { functionName: string; args: readonly unknown[] };
  };
  const same = (a: unknown, b: Hex): boolean => (a as Hex).toLowerCase() === b.toLowerCase();
  const txidOf = (raw: Hex): string => toShown(doubleSha256(hexToBytes(raw.slice(2))));
  const failed = events(logs, 'ChallengePortal', 'ClaimFailed').find((e) => same(e.args.depositTxid, deposit) && Number(e.args.operator) === operator);
  if (failed) {
    const call = await callOf(failed.transactionHash);
    const [, , transactions, failure] = call.args as [Hex, bigint, { claimTxids: Hex[]; proofTxids: Hex[] }, { challenge: Hex; end: Hex }];
    const challenge = await inclusionWithBlocks(bitcoin, txidOf(failure.challenge), FAILURE_CONFIRMATIONS);
    const end = await inclusionWithBlocks(bitcoin, txidOf(failure.end), FAILURE_CONFIRMATIONS);
    return {
      claimTxids: [...transactions.claimTxids],
      proofTxids: [...transactions.proofTxids],
      end: { claimFailed: { challenge: challenge.input, end: end.input } },
      lasts: [challenge.last, end.last],
    };
  }
  const stolen = events(logs, 'ChallengePortal', 'DepositStolen').find((e) => same(e.args.depositTxid, deposit));
  if (stolen) {
    const call = await callOf(stolen.transactionHash);
    const [, transactions, spend] = call.args as [Hex, { claimTxids: Hex[]; proofTxids: Hex[] }, Hex];
    const spent = await inclusionWithBlocks(bitcoin, txidOf(spend), FAILURE_CONFIRMATIONS);
    return { claimTxids: [...transactions.claimTxids], proofTxids: [...transactions.proofTxids], end: { depositSpent: { spend: spent.input } }, lasts: [spent.last] };
  }
  throw new Error(`Nothing shown to the portal ends the match with deposit ${deposit}`);
}

// -------------------- The program --------------------

/** The program WITHDRAWAL_PROGRAM names. */
export function withdrawalProgram(spec = process.env.WITHDRAWAL_PROGRAM): CircuitProgram {
  return programFrom(spec, "Set WITHDRAWAL_PROGRAM to rust/circuit-check's `withdrawal` binary, or to \"wsl -e <its path in WSL>\"");
}

/**
 * A build of the program, as the repository holds it: the key that
 * contracts/script/config/program-pins.json pins for it, zero while none is pinned, and two settings its
 * sources build in (rust/circuit-check/withdrawal-check/src/settings.rs): the address of the key it takes
 * Ethereum's state roots from (STUB), and the deposit unit. The pin file keeps a fingerprint of those
 * sources beside the key, which is checked against the sources as they are, so they are the pinned
 * build's.
 */
export type ProgramBuild = { key: Hex; finalitySigner: Address; depositUnitSats: bigint };

/**
 * The program's two builds, by their names in the pin file, each with the attribute that marks its
 * deposit unit in the sources: `withdrawal` has the design's unit, and `withdrawalTestnet4` the testnet4
 * run's, under the sources' testnet4-run feature. A public testnet's judge takes the key of the build for
 * its deposit unit (`_pinProgram` in contracts/script/HelperConfigStage2.s.sol).
 */
const BUILD_ATTRIBUTES = {
  withdrawal: '#[cfg(not(feature = "testnet4-run"))]',
  withdrawalTestnet4: '#[cfg(feature = "testnet4-run")]',
} as const;
export type BuildName = keyof typeof BUILD_ATTRIBUTES;

/** The repository's own folder, which holds the pin file and the program's sources. */
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url));

/** The pin file's entry for the program named `name` there, read from the repository at `root`. Throws where it holds no key. */
function pinnedKey(name: string, root: string): Hex {
  const pins = JSON.parse(readFileSync(join(root, 'contracts/script/config/program-pins.json'), 'utf8')) as { programs?: Record<string, { key?: string }> };
  const key = pins.programs?.[name]?.key;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`contracts/script/config/program-pins.json names no key of the program ${name}`);
  return key as Hex;
}

/** The build of the program the pin file names `name` (`ProgramBuild`), read from the repository at `root`. Throws where a part of it is not there. */
export function programBuild(name: BuildName, root = REPOSITORY): ProgramBuild {
  const key = pinnedKey(name, root);
  const settings = readFileSync(join(root, 'rust/circuit-check/withdrawal-check/src/settings.rs'), 'utf8');
  // A setting is a constant. One that a feature decides is on the line after the attribute that names the feature.
  const builtIn = (constant: string, form: RegExp, attribute = ''): string => {
    const marked = attribute.replace(/[[\]()]/g, '\\$&') + (attribute ? '\\s*' : '');
    const value = new RegExp(`${marked}pub const ${constant}: [^=]+= ([^;]+);`).exec(settings)?.[1]?.trim() ?? '';
    const found = form.exec(value)?.[1];
    if (found === undefined) throw new Error(`The program's settings name no ${constant} of the build ${name}`);
    return found;
  };
  return {
    key,
    finalitySigner: getAddress(`0x${builtIn('FINALITY_SIGNER', /^hex!\("([0-9a-fA-F]{40})"\)$/)}`),
    depositUnitSats: BigInt(builtIn('DEPOSIT_UNIT', /^([0-9_]+)$/, BUILD_ATTRIBUTES[name]).replaceAll('_', '')),
  };
}

/** The program's build for a deployment whose deposit unit is `depositUnitSats`, or undefined where it has none. */
export function programBuildFor(depositUnitSats: bigint, root = REPOSITORY): ProgramBuild | undefined {
  return (Object.keys(BUILD_ATTRIBUTES) as BuildName[]).map((name) => programBuild(name, root)).find((build) => build.depositUnitSats === depositUnitSats);
}


/**
 * Why proofs of the reduced proof program would answer no challenged claim of a run, or undefined where
 * they would. `build` is the program's build for the deployment's deposit unit, undefined where it has
 * none. The reasons: no such build, or none pinned; the deployment's judge takes proofs of another
 * program (its claim key); the run vouches for Ethereum's state roots with another key than the build
 * takes them from; or the deployment's deposit unit is not the build's.
 */
export function buildRefusal(build: ProgramBuild | undefined, run: { claimKey: Hex; finality: Address; depositUnitSats: bigint }): string | undefined {
  if (!build) return `The reduced proof program has no build for a deposit unit of ${run.depositUnitSats} sats, the deployment's (rust/README.md, "Pinned program keys")`;
  if (BigInt(build.key) === 0n) return `No build of the reduced proof program for a deposit unit of ${build.depositUnitSats} sats is pinned in contracts/script/config/program-pins.json`;
  if (build.key.toLowerCase() !== run.claimKey.toLowerCase()) {
    return `The deployment's judge takes proofs of program ${run.claimKey}, and the build pinned for its deposit unit is ${build.key}: the deployment was made from other sources than these. Deploy again from these`;
  }
  if (build.finalitySigner.toLowerCase() !== run.finality.toLowerCase()) {
    return `The pinned build takes Ethereum's state roots from ${build.finalitySigner}, and the run vouches for them with ${run.finality}`;
  }
  if (build.depositUnitSats !== run.depositUnitSats) return `The pinned build is for a deposit unit of ${build.depositUnitSats} sats, and the deployment's is ${run.depositUnitSats}`;
  return undefined;
}

/** What the program gave: the circuit's ID, with the executor's steps, or the reason it refused the input. */
export type WithdrawalProgramResult = { id: Hex; steps?: number } | { refused: string };

/**
 * Runs the program on an input file, inside SP1's executor, or on the checks alone with `native`.
 * No proof is made either way.
 */
export function runWithdrawalProgram(program: CircuitProgram, inputFile: string, native = false): Promise<WithdrawalProgramResult> {
  const args = [...program.args, programPath(program, inputFile), ...(native ? ['--native'] : [])];
  return new Promise((resolve, reject) => {
    execFile(program.command, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const line = stdout.trim().split('\n').pop() ?? '';
      try {
        const out = JSON.parse(line) as { id?: string; steps?: number; refused?: string };
        if (out.refused !== undefined) return resolve({ refused: out.refused });
        if (!err && out.id !== undefined) return resolve({ id: `0x${out.id}`, ...(out.steps !== undefined ? { steps: out.steps } : {}) });
      } catch {
        // Not the program's answer: reported below.
      }
      reject(new Error(`The withdrawal program failed: ${err?.message ?? 'no answer'}\n${stderr.slice(-2000)}`));
    });
  });
}

/** Signs a state root in the place of Ethereum's finality (STUB), as `vouchForStateRoot` does with one key. */
export type Vouch = (chainId: bigint, blockNumber: bigint, stateRoot: Hex) => Promise<Hex>;

/**
 * An input no build takes, which tells whose word for a state root a build takes. The program checks
 * the finality key's signature before anything else, so a build that takes `vouch`'s key refuses the
 * input for what comes after it, a deployment no deployer can have, and any other build refuses the
 * signature.
 */
export async function finalityProbe(vouch: Vouch): Promise<WithdrawalProofInput> {
  const stateRoot = word(0n);
  // The key's word is given for a local chain's ID, so it vouches for nothing on a public one.
  return {
    chainId: ANVIL_CHAIN_ID,
    deployer: '0x0000000000000000000000000000000000000000',
    circuitCheckNonce: 0,
    finality: { blockNumber: 0, stateRoot, signature: await vouch(BigInt(ANVIL_CHAIN_ID), 0n, stateRoot) },
    accounts: [],
    withdrawal: 0,
    depositTx: '0x',
    batchFirst: 0,
    assignment: '0x',
    assignmentProof: [],
    payment: { tx: '0x', index: 0, siblings: [], height: 0, headers: [] },
    earlier: [],
  };
}

/** What to do about a program WITHDRAWAL_PROGRAM names that is of no use to a run. */
const OTHER_PROGRAM =
  "Run \"unset WITHDRAWAL_PROGRAM\", which leaves out the input's check in SP1's executor, or name rust/circuit-check's `withdrawal` built for the deployment's deposit unit: " +
  'with the testnet4-run feature for 200,000 sats, and without it for 5,000,000';

/** Why the program a run checks its input in is of no use to it, by what the program answered to `finalityProbe`, or undefined where it takes the run's finality key. */
export function programRefusal(answer: WithdrawalProgramResult): string | undefined {
  if (!('refused' in answer) || !/finality/.test(answer.refused)) return undefined;
  return `WITHDRAWAL_PROGRAM names a build of the reduced proof program that does not take this run's finality key. ${OTHER_PROGRAM}`;
}

/** The deposit unit the build of `program` holds, in satoshis, as its `--settings` prints it. Throws for a build that does not print it. */
export function programUnit(program: CircuitProgram): Promise<bigint> {
  return new Promise((resolve, reject) => {
    execFile(program.command, [...program.args, '--settings'], { maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      try {
        const out = JSON.parse(stdout.trim().split('\n').pop() ?? '') as { depositUnit?: number };
        if (!err && Number.isSafeInteger(out.depositUnit)) return resolve(BigInt(out.depositUnit!));
      } catch {
        // Not an answer: falls through to the failure.
      }
      reject(new Error(`The withdrawal program did not print its settings: ${err?.message ?? 'no answer'}\n${stderr.slice(-2000)}`));
    });
  });
}

/**
 * Why `program` is of no use to a run that checks its inputs in it, or undefined where it is: it takes
 * another key's word for a state root than `vouch` gives (`programRefusal`), or, where `depositUnitSats`
 * is given, it is built for another deposit unit than the deployment's, and would refuse every input the
 * run gathers. Makes no proof and does not start SP1's executor.
 */
export async function checkWithdrawalProgram(program: CircuitProgram, vouch: Vouch, depositUnitSats?: bigint): Promise<string | undefined> {
  const folder = mkdtempSync(join(tmpdir(), 'azad-finality-probe-'));
  try {
    const file = join(folder, 'input.json');
    writeFileSync(file, JSON.stringify(await finalityProbe(vouch)));
    const refused = programRefusal(await runWithdrawalProgram(program, file, true));
    if (refused !== undefined || depositUnitSats === undefined) return refused;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  let unit: bigint;
  try {
    unit = await programUnit(program);
  } catch (err) {
    return `WITHDRAWAL_PROGRAM names a build of the reduced proof program that does not tell its deposit unit, as one built from older sources does: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}. ${OTHER_PROGRAM}`;
  }
  if (unit === depositUnitSats) return undefined;
  return `WITHDRAWAL_PROGRAM names a build of the reduced proof program for a deposit unit of ${unit} sats, such as the build the run image sets, and the deployment's is ${depositUnitSats}. ${OTHER_PROGRAM}`;
}
