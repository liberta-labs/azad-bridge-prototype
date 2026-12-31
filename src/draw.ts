// The draw of an epoch's committee from credit (SPEC.md section 8, settled), worked out off the
// chain the way DrawLib.sol works it out on it: a draw's seed, made from the random value of its
// seed block, and the credit each of its picks lands on. The first picks checked in for take the
// places, in the order of the picks.
//
// A credit is named by one number: the epoch whose finalized ranking, or operator list, earned
// it in the high bits, and its place there in the low 16.
import { encodeAbiParameters, keccak256, toBytes, type Address, type Hex } from 'viem';

/** How many low bits of a credit's number hold its place. Matches DrawLib.PLACE_BITS. */
export const PLACE_BITS = 16n;

/** Keeps a draw's seed apart from the mining puzzle's. Matches DrawLib.SEED_TAG. */
const SEED_TAG = keccak256(toBytes('azad-btc/draw'));

/** The settings of a Selection contract that say where its draws' picks land. */
export type DrawRules = {
  /** How many draws a ranking's credit counts in, from the draw after it. */
  creditWindow: number;
  /** How many places each ranking has, each a credit. */
  rankedPlaces: number;
  /** How many picks each draw makes. */
  signerPicks: number;
};

/**
 * The seed of epoch `epoch`'s draw: keccak256 of abi.encode(bytes32 tag, bytes32 random, uint64
 * epoch, address selection), where `random` is the seed block's random value, the header field
 * Ethereum names prevRandao. Matches DrawLib.seed.
 */
export function drawSeed(random: Hex, epoch: bigint, selection: Address): Hex {
  return keccak256(
    encodeAbiParameters([{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint64' }, { type: 'address' }], [SEED_TAG, random, epoch, selection]),
  );
}

/**
 * The credit each pick of epoch `epoch`'s draw lands on, by the number of the pick. The random value of
 * a pick is keccak256 of abi.encode(bytes32 seed, uint256 pick), and it lands on a place of one of the
 * rankings of the credit window before the epoch, or of all there are while those are fewer, every
 * place with the same chance. Matches Selection, which lands its picks with DrawLib.landing.
 */
export function picksOf(seed: Hex, epoch: bigint, rules: DrawRules): bigint[] {
  if (epoch < 2n) throw new Error(`Epoch ${epoch} has no draw`);
  const window = epoch > BigInt(rules.creditWindow) ? BigInt(rules.creditWindow) : epoch - 1n;
  return Array.from({ length: rules.signerPicks }, (_, pick) => {
    const random = BigInt(keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [seed, BigInt(pick)])));
    return creditOf(epoch - window + (random % window), Number((random >> 128n) % BigInt(rules.rankedPlaces)));
  });
}

/** The number naming the credit of place `place` of epoch `epoch`. Matches DrawLib.credit. */
export function creditOf(epoch: bigint, place: number): bigint {
  if (epoch < 0n || epoch >= 1n << 48n) throw new Error('epoch out of range');
  if (!Number.isInteger(place) || place < 0 || place >= 1 << 16) throw new Error('place out of range');
  return (epoch << PLACE_BITS) | BigInt(place);
}

/** The epoch and the place a credit's number names. Matches DrawLib.parts. */
export function creditParts(credit: bigint): { epoch: bigint; place: number } {
  return { epoch: credit >> PLACE_BITS, place: Number(credit & ((1n << PLACE_BITS) - 1n)) };
}

/**
 * The last epoch in which a credit of the ranking of `from` can hold a place, so the last whose
 * ceremony its key may sign in.
 */
export function lastEpochOf(from: bigint, window: number): bigint {
  return from + BigInt(window);
}

/** A pick of a draw that its credit counts at: the pick's number, and the credit. */
export type CountedPick = { pick: number; credit: bigint };

/**
 * The picks of a draw that count for somebody, in order, where `picked` is the credit each pick lands on:
 * a credit counts at the first pick on it, and one in `gone`, which was cancelled or is about to be,
 * counts at none.
 */
export function countedPicks(picked: bigint[], gone: ReadonlySet<bigint> = new Set()): CountedPick[] {
  return picked.flatMap((credit, pick) => (picked.indexOf(credit) === pick && !gone.has(credit) ? [{ pick, credit }] : []));
}

/** In how many equal turns a draw's check-ins let its picks in. */
const TURNS = 4n;

/**
 * The picks of `counted`, every pick of a draw that counts for somebody, that are due `elapsed`
 * seconds into the draw's `window` of check-ins and not checked in for yet. `present` is the contract's
 * bitmap of those that are, and the draw has `places` places.
 *
 * The first picks checked in for take the places, so a check-in pays only for a pick that can end among
 * them. The first `places` picks can, whoever else comes, and are due at once. A later pick takes a place
 * only where an earlier one is missing, so it waits: at the start of each later turn, a quarter of the
 * window, as many more picks are let in as there are places the ones before them leave open, and in the
 * last turn all of them. Every owner works out the same picks from the chain, so a draw whose owners all
 * come gets one check-in for each place. A pick whose credit is proven at fault once the check-ins have
 * closed leaves a place that only a later pick already checked in for can take.
 */
export function duePicks<T extends CountedPick>(counted: T[], present: bigint, places: number, elapsed: bigint, window: bigint): T[] {
  const checkedIn = ({ pick }: T): boolean => ((present >> BigInt(pick)) & 1n) === 1n;
  let letIn = places;
  for (let turn = 1n; turn <= (elapsed * TURNS) / window; turn++) {
    const open = places - counted.slice(0, letIn).filter(checkedIn).length;
    if (open <= 0) break;
    letIn = turn === TURNS - 1n ? counted.length : letIn + open;
  }
  const due: T[] = [];
  let before = 0;
  for (const each of counted.slice(0, letIn)) {
    if (before >= places) break;
    if (checkedIn(each)) before++;
    else due.push(each);
  }
  return due;
}
