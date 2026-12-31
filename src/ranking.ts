// Independent check of a mined ranking and of the draw that picks a committee from credit
// (SPEC.md rule 8): recompute each from the raw claims, reveals and check-ins and compare with what
// the contract reports, trusting neither the signers nor the contract's own sorting.
import { fromRlp, type Hex } from 'viem';
import { bytesToHex } from './bytes.ts';
import { blockHeaderRlp } from './blockHeader.ts';
import { creditParts, drawSeed, picksOf } from './draw.ts';
import { isKeyOf } from './keyList.ts';
import { CLAIM_HASH_MASK, claimHashOf, puzzleHash, seedFor, targetFor } from './miner.ts';
import { entryArg, rankingOf, shiftsFor, whileKept, wordOf, type ClaimRecord, type RankedEntry, type SelectionClient } from './selection.ts';

export type VerifiedRanking = {
  epoch: bigint;
  /** The block whose hash the epoch's seed was made from. */
  seedBlock: bigint;
  /** The roots of the lists of signing keys of every place, best rank first (keyList.ts). */
  keyRoots: Hex[];
  /** The puzzle hashes of every place, best rank first, as recomputed from the reveals. */
  hashes: bigint[];
  /** The entries of every place, best rank first. */
  entries: RankedEntry[];
};

/**
 * Rebuilds an epoch's ranking from the log of its claims and of the reveals that entered it:
 * recomputes the seed from the hash of the seed block, recomputes every puzzle hash, checks it
 * against the target, checks that every reveal names a claim of its own made in an earlier block, and
 * puts the reveals through the contract's rule in the order of the log (`rankingOf`). Throws on any
 * difference from the contract's seed or from the words it keeps for the ranking, on a reveal the
 * contract's log cannot hold, or if the ranking can still change. The contract's storage for an epoch
 * goes to a later one, and from then on the log alone says what the ranking was: a committee drawn from
 * it is still checked against the key the contract aggregated for it (signedSet.ts).
 *
 * Every change to a ranking logs a reveal that entered it, so the reveals that entered the operator
 * list alone are not read: nothing of them bears on the ranking.
 */
export async function verifyRanking(client: SelectionClient, epoch: bigint): Promise<VerifiedRanking> {
  const mined = await client.minedEpoch(epoch);
  if (!mined?.finalized || !mined.seed) throw new Error(`Epoch ${epoch}'s ranking is not final yet`);
  const places = await client.rankedPlaces();
  const target = targetFor(mined.difficulty);
  const seed = await verifySeed(client, epoch, mined.seed, mined.seedBlock);

  // A hash claimed again has a number of its own, and a reveal names the one it comes under.
  const claims = new Map<bigint, ClaimRecord>();
  for (const c of await client.claims(epoch)) {
    if (claims.has(c.number)) throw new Error(`Claim number ${c.number} was given twice`);
    claims.set(c.number, c);
  }

  const reveals = await client.reveals(epoch);
  for (const r of reveals) {
    const hash = puzzleHash(seed, epoch, r.payout, r.nonce);
    if (hash !== BigInt(r.solutionHash)) throw new Error(`Reveal by ${r.miner} does not hash to what it claims`);
    // The contract keeps the low bits of a claim hash and compares those alone, while its log holds
    // the hash as it was posted. A reveal that enters the ranking always names a claim, and none has
    // number zero.
    const claim = claims.get(r.claimNumber);
    const own = BigInt(claimHashOf(epoch, r.nonce, r.payout, r.miner)) & CLAIM_HASH_MASK;
    if (!claim || (BigInt(claim.claimHash) & CLAIM_HASH_MASK) !== own) {
      throw new Error(`Reveal by ${r.miner} does not name a claim of its own in its epoch`);
    }
    if (claim.blockNumber >= r.blockNumber) throw new Error(`Reveal by ${r.miner} is not in a later block than its claim`);
    if (hash >= target) throw new Error(`Reveal by ${r.miner} is not below the target`);
  }

  // The shifts are the contract's own while it stores the epoch, and after that what the difficulties
  // its opening named give.
  const kept = await whileKept(() => Promise.all([client.epochInfo(epoch), client.target(epoch), client.words(epoch)]));
  if (kept && target !== kept[1]) throw new Error('Target does not match the difficulty');
  const shifts = kept ? kept[0] : shiftsFor(mined.difficulty, mined.operatorDifficulty);
  const expected = rankingOf(reveals, places, shifts);
  if (expected.length !== places) throw new Error(`Ranking has ${expected.length} of ${places} places filled`);

  if (kept) {
    const words = kept[2];
    if (words.length !== places) throw new Error('Contract ranking has the wrong number of places');
    for (const [i, word] of words.entries()) {
      if (wordOf(epoch, shifts, expected[i]!) !== word.toLowerCase()) throw new Error(`Contract ranking differs from the recomputed one at place ${i}`);
    }
  }
  return {
    epoch,
    seedBlock: mined.seedBlock,
    keyRoots: expected.map((entry) => entry.keyRoot),
    hashes: expected.map((entry) => BigInt(entry.solutionHash)),
    entries: expected.map(entryArg),
  };
}

/**
 * Checks that the seed is the one the hash of the seed block gives, and that the seed block
 * is the block the contract named it in: the block mining for the epoch opened in, or the
 * block of the last move. A seed block named in its own block has a hash nobody knew when it
 * was named, so nobody could mine ahead of it.
 */
async function verifySeed(client: SelectionClient, epoch: bigint, seedHex: string, seedBlock: bigint): Promise<Uint8Array> {
  const records = await client.seedBlockRecords(epoch);
  const last = records.at(-1);
  if (!last || last.seedBlock !== seedBlock) throw new Error(`Epoch ${epoch}'s seed block is not the one its log names`);
  if (records.some((r) => r.seedBlock !== r.namedInBlock)) {
    throw new Error(`A seed block of epoch ${epoch} was not the block it was named in`);
  }
  const seed = seedFor(await client.blockHash(seedBlock), epoch, client.selection);
  if (`0x${bytesToHex(seed)}` !== seedHex.toLowerCase()) {
    throw new Error(`Epoch ${epoch}'s seed is not the one the hash of block ${seedBlock} gives`);
  }
  return seed;
}

/** The position of the random value among a block header's fields. Matches BlockHeaderLib.RANDOM_FIELD. */
const RANDOM_FIELD = 13;

/** An epoch's committee places as the draw from credit gives them. */
export type VerifiedDraw = {
  epoch: bigint;
  /** The credits holding the places, best first, as DrawLib names them. */
  credits: bigint[];
  /** Their compressed signing keys for the epoch, in the same order, hex: the keys their check-ins showed. */
  keys: string[];
};

/** The compressed signing keys of an epoch's places, best first, recomputed from the chain: its draw's. */
export async function verifyPlaceKeys(client: SelectionClient, epoch: bigint): Promise<string[]> {
  return (await verifyDraw(client, epoch)).keys;
}

/**
 * Rebuilds an epoch's draw from the chain (SPEC.md section 8, settled): checks that its seed block
 * is the one the epoch before's opening named, the seed distance after that opening's block;
 * reads the seed block's header from the node, checks it against the block's hash, makes the seed
 * from its random value, and from the seed the credit each pick lands on; checks every check-in, that it
 * came from its credit's owner while the check-ins were open, for a credit that a pick landed on and
 * that was not cancelled, with the key of its list for this draw; takes out every pick whose credit the
 * epoch's opening cancelled; and gives the places to the first of the picks left, as many as the epoch
 * has. Two of them may show one key, which then signs for both places (rule 9). Every credit's ranking is
 * rebuilt with `verifyRanking`, and its list's root is taken from there. Throws on any difference from
 * the contract, for as long as it keeps the draw, or if the draw can still change.
 *
 * A draw with no seed block, or whose seed was never stored, has no places.
 */
export async function verifyDraw(client: SelectionClient, epoch: bigint): Promise<VerifiedDraw> {
  const mined = await client.minedEpoch(epoch);
  if (!mined?.finalized) throw new Error(`Epoch ${epoch}'s ranking is not final yet, so its draw may still change`);
  const reported = await client.keptCredits(epoch);
  const opened = await client.drawOpened(epoch);
  const seeded = await client.drawSeeded(epoch);
  if (!opened || !seeded) {
    if (reported && reported.length !== 0) throw new Error(`Epoch ${epoch}'s draw has no seed but holds places`);
    return { epoch, credits: [], keys: [] };
  }
  if (opened.seedBlock !== opened.namedInBlock + BigInt(await client.seedDistance())) {
    throw new Error(`Epoch ${epoch}'s seed block is not the seed distance after the block that named it`);
  }
  // The header must hash to the block's hash, which blockHeaderRlp checks, so its random value,
  // the field Ethereum names prevRandao, is the block's.
  const fields = fromRlp(await blockHeaderRlp(client.evm, opened.seedBlock), 'hex') as Hex[];
  const random = fields[RANDOM_FIELD];
  if (random?.length !== 66) throw new Error(`Block ${opened.seedBlock}'s header has no random value`);
  const seed = drawSeed(random, epoch, client.selection);
  if (seed !== seeded.seed) throw new Error(`Epoch ${epoch}'s seed is not the one block ${opened.seedBlock}'s random value gives`);

  const rules = await client.drawRules();
  const picked = picksOf(seed, epoch, rules);
  const seededAt = (await client.evm.publicClient.getBlock({ blockNumber: seeded.blockNumber })).timestamp;
  const closesAt = seededAt + (await client.checkInWindow());
  // The opening of `epoch`, which finalized its ranking, named the next draw's seed block in its own block.
  const opening = (await client.drawOpened(epoch + 1n))!.namedInBlock;
  if ((await client.evm.publicClient.getBlock({ blockNumber: opening })).timestamp < closesAt) {
    throw new Error(`Epoch ${epoch} opened while its draw could still be checked in for`);
  }
  const cancelledIn = new Map((await client.cancellations()).map((c) => [c.credit, c.blockNumber]));
  const rankings = new Map<bigint, VerifiedRanking>();
  const verified = async (from: bigint): Promise<VerifiedRanking> => {
    let known = rankings.get(from);
    if (!known) {
      known = await verifyRanking(client, from);
      rankings.set(from, known);
    }
    return known;
  };
  /** The key each pick in the draw was checked in for with, by the credit it counts at. */
  const shown = new Map<bigint, string>();
  for (const checkIn of await client.checkIns(epoch)) {
    const { credit } = checkIn;
    if (!picked.includes(credit)) throw new Error(`Credit ${credit} was checked in with in epoch ${epoch}'s draw, and no pick landed on it`);
    const { epoch: from, place } = creditParts(credit);
    const entry = (await verified(from)).entries[place];
    if (!entry || entry.miner.toLowerCase() !== checkIn.owner.toLowerCase()) {
      throw new Error(`An address that does not own credit ${credit} checked in with it`);
    }
    // An opening cancels a credit, for a fault. The last one before this draw's check-ins named the
    // draw's seed block.
    const cancelled = cancelledIn.get(credit);
    if (cancelled !== undefined && cancelled <= opened.namedInBlock) throw new Error(`Credit ${credit} was checked in with after it was cancelled`);
    if (shown.has(credit)) throw new Error(`Credit ${credit} was checked in with twice in epoch ${epoch}'s draw`);
    // A check-in the seed's own block holds came after the seed, since the contract refuses one before it.
    if (checkIn.blockNumber < seeded.blockNumber) throw new Error(`A check-in for epoch ${epoch} came before the draw's seed was stored`);
    const at = (await client.evm.publicClient.getBlock({ blockNumber: checkIn.blockNumber })).timestamp;
    if (at >= closesAt) throw new Error(`A check-in for epoch ${epoch} came after the check-ins had closed`);
    // The key shown is the one at the draw's place in the list the credit's reveal registered.
    if (!isKeyOf(entry, rules.creditWindow, Number(epoch - from - 1n), checkIn.shown)) {
      throw new Error(`The key credit ${credit} showed in epoch ${epoch}'s draw is not its list's`);
    }
    shown.set(credit, bytesToHex(checkIn.key));
  }
  // What is left was cancelled by the opening, for a fault handed over with it, or later, or never.
  const left = [...new Set(picked)].filter((credit) => shown.has(credit) && !((cancelledIn.get(credit) ?? opening + 1n) <= opening));
  const credits = left.slice(0, mined.seats + mined.standbys);
  if (reported && (credits.length !== reported.length || credits.some((credit, i) => credit !== reported[i]))) {
    throw new Error(`Epoch ${epoch}'s draw differs from the one its seed and check-ins give`);
  }
  return { epoch, credits, keys: credits.map((credit) => shown.get(credit)!) };
}
