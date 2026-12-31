// When a stage 2 operator can still rely on its Bitcoin payment of a withdrawal (WithdrawalDesk;
// SPEC.md section 8, settled). The desk counts a payment only while the operator's reservation
// holds the request, and the reservation and the payment's confirmations are counted in the same
// Bitcoin blocks. So the block the payment is mined in decides, however fast blocks come.

/**
 * Blocks the operator keeps spare: time to get a call into an Ethereum block before more Bitcoin
 * blocks come, and for the race between a payment and the transaction that takes its coins back.
 */
export const SPARE_BLOCKS = 2n;

/** Seconds a Bitcoin block takes on average. */
const BLOCK_SEC = 600n;

/** How long a reservation lasts: while the tip is at `endHeight` or below, and in any case until `minTime` by the L1 clock. */
export type ReservationEnd = { endHeight: bigint; minTime: bigint };

/**
 * Whether the operator can still rely on a payment that no block holds yet. Mined in the next block,
 * it can be shown to the desk with SPARE_BLOCKS left, and the reservation then lasts until the
 * payment has its confirmations. Once the reservation's one showing is used, by the operator or by
 * anyone else, the payment must have its confirmations with SPARE_BLOCKS left. Past `endHeight`
 * only the clock keeps the reservation, so there the blocks are reckoned at ten minutes each. `tip`
 * is the higher of the operator's node's and the header source's.
 */
export function canStillBeMined(reservation: ReservationEnd & { paymentShown: boolean }, tip: bigint, now: bigint, confirmations: bigint): boolean {
  const needed = (reservation.paymentShown ? confirmations : 1n) + SPARE_BLOCKS;
  return tip + needed <= reservation.endHeight || now + needed * BLOCK_SEC <= reservation.minTime;
}

/**
 * Whether the operator shows the desk a payment mined at `minedAt`, which takes a call of its own:
 * when the payment gets its confirmations with fewer than SPARE_BLOCKS left before the reservation
 * runs out, and none has been shown yet. `tip` is the header source's.
 */
export function needsShowing(reservation: ReservationEnd & { paymentShown: boolean }, minedAt: bigint, tip: bigint, confirmations: bigint): boolean {
  const deepAt = minedAt + confirmations - 1n;
  return !reservation.paymentShown && tip < deepAt && deepAt + SPARE_BLOCKS > reservation.endHeight;
}
