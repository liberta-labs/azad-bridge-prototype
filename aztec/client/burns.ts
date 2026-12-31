// A burn's secret, message, public log and record, for zBTC's client and its tests.
//
// zBTC's burn sends the gate a message whose content is a hash of what the burn names, and posts the same
// values in the clear, in a log on Aztec under one fixed tag (`BURN_LOG_TAG` and `burn_log` in zBTC's
// `messages.nr`). The log is how anyone finds a burn and brings it to the gate without hearing from the
// burner. A log is taken only if its transaction sent the message its values make, so nothing but a real
// burn is ever brought.
//
// The burn also sends the burner an encrypted record (zBTC's `BurnRecord`). The burner's wallet makes each
// burn's secret from its seed and a random number, and the record keeps that number, so a wallet restored
// from the seed finds its burns and makes their secrets again. The record holds no secret: a viewing key
// reads it, and the secret alone cancels the withdrawal and claims its refunds.

import { createHash } from 'node:crypto';
import type { AztecAddress, EthAddress } from '@aztec-labs/aztec.js/addresses';
import { computeSecretHash } from '@aztec-labs/aztec.js/crypto';
import { Fr } from '@aztec-labs/aztec.js/fields';
import type { AztecNode } from '@aztec-labs/aztec.js/node';
import { TxHash } from '@aztec-labs/aztec.js/tx';
import { poseidon2Hash } from '@aztec-labs/foundation/crypto/poseidon';
import {
  type ContractArtifact,
  type EventMetadataDefinition,
  EventSelector,
  decodeFunctionSignature,
} from '@aztec-labs/stdlib/abi';
import { computeL2ToL1MessageHash } from '@aztec-labs/stdlib/hash';
import { SiloedTag, Tag, queryAllPrivateLogsByTags } from '@aztec-labs/stdlib/logs';

type Hex = `0x${string}`;

/** What a burn names: the Bitcoin output script to pay, the operator's fee in satoshis, and the two hashes of the burner's secret. */
export type BurnValues = { script: Hex; fee: bigint; refundHash: Hex; secretHash: Hex };

/** The longest standard output script. A burn's message and its log carry the script padded with zeros to this length. */
const MAX_SCRIPT_LEN = 34;

/** zBTC's `BURN_LOG_TAG`: the bytes "azad-btc/zbtc/burn" read as one number. */
export const BURN_LOG_TAG = new Fr(BigInt(`0x${Buffer.from('azad-btc/zbtc/burn').toString('hex')}`));

/** How many fields a burn's log holds after its tag. */
export const BURN_LOG_LEN = 7;

/** The separator of a burn's cancel key, as zBTC's `CANCEL_KEY_SEPARATOR` has it: "azad-btc/zbtc/cancel" read as one number. */
const CANCEL_KEY_SEPARATOR = new Fr(BigInt(`0x${Buffer.from('azad-btc/zbtc/cancel').toString('hex')}`));

/** A burn's secret and what zBTC's burn makes of it (SPEC.md section 8, settled). */
export type BurnSecret = { secret: Fr; nonce: Fr; cancelKey: Hex; refundHash: Hex; secretHash: Hex };

/**
 * The secret a wallet with seed `seed` uses for the burn it numbers `nonce`: SHA-256 of a label, the nonce
 * and the seed, cut to a field. The seed alone makes every burn's secret again, given the nonces that
 * the burns' records keep.
 */
export function burnSecretFrom(seed: string, nonce: Fr): Fr {
  const digest = createHash('sha256').update(`azad-btc/zbtc-client/burn-secret/${nonce.toString()}/`).update(seed).digest();
  return Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), digest.subarray(0, 31)]));
}

/**
 * The burn secret for `nonce`, with what zBTC's burn makes of it: the cancel key, Poseidon2 of the
 * separator and the secret, as zBTC's `cancel_key` hashes them; the refund hash, SHA-256 of the cancel
 * key's 32 bytes; and Aztec's hash of the secret.
 */
export async function burnSecret(seed: string, nonce: Fr): Promise<BurnSecret> {
  const secret = burnSecretFrom(seed, nonce);
  const cancelKey = await poseidon2Hash([CANCEL_KEY_SEPARATOR, secret]);
  return {
    secret,
    nonce,
    cancelKey: cancelKey.toString() as Hex,
    refundHash: `0x${createHash('sha256').update(cancelKey.toBuffer()).digest('hex')}`,
    secretHash: (await computeSecretHash(secret)).toString() as Hex,
  };
}

/** A burn message's content, from the same bytes as `ZbtcMessagesLib.burnContent` and zBTC's `burn_content`. */
export function burnContent(script: Hex, fee: bigint, refundHash: Hex, secretHash: Hex): Fr {
  const raw = Buffer.from(script.slice(2), 'hex');
  const feeBytes = Buffer.alloc(8);
  feeBytes.writeBigUInt64BE(fee);
  const padded = Buffer.alloc(MAX_SCRIPT_LEN);
  raw.copy(padded);
  const bytes = Buffer.concat([
    Buffer.from('azad-btc/zbtc/burn'),
    feeBytes,
    Buffer.from([raw.length]),
    padded,
    Buffer.from(refundHash.slice(2), 'hex'),
    Buffer.from(secretHash.slice(2), 'hex'),
  ]);
  const hash = createHash('sha256').update(bytes).digest();
  return Fr.fromBuffer(Buffer.concat([Buffer.alloc(1), hash.subarray(0, 31)]));
}

/** Where burn messages go: zBTC, the gate on L1 that takes them, L1's chain and the rollup version zBTC is on. */
export type BurnTarget = { zbtc: AztecAddress; recipient: EthAddress; rollupVersion: bigint; chainId: number };

/** The leaf a burn's message makes in Aztec's tree of messages to L1, which a transaction's effects list. */
export async function burnMessageLeaf(target: BurnTarget, v: BurnValues): Promise<Fr> {
  return await computeL2ToL1MessageHash({
    l2Sender: target.zbtc,
    l1Recipient: target.recipient,
    content: burnContent(v.script, v.fee, v.refundHash, v.secretHash),
    rollupVersion: new Fr(target.rollupVersion),
    chainId: new Fr(BigInt(target.chainId)),
  });
}

/** Where a message sits in Aztec's outbox, in the shape of `AztecMessages.OutboxProof`, every number as a decimal string. */
export type OutboxProofJson = { epoch: string; numCheckpointsInEpoch: string; leafIndex: string; path: string[] };

/**
 * Where the message of the burn made in transaction `txHash` sits in Aztec's outbox, or undefined until
 * the burn's epoch is proven on L1. The outbox keeps every epoch's roots for good, so the proof, once
 * found, brings or cancels the burn at any time after, with no Aztec node.
 */
export async function outboxProofOf(
  node: Pick<AztecNode, 'getL2ToL1MembershipWitness'>,
  target: BurnTarget,
  txHash: string,
  v: BurnValues,
): Promise<OutboxProofJson | undefined> {
  const witness = await node.getL2ToL1MembershipWitness(TxHash.fromString(txHash), await burnMessageLeaf(target, v));
  if (!witness) return undefined;
  return {
    epoch: String(witness.epochNumber),
    numCheckpointsInEpoch: String(witness.numCheckpointsInEpoch),
    leafIndex: String(witness.leafIndex),
    path: witness.siblingPath.toFields().map((f: Fr) => f.toString()),
  };
}

const numberOf = (bytes: Buffer): Fr => new Fr(bytes.length === 0 ? 0n : BigInt(`0x${bytes.toString('hex')}`));

const bytesOf = (value: bigint, length: number): Buffer => Buffer.from(value.toString(16).padStart(length * 2, '0'), 'hex');

/** A burn log's fields after its tag, as zBTC's `burn_log` makes them. */
export function burnLogFields(v: BurnValues): Fr[] {
  const raw = Buffer.from(v.script.slice(2), 'hex');
  const script = Buffer.alloc(MAX_SCRIPT_LEN);
  raw.copy(script);
  const refund = Buffer.from(v.refundHash.slice(2), 'hex');
  return [
    new Fr(v.fee),
    new Fr(raw.length),
    numberOf(script.subarray(0, 17)),
    numberOf(script.subarray(17)),
    numberOf(refund.subarray(0, 16)),
    numberOf(refund.subarray(16)),
    Fr.fromString(v.secretHash),
  ];
}

/**
 * The values a burn log's fields after its tag show, or undefined for fields no burn could have posted:
 * the wrong count, a number too wide for its place, a script longer than any standard one, or a script
 * whose padding is not zero.
 */
export function decodeBurnLog(fields: Fr[]): BurnValues | undefined {
  if (fields.length !== BURN_LOG_LEN) return undefined;
  const [fee, length, scriptHigh, scriptLow, refundHigh, refundLow, secretHash] = fields.map((f) => f.toBigInt()) as [
    bigint, bigint, bigint, bigint, bigint, bigint, bigint,
  ];
  const script = scriptFromHalves(length, scriptHigh, scriptLow);
  if (!script || fee >= 1n << 64n || refundHigh >= 1n << 128n || refundLow >= 1n << 128n) return undefined;
  return {
    script,
    fee,
    refundHash: `0x${bytesOf(refundHigh, 16).toString('hex')}${bytesOf(refundLow, 16).toString('hex')}`,
    secretHash: new Fr(secretHash).toString() as Hex,
  };
}

/**
 * The script a length and two 17-byte halves give, as zBTC's `script_halves` splits it, or undefined if
 * they could not come from one: a length past any standard script's, a half too wide, or padding that is
 * not zero.
 */
function scriptFromHalves(length: bigint, high: bigint, low: bigint): Hex | undefined {
  if (length > BigInt(MAX_SCRIPT_LEN) || high >= 1n << 136n || low >= 1n << 136n) return undefined;
  const script = Buffer.concat([bytesOf(high, 17), bytesOf(low, 17)]);
  if (script.subarray(Number(length)).some((b) => b !== 0)) return undefined;
  return `0x${script.subarray(0, Number(length)).toString('hex')}`;
}

/** The tag every burn's log appears under on chain: `BURN_LOG_TAG` with zBTC's address mixed in, as Aztec does to every private log. */
export async function burnLogTag(zbtc: AztecAddress): Promise<SiloedTag> {
  return await SiloedTag.computeFromTagAndApp(new Tag(BURN_LOG_TAG), zbtc);
}

/** A burn found from its log: what it names, and the transaction and block that made it. */
export type FoundBurn = BurnValues & { txHash: string; blockNumber: number };

/**
 * The burns zBTC's logs show from block `fromBlock` on, oldest first. A log counts only if its transaction
 * sent the message its values make, which also proves that zBTC's burn posted it: only zBTC can send a
 * message from zBTC's address, and it sends one only when it burns. Anything else under the tag is
 * counted in `unmatched` and left out.
 */
export async function findBurns(
  node: Pick<AztecNode, 'getPrivateLogsByTags' | 'getTxReceipt'>,
  target: BurnTarget,
  fromBlock?: number,
): Promise<{ burns: FoundBurn[]; unmatched: number }> {
  const tag = await burnLogTag(target.zbtc);
  const query = { tags: [tag], ...(fromBlock === undefined ? {} : { fromBlock: fromBlock as never }) };
  const [logs = []] = await queryAllPrivateLogsByTags(node, query);
  const messagesOf = new Map<string, Fr[]>();
  const burns: FoundBurn[] = [];
  let unmatched = 0;
  for (const log of logs) {
    const values = decodeBurnLog(log.logData.slice(1));
    if (values) {
      const txHash = log.txHash.toString();
      let messages = messagesOf.get(txHash);
      if (!messages) {
        const receipt = await node.getTxReceipt(log.txHash, { includeTxEffect: true });
        messages = receipt.txEffect?.l2ToL1Msgs ?? [];
        messagesOf.set(txHash, messages);
      }
      const leaf = await burnMessageLeaf(target, values);
      if (messages.some((m) => m.equals(leaf))) {
        burns.push({ ...values, txHash, blockNumber: Number(log.blockNumber) });
        continue;
      }
    }
    unmatched++;
  }
  return { burns, unmatched };
}

/** zBTC's `BurnRecord` as a wallet decodes it, every field a number. */
export type BurnRecord = {
  secret_nonce: bigint;
  secret_hash: bigint;
  fee: bigint;
  script_len: bigint;
  script_high: bigint;
  script_low: bigint;
};

/** What a wallet needs to decode zBTC's `BurnRecord` events, worked out from zBTC's artifact the way Aztec's generated contract classes do. */
export async function burnRecordMetadata(artifact: ContractArtifact): Promise<EventMetadataDefinition> {
  const abiType = artifact.outputs.structs.events?.find((e) => e.kind === 'struct' && e.path.split('::').at(-1) === 'BurnRecord');
  if (!abiType || abiType.kind !== 'struct') throw new Error("zBTC's artifact has no BurnRecord event");
  return {
    abiType,
    eventSelector: await EventSelector.fromSignature(decodeFunctionSignature('BurnRecord', abiType.fields as never)),
    fieldNames: abiType.fields.map((f) => f.name),
  };
}

/**
 * The burn a record describes, with its secret made again from `seed`, or undefined when the seed's
 * secret does not match the record's hash of it, as for a record of a wallet with another seed, or when
 * no burn could have sent the record's script.
 */
export async function burnFromRecord(record: BurnRecord, seed: string): Promise<(BurnValues & BurnSecret) | undefined> {
  const script = scriptFromHalves(BigInt(record.script_len), BigInt(record.script_high), BigInt(record.script_low));
  if (!script) return undefined;
  const made = await burnSecret(seed, new Fr(BigInt(record.secret_nonce)));
  if (made.secretHash !== new Fr(BigInt(record.secret_hash)).toString()) return undefined;
  return { ...made, script, fee: BigInt(record.fee) };
}
