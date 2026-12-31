// The second check of an epoch that ended on its committee's word (SPEC.md section 8, settled). The
// contracts took the committee's one signature for the batch's records and checked nothing under it, so
// for a while after the epoch none of its deposits mints (ChallengePortal.CHECK_WINDOW), and anyone who
// finds one wrong can stop it:
// - where the committee's signatures hold but the record is not theirs, the portal works the deposit
//   out in full, and only what it finds can mint then (`check`);
// - where a signature in the epoch's blob does not hold, showing it to the portal refuses the request
//   for good (`refuse`).
//
// Everything here is worked out from public data: the batch's requests and their transactions, the
// committee's key, and the blob.
import { schnorr } from '@noble/curves/secp256k1.js';
import type { Hex } from 'viem';
import type { HDAccount } from 'viem/accounts';
import { readBatchBlob, recordLeaf, rootOfLeaves, SIGNATURE_SIZE } from './batchRecords.ts';
import type { BatchSource } from './batchSource.ts';
import { blobOpening, type BlobProver } from './blobs.ts';
import { bytesToHex, concatBytes, equalBytes, hexToBytes } from './bytes.ts';
import { Status, type CeremonyClient, type CeremonyState, type SignedBatch } from './ceremonyClient.ts';
import { committeeOf } from './ceremonyParts.ts';
import type { Committee } from './committee.ts';
import { finalSignatureItem } from './hints.ts';
import { splitItems } from './merkle.ts';
import type { PortalClient, SignedRequest } from './portalClient.ts';

/** One request of a batch that its committee gave a false word for, and what the portal takes to stop it. */
export type Wrong = {
  /** The request with the committee's signatures, or with none where one of them does not hold. */
  request: SignedRequest;
  /** What the request's messages follow from besides the request (ChallengeSet.Context). */
  context: Uint8Array;
  /** The first of its signatures in the blob that does not hold, and where the blob's data has it. */
  bad?: { index: number; at: number; signature: Uint8Array };
};

/**
 * Every request of epoch `epoch`'s batch whose record under the root is not the one its transactions
 * and signatures make, or cannot be shown to be. Empty for an epoch whose word was true.
 * @param blob The blob the committee gave its word for
 */
export async function wrongRecords(
  batches: BatchSource,
  epoch: bigint,
  state: CeremonyState,
  committee: Committee,
  signed: SignedBatch,
  blob: Uint8Array,
): Promise<Wrong[]> {
  const { signaturesPerRequest } = await batches.ceremony.protocol();
  const shown = readBatchBlob(blob, signed.count, signaturesPerRequest);
  // With other leaves in the blob than the root's, nobody can tell which records the root holds.
  const leavesHold = `0x${bytesToHex(rootOfLeaves(shown.leaves))}` === signed.root.toLowerCase();
  const requests = await batches.requests(epoch, state, committee);
  const signatures = shown.signatures.map((all) => splitItems(all, SIGNATURE_SIZE));
  const records = await batches.records(epoch, state, committee, signatures.flat());
  return requests.flatMap((r, i): Wrong[] => {
    const request = { id: r.queued.id, epoch, depositor: r.queued.depositor, claim: r.queued.claim, data: r.queued.data };
    const context = hexToBytes(r.context.slice(2));
    const index = r.set.messages.findIndex((msg, j) => !holds(signatures[i]![j]!, msg, committee.outputKey));
    if (index >= 0) {
      const at = (i * signaturesPerRequest + index) * SIGNATURE_SIZE;
      return [{ request: { ...request, signatures: new Uint8Array(0) }, context, bad: { index, at, signature: signatures[i]![index]! } }];
    }
    if (leavesHold && equalBytes(shown.leaves[i]!, recordLeaf(records[i]!.id, records[i]!.record))) return [];
    return [{ request: { ...request, signatures: concatBytes(...r.set.messages.map((msg, j) => finalSignatureItem(msg, signatures[i]![j]!))) }, context }];
  });
}

/** Whether a signature holds, as BIP-340 checks it. Bytes that are no signature do not. */
function holds(signature: Uint8Array, message: Uint8Array, outputKey: Uint8Array): boolean {
  try {
    return schnorr.verify(signature, message, outputKey);
  } catch {
    return false;
  }
}

/**
 * The records of a completed epoch that are wrong, and the blob that shows its signatures. Undefined for
 * an epoch that did not end on its committee's word for a batch.
 */
export async function checkEpoch(ceremony: CeremonyClient, batches: BatchSource, epoch: bigint): Promise<{ wrong: Wrong[]; blob: Uint8Array } | undefined> {
  const state = await ceremony.stateOf(epoch);
  if (state.status !== Status.Complete || state.batchCount === 0) return undefined;
  const signed = await ceremony.signedBatch(epoch);
  if (BigInt(signed.root) === 0n) return undefined;
  const { committee } = committeeOf(await ceremony.signersOf(epoch), state.members);
  if (`0x${bytesToHex(committee.outputKey)}` !== signed.outputKeyX.toLowerCase()) throw new Error(`Epoch ${epoch}'s places do not make the key its batch was signed with`);
  const blob = await ceremony.batchBlob(epoch);
  return { wrong: await wrongRecords(batches, epoch, state, committee, signed, blob), blob };
}

/** Stops a wrong deposit at the portal: has it worked out again there, or shows its signature that does not hold. */
export function stopWrong(portal: PortalClient, from: HDAccount, { request, context, bad }: Wrong, blob: Uint8Array, prover: BlobProver): Promise<Hex> {
  if (!bad) return portal.check(from, request, context);
  return portal.refuse(from, request, context, bad.index, bad.signature, blobOpening(prover, blob, bad.at, SIGNATURE_SIZE));
}
