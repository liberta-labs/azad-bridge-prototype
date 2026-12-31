// What a completed epoch signed for one deposit request: the request's transaction set and the
// committee's signature for each of its messages, rebuilt from public data and checked the way
// the depositor checks them (SPEC.md rule 8). The depositor, the operators and the stub
// verifier all start from here, and none of them takes the set from anyone else.
//
// A depositor rebuilds the committee's draw from the chain before it pays. Whoever watches a deposit
// that is already on Bitcoin reads the committee's keys from the check-ins instead, and relies on
// the key the contract stored for the committee, which the deposit's coins are locked to
// (`CommitteeSource`).
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { parseEventLogs, type Abi, type Address, type Hex } from 'viem';
import { proveRecord, readBatchBlob, recordLeaf, recordOf, SIGNATURE_SIZE, type SignedRecord } from './batchRecords.ts';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import { batchIdOf, ranksOf, type BatchedRequest, type CeremonyClient, type CompletedEpoch, type EpochRecord } from './ceremonyClient.ts';
import { txParamsOf } from './ceremonyParts.ts';
import { depositParams, type ChallengeSet } from './challengeSet.ts';
import { buildCommittee, type Committee } from './committee.ts';
import { signaturesFor, verifyOnchainRecord } from './depositor.ts';
import { loadArtifact, type Evm } from './evm.ts';
import { finalSignatureItem } from './hints.ts';
import { splitItems } from './merkle.ts';
import { verifyDraw } from './ranking.ts';
import { decodeRequest } from './requests.ts';
import type { SelectionClient } from './selection.ts';
import { readBatch, readStage2, stage2Request } from './stage2Chain.ts';
import type { DepositRequest, TransactionSet, TxSetParams } from './txset.ts';

export type SignedSet = {
  requestId: bigint;
  /** The epoch whose committee signed for the request. */
  epoch: bigint;
  /** The ranks of that committee. */
  committee: number[];
  /** The committee's x-only output key, which the contract checked the final signatures against. */
  outputKeyX: Hex;
  request: DepositRequest;
  params: TxSetParams;
  set: TransactionSet;
  /** The committee's signatures, one per message of the set, in its order. */
  signatures: Uint8Array[];
  /** The same signatures as the contracts take one to check, 128 bytes each: its message, r, s, and the y coordinate of R. */
  items: Uint8Array;
};

/** What a completed epoch signed for one request of a stage 2 transaction set (SPEC.md section 12). */
export type SignedStage2 = Omit<SignedSet, 'params' | 'set'> & {
  /** The request's operators, as positions in the transaction set's list, in the order of their tickets. */
  operators: number[];
  /** The committee that signed, as built from its members' keys: what the request's transactions are built over. */
  signingCommittee: Committee;
  /** What the deposit transaction pays besides its change: the deposit unit and a ticket for each of the request's operators. */
  params: Pick<TxSetParams, 'depositUnitSats' | 'ticketSats' | 'operatorScripts'>;
  set: ChallengeSet;
  /**
   * What the transaction set works the request's messages out from besides the request, as a
   * mint shows it (ChallengeSet.Context): the request's part of the batch's assignment, its
   * circuits' entries, and the products for its outputs' keys.
   */
  context: Uint8Array;
  /** The request's record, as the portal works it out (ChallengePortal.Record), with the signatures it names. */
  record: SignedRecord;
  /**
   * The record's proof under the root the epoch ended on, which a mint carries. Undefined when the root
   * does not hold it or the epoch ended with no root, and the deposit then mints only once the portal has
   * worked the record out itself (ChallengePortal.check); and once the portal has done so, or the deposit
   * has minted, when no proof is needed.
   */
  proof?: Hex[];
};

/** What the event log keeps of an epoch that completed. */
export type CompletedRecord = EpochRecord & { completed: CompletedEpoch };

/**
 * The record of the completed epoch whose batch holds request `id`, among those of `records` after
 * epoch `after`, or undefined while there is none. A failed epoch hands its batch on, so at most one
 * completes for a request.
 */
export function signingRecordOf(records: EpochRecord[], id: bigint, after = 0n): CompletedRecord | undefined {
  return records.find((r): r is CompletedRecord => r.epoch > after && r.completed !== undefined && holds(r, id));
}

/** The epoch of that record, among the epochs the ceremony's log shows, or undefined while there is none. */
export async function signingEpochOf(ceremony: CeremonyClient, id: bigint, after = 0n): Promise<bigint | undefined> {
  return signingRecordOf(await ceremony.epochRecords(), id, after)?.epoch;
}

/** Whether a batch holds request `id`. */
function holds(batch: Pick<EpochRecord, 'batchStart' | 'batchCount'>, id: bigint): boolean {
  return id >= BigInt(batch.batchStart) && id < BigInt(batch.batchStart + batch.batchCount);
}

/**
 * The completed epoch whose batch holds the request with queue ID `queueId`, among the epochs
 * after `after`, and the ID that batch gave it; undefined while there is none.
 */
export async function signingEpochOfQueued(
  ceremony: CeremonyClient,
  queueId: bigint,
  after = 0n,
): Promise<{ epoch: bigint; id: bigint } | undefined> {
  for (const record of await ceremony.epochRecords()) {
    const id = batchIdOf(record, queueId);
    if (record.epoch > after && record.completed && id !== undefined) return { epoch: record.epoch, id };
  }
  return undefined;
}

/**
 * Rebuilds the set epoch `epoch` signed for a queued request and checks it: the epoch's places, from
 * its ranking or its draw from credit, the committee's key, and the committee's final signature for
 * every message of the set. Throws on any mismatch.
 */
export async function readSignedSet(ceremony: CeremonyClient, network: BTC_NETWORK, queued: BatchedRequest, epoch: bigint): Promise<SignedSet> {
  const protocol = await ceremony.protocol();
  const params = txParamsOf(protocol, network);
  const request = decodeRequest(queued.data, queued.claim);
  const { ranks, memberKeys, outputKeyX } = await finalCommitteeOf(ceremony, queued.id, epoch);
  const { set, signatures, items } = verifyOnchainRecord(
    { requestId: queued.id, memberKeys, outputKey: outputKeyX.slice(2), finalItems: await ceremony.finalItems(epoch) },
    request,
    params,
  );
  return { requestId: queued.id, epoch, committee: ranks, outputKeyX, request, params, set, signatures, items };
}

/**
 * How a completed epoch's committee is read from the chain.
 *
 * `draw`: the epoch's draw, and every ranking behind it, are rebuilt from the chain and checked
 * (SPEC.md rule 8). A depositor reads it this way before it pays: it then knows that the key it pays
 * to is the key of the committee the rules gave the epoch.
 *
 * `check-ins`: each place's key is the one its check-in showed, and no draw or ranking is rebuilt.
 * The keys are right when they aggregate to the key the contract stored for the committee, which is
 * tested. This is for a deposit that is on Bitcoin already, whose coins are locked to that key
 * whatever a check of the draw says. One reveal the rebuilding cannot follow then keeps nobody from
 * a deposit it has to watch.
 */
export type CommitteeSource = 'draw' | 'check-ins';

/**
 * `readSignedSet` for a stage 2 transaction set. A request's messages there also depend on the
 * operators the opening drew for it and the circuits it handed them, which are read from the
 * transaction set's log and the circuit check's.
 *
 * The signatures are those the portal logged when the request's deposit was minted or checked, or else
 * those the epoch ended with: in its blob, which the chain's nodes keep for about 18 days, or in the
 * ceremony contract's log where that contract checked each one. Wherever they come from, every one is
 * checked here.
 *
 * The committee is read from the epoch's draw unless `options.committee` says otherwise
 * (`CommitteeSource`).
 */
export async function readSignedStage2(
  ceremony: CeremonyClient,
  network: BTC_NETWORK,
  queued: BatchedRequest,
  epoch: bigint,
  options: { committee?: CommitteeSource } = {},
): Promise<SignedStage2> {
  const request = decodeRequest(queued.data, queued.claim);
  const { record: epochRecord, completed, ranks, memberKeys, outputKeyX } = await finalCommitteeOf(ceremony, queued.id, epoch, options.committee);
  const committee = buildCommittee(memberKeys.map(hexToBytes));
  // This is all that vouches for keys read from the check-ins.
  if (bytesToHex(committee.outputKey) !== outputKeyX.slice(2)) throw new Error('The committee key on the contract is not the aggregate of the mined committee');
  const view = await readStage2(ceremony.evm, ceremony.transactions, network);
  // A batch is kept under its first request, which an epoch that fails hands on with the batch.
  const batch = await readBatch(ceremony.evm, view.addresses.challengeSet, BigInt(epochRecord.batchStart));
  const built = await stage2Request(ceremony.evm, view.addresses, view.roster, committee, request, queued.id, batch, view.params);
  const place = Number(queued.id) - epochRecord.batchStart;
  const logged = await loggedSignatures(ceremony, view.addresses.portal, queued.id);
  const onWord = BigInt(completed.root) !== 0n;
  const blob = onWord && !logged ? readBatchBlob(await ceremony.batchBlob(epoch), epochRecord.batchCount, built.set.messages.length) : undefined;
  const shown = logged ?? blob?.signatures[place];
  const all = shown ? finalItemsOf(built.set.messages, shown) : await ceremony.finalItems(epoch);
  const { signatures, items } = signaturesFor(built.set.messages, committee.outputKey, all);
  const operatorKeys = built.operatorKeys;
  const record = recordOf(request, built.set, built.operators, signatures);
  const proven = blob && proveRecord(record, place, blob, completed.root);
  return {
    requestId: queued.id,
    epoch,
    committee: ranks,
    outputKeyX,
    request,
    operators: built.operators,
    signingCommittee: committee,
    params: depositParams({ depositUnitSats: view.params.depositUnitSats, coinSats: view.params.coinSats, operatorKeys }),
    set: built.set,
    context: hexToBytes(built.context.slice(2)),
    record,
    ...(proven ? { proof: proven.proof } : {}),
    signatures,
    items,
  };
}

/** The r and s of each of a request's signatures, back to back, in the form the contracts check one. */
function finalItemsOf(messages: Uint8Array[], shown: Uint8Array): Uint8Array {
  const signatures = splitItems(shown, SIGNATURE_SIZE);
  if (signatures.length !== messages.length) throw new Error(`${signatures.length} signatures came for a request of ${messages.length} messages`);
  return concatBytes(
    ...messages.map((msg, i) => {
      try {
        return finalSignatureItem(msg, signatures[i]!);
      } catch {
        // Its r is the x coordinate of no curve point.
        throw new Error(`Pre-signed signature ${i} of the transaction set is invalid`);
      }
    }),
  );
}

/**
 * The signatures the portal logged for a request, r and s of each, back to back: at its mint, or when it
 * worked the deposit out. Undefined before either.
 */
async function loggedSignatures(ceremony: CeremonyClient, portal: Address, id: bigint): Promise<Uint8Array | undefined> {
  const logs = parseEventLogs({
    abi: loadArtifact('ChallengePortal').abi as Abi,
    logs: await ceremony.evm.logs(portal),
    eventName: ['DepositSigned', 'DepositChecked'],
  }) as unknown as { args: { id: bigint; signatures: Hex } }[];
  const log = logs.find((l) => l.args.id === id);
  return log && hexToBytes(log.args.signatures.slice(2));
}

/**
 * Epoch `epoch`, which must have completed with request `id` in its batch, and its final
 * committee: the ranks, their keys from the epoch's places checked against the chain, and the
 * key the contract checked the committee's signature against. The places are the epoch's draw, rebuilt
 * from its seed and its check-ins, where a credit cancelled before the epoch opened holds none. One
 * cancelled later still signs in this epoch. Everything comes from the event log, since a deposit is
 * served for far longer than the contracts keep an epoch.
 *
 * With `source` `check-ins` the keys are those the places' check-ins showed, and nothing of the draw is
 * checked. The caller must then test that they aggregate to the key returned, as `readSignedStage2`
 * does.
 */
async function finalCommitteeOf(
  ceremony: CeremonyClient,
  id: bigint,
  epoch: bigint,
  source: CommitteeSource = 'draw',
): Promise<{ record: EpochRecord; completed: CompletedEpoch; ranks: number[]; memberKeys: string[]; outputKeyX: Hex }> {
  const keysByRank = source === 'draw' ? (await verifyDraw(ceremony.selection, epoch)).keys : await checkedInKeys(ceremony.selection, epoch);
  const record = await ceremony.epochRecord(epoch);
  const completed = record?.completed;
  if (!record || !completed || !holds(record, id)) throw new Error(`Epoch ${epoch} did not complete with request ${id} in its batch`);
  const ranks = ranksOf(completed.members);
  for (const rank of ranks) {
    if (keysByRank[rank] === undefined) throw new Error(`Epoch ${epoch}'s committee names place ${rank}, which its draw does not have`);
  }
  return { record, completed, ranks, memberKeys: ranks.map((rank) => keysByRank[rank]!), outputKeyX: completed.outputKeyX };
}

/**
 * The compressed signing key of each place of an epoch's draw, best first, hex, as its check-in showed
 * it: the places are the contract's own, or once it has let go of the draw, those its log leaves.
 * Undefined for a place whose check-in the log does not show. Neither the draw nor a check-in is
 * checked here.
 */
async function checkedInKeys(selection: SelectionClient, epoch: bigint): Promise<(string | undefined)[]> {
  const credits = await selection.drawnCredits(epoch);
  const checkIns = await selection.checkIns(epoch);
  return credits.map((credit) => {
    const made = checkIns.find((checkIn) => checkIn.credit === credit);
    return made && bytesToHex(made.key);
  });
}

/**
 * What a mint of a request's deposit must carry for the portal to take it (ChallengePortal.mint): the
 * signed set whose record the mint names, and the record's proof.
 *
 * Once the portal has worked a request's deposit out (ChallengePortal.check), only the record it found
 * mints, and that record can name other signatures than the ones `signed` was read with: a message can
 * have a second valid signature of its committee, from a signing round its members did not finish
 * together, and anyone who holds it can have the portal check with it. So the portal's `checkedRecord`
 * is read first. Where it is `signed`'s own record, that one mints, and needs no proof. Where it is
 * another, the set is read again with `readAgain`, which then finds the signatures the portal logged
 * when it checked, and that set mints. Where the portal has checked nothing, `signed` mints on the
 * proof of its record under the root its epoch ended on.
 *
 * Undefined while the portal would take no record this client can give: nothing was checked and
 * `signed` has no proof, or what `readAgain` gives is still not the record the portal found.
 * @param portal The ChallengePortal the deposit mints at
 * @param readAgain Reads the request's signed set from the chain again (`readSignedStage2`)
 */
export async function recordToMint(
  evm: Evm,
  portal: Address,
  signed: SignedStage2,
  readAgain: () => Promise<SignedStage2>,
): Promise<{ signed: SignedStage2; proof: Hex[] } | undefined> {
  const checked = (await evm.publicClient.readContract({
    address: portal,
    abi: loadArtifact('ChallengePortal').abi,
    functionName: 'checkedRecord',
    args: [signed.requestId],
  })) as Hex;
  if (BigInt(checked) === 0n) return signed.proof && { signed, proof: signed.proof };
  const isChecked = (s: SignedStage2): boolean => `0x${bytesToHex(recordLeaf(s.record.id, s.record.record))}` === checked.toLowerCase();
  if (isChecked(signed)) return { signed, proof: [] };
  const again = await readAgain();
  return isChecked(again) ? { signed: again, proof: [] } : undefined;
}

/**
 * Adds to `known` every request a completed epoch has signed for, as a signed set keyed by
 * request ID. Sets already there are kept, so a client that asks every few seconds rebuilds
 * only the new ones. A set that fails its checks is left out and passed to `onInvalid`, and is
 * checked again next time.
 */
export async function addSignedSets(
  ceremony: CeremonyClient,
  network: BTC_NETWORK,
  known: Map<bigint, SignedSet>,
  onInvalid: (requestId: bigint, err: unknown) => void,
): Promise<void> {
  const queued = new Map((await ceremony.requests()).filter((r): r is BatchedRequest => r.id !== undefined).map((r) => [r.id, r]));
  if ([...queued.keys()].every((id) => known.has(id))) return;
  for (const { epoch, batchStart, batchCount, completed } of await ceremony.epochRecords()) {
    if (!completed) continue;
    for (let q = 0; q < batchCount; q++) {
      const request = queued.get(BigInt(batchStart + q));
      if (!request || known.has(request.id)) continue;
      try {
        known.set(request.id, await readSignedSet(ceremony, network, request, epoch));
      } catch (err) {
        onInvalid(request.id, err);
      }
    }
  }
}
