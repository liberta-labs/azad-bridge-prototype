// What every party to a ceremony works out the same way from public data: the committee
// and its key, the messages a batch signs, whether a posted nonce is valid, whether a miner signed
// the heartbeat, and what the contract needs to check one partial signature itself (SPEC.md sections
// 5.2 and 5.4).
//
// Nothing here holds a key. The clients call these with what they read from the chain. The
// one transaction sent from here registers a committee's connector key, which anyone may send.
import * as musig2 from '@scure/btc-signer/musig2.js';
import { schnorr } from '@noble/curves/secp256k1.js';
import type { BTC_NETWORK } from '@scure/btc-signer/utils.js';
import { compactSignatureToSignature, concatHex, parseSignature, recoverAddress, signatureToCompactSignature, type Address, type Hex } from 'viem';
import { blobOpening, type BlobProver } from './blobs.ts';
import { bytesToHex, concatBytes, hexToBytes } from './bytes.ts';
import type { HDAccount } from 'viem/accounts';
import {
  ranksOf,
  type BatchedRequest,
  type CeremonyClient,
  type CeremonyState,
  type NonceAccusation,
  type PartialAccusation,
  type Post,
  type Protocol,
  type QueuedRequest,
} from './ceremonyClient.ts';
import { buildCommittee, type Committee } from './committee.ts';
import { keyAggHints, NONCE_SIZE, PARTIAL_SIG_SIZE, sortedKeyOrder } from './hints.ts';
import { splitItems } from './merkle.ts';
import { keysUnder, sessionFor, type SigningKey } from './musigWork.ts';
import { decodeRequest, heartbeatMessage } from './requests.ts';
import { isSignedPost, type ChannelMessage } from './relay.ts';
import type { DrawnPlace } from './selection.ts';
import { buildTransactionSet, connectorOf, type TxSetParams } from './txset.ts';

export function txParamsOf(protocol: Protocol, network: BTC_NETWORK): TxSetParams {
  return {
    depositUnitSats: protocol.depositUnitSats,
    ticketSats: protocol.ticketSats,
    operatorScripts: protocol.operatorScripts,
    verifierKey: protocol.verifierKey,
    waitingBlocks: protocol.waitingBlocks,
    network,
  };
}

/**
 * What the transaction-set contract needs to learn a committee's connector key: the Taproot
 * tweak of the connector's internal key, times the generator.
 */
export function connectorHint(committeeKey: Uint8Array, params: Pick<TxSetParams, 'verifierKey' | 'waitingBlocks' | 'network'>): { x: bigint; y: bigint; connectorKey: Uint8Array } {
  const connector = connectorOf(committeeKey, params);
  const point = schnorr.Point.BASE.multiply(connector.tweak).toAffine();
  return { x: point.x, y: point.y, connectorKey: connector.outputKey };
}

/**
 * Shows the transaction-set contract a committee's connector key, unless it already holds it.
 * The contract needs it to work out a payout's or a cancel's message: when a partial signature
 * is accused, and when the portal checks a deposit before it mints.
 */
export async function ensureConnector(
  client: CeremonyClient,
  from: HDAccount,
  outputKeyX: Hex,
  params: Pick<TxSetParams, 'verifierKey' | 'waitingBlocks' | 'network'>,
): Promise<void> {
  if (BigInt(await client.connectorKey(outputKeyX)) !== 0n) return;
  const hint = connectorHint(hexToBytes(outputKeyX.slice(2)), params);
  await client.registerConnector(from, outputKeyX, hint.x, hint.y);
}

/** The relay topic an epoch's seats post their off-chain nonces under. */
export function offchainNonceTopic(protocol: Protocol, epoch: bigint): string {
  return `${protocol.chainId}/${protocol.ceremony.toLowerCase()}/epoch-${epoch}/nonces`;
}

/** The relay topic an epoch's seats post their off-chain partial signatures under. */
export function offchainPartialTopic(protocol: Protocol, epoch: bigint): string {
  return `${protocol.chainId}/${protocol.ceremony.toLowerCase()}/epoch-${epoch}/partials`;
}

/**
 * The relay topics a round's committee posts the nonces and the partial signatures of its word for the
 * batch under (batchRecords.ts). Round 0 is the off-chain attempt, whose word nonces come with the
 * batch's (`offchainNonceTopic`).
 */
export function wordNonceTopic(protocol: Protocol, epoch: bigint, round: number): string {
  return `${protocol.chainId}/${protocol.ceremony.toLowerCase()}/epoch-${epoch}/word/${round}/nonces`;
}

export function wordPartialTopic(protocol: Protocol, epoch: bigint, round: number): string {
  return `${protocol.chainId}/${protocol.ceremony.toLowerCase()}/epoch-${epoch}/word/${round}/partials`;
}

/** The relay topic the places of an epoch with no deposits post their miners' heartbeat signatures under. */
export function heartbeatTopic(protocol: Protocol, epoch: bigint): string {
  return `${protocol.chainId}/${protocol.ceremony.toLowerCase()}/epoch-${epoch}/heartbeat`;
}

/**
 * A miner's signature of an epoch's heartbeat with its Ethereum address, in EIP-2098's short form: 64
 * bytes, r and then s with the parity of R's y in its top bit. It signs the message itself, which is a
 * hash under a tag of its own, so the signature is good for no Ethereum transaction or message.
 */
export async function heartbeatSignature(account: HDAccount, message: Uint8Array): Promise<Uint8Array> {
  const { r, yParityAndS } = signatureToCompactSignature(parseSignature(await account.sign({ hash: `0x${bytesToHex(message)}` })));
  return hexToBytes(concatHex([r, yParityAndS]).slice(2));
}

/** Whether `signature` is `miner`'s of the heartbeat `message`, as the ceremony contract checks it. */
export async function isHeartbeatOf(miner: Address, message: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (signature.length !== 64) return false;
  try {
    const [r, yParityAndS] = [0, 32].map((at) => `0x${bytesToHex(signature.subarray(at, at + 32))}` as Hex);
    const found = await recoverAddress({ hash: `0x${bytesToHex(message)}`, signature: compactSignatureToSignature({ r: r!, yParityAndS: yParityAndS! }) });
    return found.toLowerCase() === miner.toLowerCase();
  } catch {
    // No address signed it.
    return false;
  }
}

/**
 * Each sender's first message under a topic that carries the sender's signature (`isSignedPost`). Every
 * reader takes the first, so the seats all work from the same nonces whatever a sender posts
 * afterwards. A message whose signature does not hold is passed over wherever it stands: only the
 * holder of the key in a name decides what is first under it.
 *
 * With `wanted`, a message of another topic, or under a name the caller does not read, is passed over
 * before its signature is checked. A relay can serve a place's post of another topic, such as its nonce
 * for another round's word, which the place's signature holds for all the same. And whoever reaches the
 * relay can post under names of its own making, as many as it likes, each with a signature that holds
 * and costs a reader a check.
 * @param wanted The topic the caller asked the relay for, and the names of the places it reads
 */
export function firstBySender(messages: ChannelMessage[], wanted?: { topic: string; senders: readonly string[] }): Map<string, Uint8Array> {
  const senders = new Set(wanted?.senders);
  const first = new Map<string, Uint8Array>();
  for (const message of messages) {
    if (wanted && (message.topic !== wanted.topic || !senders.has(message.sender))) continue;
    if (!first.has(message.sender) && isSignedPost(message)) first.set(message.sender, hexToBytes(message.payload));
  }
  return first;
}

/** A set of ranks of one epoch's draw, with the committee their keys make. */
export type RankedCommittee = {
  /** The ranks, best first. */
  ranks: number[];
  /** Each rank's signing key, in the same order. Two of them may be the same. */
  keys: Uint8Array[];
  committee: Committee;
  /** The rank behind each of `committee.members`, in their order. */
  memberRanks: number[];
};

/** The committee a bitmap of ranks names, from the places of the epoch's draw. */
export function committeeOf(places: DrawnPlace[], members: bigint): RankedCommittee {
  const ranks = ranksOf(members);
  const keys = ranks.map((rank) => {
    const place = places[rank];
    if (!place) throw new Error(`The draw has no rank ${rank}`);
    return place.key;
  });
  return { ranks, keys, committee: buildCommittee(keys), memberRanks: sortedKeyOrder(keys).map((i) => ranks[i]!) };
}

/**
 * The name a place posts under on the relay: its rank and its signing key. The key alone would not do,
 * since two places may hold one key.
 */
export function placeLabel(rank: number, key: Uint8Array): string {
  return `${rank.toString(16).padStart(4, '0')}${bytesToHex(key)}`;
}

/** What the contract needs to aggregate a committee's key: its ranks in sorted-key order, and the hints. */
export function keyDataOf(ranked: RankedCommittee): { sortedRanks: number[]; hints: bigint[] } {
  return { sortedRanks: ranked.memberRanks, hints: keyAggHints(ranked.committee.members).hints };
}

/**
 * The requests of an epoch's batch, in order, picked by their IDs. While the event log is
 * behind it holds fewer than the batch, so a caller compares its length with `batchCount`. A
 * request missing from the log never shifts a later one into its place.
 */
export function batchOf(state: CeremonyState, queued: QueuedRequest[]): BatchedRequest[] {
  const byId = new Map(queued.filter((request): request is BatchedRequest => request.id !== undefined).map((request) => [request.id, request]));
  const batch: BatchedRequest[] = [];
  const first = BigInt(state.batchStart);
  for (let id = first; id < first + BigInt(state.batchCount); id++) {
    const request = byId.get(id);
    if (!request) break;
    batch.push(request);
  }
  return batch;
}

/**
 * For each of `ranks`, the nonce post the contract holds as of block `block`, picked out of the event
 * log's `posts` by its blob's versioned hash: not a rank's latest post in the log, which is another one
 * while the log and the contract are read at different moments. Undefined while the log shows no post
 * with the hash the contract holds for one of the ranks, and the caller then waits for a later turn.
 *
 * Every hash is read at the one block, so they describe the contract at one moment, the same one the
 * caller read the ceremony's state at. The log needs no such care: whatever block it ends at, a post in
 * it with the hash the contract held at `block` is the post the contract held then, and a blob is
 * checked against its hash when it is read. Without a block the contract is read at the node's latest.
 * Throws what the reads throw, as when the node that answers does not know the block yet.
 */
export async function heldNoncePosts<P extends Pick<Post, 'rank' | 'blobHash'>>(
  ceremony: Pick<CeremonyClient, 'nonceBlob'>,
  epoch: bigint,
  posts: readonly P[],
  ranks: readonly number[],
  block?: bigint,
): Promise<Map<number, P> | undefined> {
  const held = await Promise.all(ranks.map((rank) => ceremony.nonceBlob(epoch, rank, block)));
  const byRank = new Map<number, P>();
  for (const [i, rank] of ranks.entries()) {
    const hash = held[i]!.toLowerCase();
    const post = posts.find((each) => each.rank === rank && each.blobHash.toLowerCase() === hash);
    if (!post) return undefined;
    byRank.set(rank, post);
  }
  return byRank;
}

/**
 * The ranks an epoch's first nonce phase asks for nonces, best first, worked out while its off-chain
 * attempt still runs: the first `asked` of its `places` ranks that were not called before. An opening
 * counts a place that may not sign as called, and nothing else is called before the first nonce phase,
 * so `state` may be any read of the epoch's off-chain attempt. Matches what Ceremony._stepOnce asks
 * where the off-chain attempt ends, with the contract's SEATS + STANDBYS for `places` and its
 * SEATS + READY_POOL for `asked`.
 */
export function firstNonceRanks(state: Pick<CeremonyState, 'called'>, places: number, asked: number): number[] {
  const ranks: number[] = [];
  for (let rank = 0; rank < places && ranks.length < asked; rank++) {
    if (((state.called >> BigInt(rank)) & 1n) === 0n) ranks.push(rank);
  }
  return ranks;
}

/** The messages a committee signs for an epoch's batch, or the heartbeat when the batch is empty. */
export function messagesOf(
  protocol: Protocol,
  network: BTC_NETWORK,
  epoch: bigint,
  batch: BatchedRequest[],
  committee: Committee,
): Uint8Array[] {
  if (batch.length === 0) return [heartbeatMessage(protocol.chainId, protocol.ceremony, epoch)];
  const params = txParamsOf(protocol, network);
  return batch.flatMap((r) => buildTransactionSet(committee, decodeRequest(r.data, r.claim), r.id, params).messages);
}

/** Whether 66 bytes are two valid curve points, as the MuSig2 library judges it. */
export function isValidNonce(nonce: Uint8Array): boolean {
  try {
    musig2.nonceAggregate([nonce]);
    return true;
  } catch {
    return false;
  }
}

/** One signer's post cut into its items, one per message. */
export function itemsOf(post: Uint8Array, itemSize: number, count: number): Uint8Array[] {
  if (post.length !== itemSize * count) throw new Error(`A post for ${count} message(s) must be ${itemSize * count} bytes`);
  return splitItems(post, itemSize);
}

/**
 * For each message, every member's nonce in the order of `committee.members`, and the
 * aggregate nonce, which is undefined when a member's nonce for that message is not valid:
 * nobody can sign such a message.
 */
export function noncesByMessage(
  ranked: RankedCommittee,
  noncePosts: Map<number, Uint8Array>,
  count: number,
): { publicNonces: Uint8Array[][]; aggNonces: (Uint8Array | undefined)[] } {
  const publicNonces = Array.from({ length: count }, (_, j) =>
    ranked.memberRanks.map((rank) => {
      const post = noncePosts.get(rank);
      if (!post) throw new Error('A committee member has no nonce post');
      return post.subarray(j * NONCE_SIZE, (j + 1) * NONCE_SIZE);
    }),
  );
  const aggNonces = publicNonces.map((list) => (list.every(isValidNonce) ? musig2.nonceAggregate(list) : undefined));
  return { publicNonces, aggNonces };
}

/**
 * Whether the partial signature of the member at `memberIndex` of `committee.members` for one message
 * passes the BIP-327 check, as a signature under the key of the committee that `under` names. One made
 * under the committee's other key fails.
 */
export function isValidPartial(
  committee: Committee,
  under: SigningKey,
  msg: Uint8Array,
  aggNonce: Uint8Array,
  publicNonces: Uint8Array[],
  memberIndex: number,
  partial: Uint8Array,
): boolean {
  try {
    return sessionFor(keysUnder(committee, under), aggNonce, msg).partialSigVerify(partial, publicNonces, memberIndex);
  } catch {
    return false;
  }
}

/** Gathers what the contract needs to check the nonce `rank` posted for message `index` itself. */
export function nonceAccusation(rank: number, index: number, post: Pick<Post, 'data' | 'blob'>, prover: BlobProver): NonceAccusation {
  const at = index * NONCE_SIZE;
  return { rank, index, nonce: post.data.slice(at, at + NONCE_SIZE), opening: blobOpening(prover, post.blob, at, NONCE_SIZE) };
}

/**
 * Gathers what the contract needs to check one partial signature itself.
 * @param noncePosts Each committee member's nonce post, by rank
 * @param partialPost The accused member's post of the round
 */
export function partialAccusation(
  state: CeremonyState,
  committeeRanks: number[],
  noncePosts: Map<number, Pick<Post, 'data' | 'blob'>>,
  rank: number,
  index: number,
  partialPost: Pick<Post, 'data' | 'blob'>,
  queued: QueuedRequest[],
  signaturesPerRequest: number,
  prover: BlobProver,
): PartialAccusation {
  const nonces = committeeRanks.map((r) => nonceAccusation(r, index, noncePosts.get(r)!, prover));
  const at = index * PARTIAL_SIG_SIZE;
  const accusation: PartialAccusation = {
    rank,
    index,
    s: partialPost.data.slice(at, at + PARTIAL_SIG_SIZE),
    signatureOpening: blobOpening(prover, partialPost.blob, at, PARTIAL_SIG_SIZE),
    nonces: concatBytes(...nonces.map((n) => n.nonce)),
    nonceOpenings: nonces.map((n) => n.opening),
    depositor: '0x0000000000000000000000000000000000000000',
    claim: `0x${'00'.repeat(32)}` as Hex,
    request: new Uint8Array(0),
  };
  if (state.batchCount !== 0) {
    const request = queued.find((r) => r.id === BigInt(state.batchStart + Math.floor(index / signaturesPerRequest)));
    if (!request) throw new Error('The accused message belongs to a request that is not in the queue');
    accusation.depositor = request.depositor;
    accusation.claim = request.claim;
    accusation.request = request.data;
  }
  return accusation;
}
