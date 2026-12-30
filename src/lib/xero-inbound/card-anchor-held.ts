/**
 * #5466 D2 (`INV-PAY-126`): WHAT A CARD BOOKING STILL HOLDS FOR ITS SHARED
 * NOTES. Booking A paid $400 by card and was cut to $350, and its $50 credit
 * note pays part of booking B's invoice. While A's payment still holds that
 * $50, the note is A's money and B gives back its whole $400. Once the $50 has
 * gone back on A's card, nothing is held for the note, and B gives back only
 * the $350 its member paid: no pair gives back more than came in.
 *
 * Held is A's money (card, and account credit applied to it) that has neither
 * gone back nor is owed to the member or the club at A's price:
 *
 * - **A not cancelled**: paid, less what has gone back, less what cancelling A
 *   now would work from: the base and the applied credit it tiers, and the
 *   change fee. Read by the cancellation's own functions (`INV-SSOT`), so an
 *   A cut before #3809, whose credit is not capped at the lower price, holds
 *   nothing, as its cancellation will pay all of it out. With no credit it is
 *   paid - returned - (price + change fee).
 * - **A cancelled**: what its CANCELLED event froze as kept beyond the policy
 *   (`ledger.keptCents - policyKeptCents`), or from the paid figure where the
 *   event is older than those (#3611); never more than A still holds, so a
 *   later refund past what the cancellation kept is counted. The event commits
 *   with the cancellation (#3639). With no event to read, everything A has not
 *   given back counts as held: a policy's kept share then hides a note already
 *   refunded (a stated limit).
 *
 * THE LIMIT: held money is not matched to its reason. Where an edit's policy
 * kept part of a cut, that share reads as held for the note.
 *
 * Reads only, on the caller's client, one statement at a time; no lock.
 */
import { BookingEventType, BookingStatus, type Prisma } from "@prisma/client";
import { bookingReducedThroughCreditGiveBack } from "@/lib/booking-credit-give-back-marker";
import { cancelAppliedCreditBaseCents, cancelRefundableBaseCents, cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { parseCancelledEventSnapshot } from "@/lib/cancelled-event-snapshot";
import { OPEN_NON_CANCELLATION_HAND_BACKS_SELECT, sumOpenNonCancellationHandBackCents } from "@/lib/manual-refund-task-settlement-rules";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";

/** The `Payment` fields this reads. */
export const CARD_ANCHOR_HELD_SELECT = {
  bookingId: true,
  amountCents: true,
  changeFeeCents: true,
  creditAppliedCents: true,
  booking: { select: { organiserSettled: true, status: true, finalPriceCents: true } },
  manualRefundTasks: OPEN_NON_CANCELLATION_HAND_BACKS_SELECT,
} satisfies Prisma.PaymentSelect;

type CardAnchor = Prisma.PaymentGetPayload<{ select: typeof CARD_ANCHOR_HELD_SELECT }>;

/** `returnedCents`: what the payment has given back (`organiserChildRefundedCents`). */
export async function readCardAnchorHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, returnedCents: number): Promise<number> {
  const { booking } = anchor;
  if (booking.status === BookingStatus.CANCELLED) return cancelledHeldCents(store, anchor, returnedCents);
  const appliedCreditCents = await deriveBookingAppliedCreditCents(anchor.bookingId, store);
  const money = {
    amountCents: anchor.amountCents,
    refundedAmountCents: returnedCents,
    openNonCancellationHandBackCents: sumOpenNonCancellationHandBackCents(anchor.manualRefundTasks),
    finalPriceCents: booking.finalPriceCents,
    changeFeeCents: anchor.changeFeeCents,
  };
  const creditAppliedCents = cancelTieredAppliedCreditCents(anchor, appliedCreditCents);
  const capAtWorth = creditAppliedCents > 0 && (await bookingReducedThroughCreditGiveBack(anchor.bookingId, store));
  const worthCents = cancelRefundableBaseCents(money) + money.changeFeeCents + cancelAppliedCreditBaseCents({ ...money, creditAppliedCents, capAtWorth });
  return Math.max(0, money.amountCents - returnedCents - money.openNonCancellationHandBackCents + creditAppliedCents - worthCents);
}

async function cancelledHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, returnedCents: number): Promise<number> {
  const event = await store.bookingEvent.findFirst({
    where: { bookingId: anchor.bookingId, type: BookingEventType.CANCELLED },
    orderBy: { occurredAt: "desc" },
    select: { snapshot: true },
  });
  const snapshot = parseCancelledEventSnapshot(event?.snapshot);
  const creditStillKeptCents = (snapshot?.appliedCreditCents ?? 0) - (snapshot?.creditRestoredCents ?? 0);
  const notReturnedCents = Math.max(0, anchor.amountCents - returnedCents + creditStillKeptCents);
  if (!snapshot) return notReturnedCents;
  if (snapshot.keptCents !== null && snapshot.policyKeptCents !== null) {
    return Math.max(0, Math.min(notReturnedCents, snapshot.keptCents - snapshot.policyKeptCents));
  }
  if (snapshot.paidAmountCents === null) return notReturnedCents;
  return Math.max(0, Math.min(notReturnedCents, snapshot.paidAmountCents - anchor.booking.finalPriceCents - anchor.changeFeeCents));
}
