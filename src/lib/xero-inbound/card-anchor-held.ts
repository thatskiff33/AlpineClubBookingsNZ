/**
 * #5466 D2 (`INV-PAY-126`): WHAT A CARD BOOKING STILL HOLDS FOR ITS SHARED
 * NOTES. Booking A paid $400 by card and was cut to $350, and its $50 credit
 * note pays part of booking B's invoice. While A's payment still holds that
 * $50, the note is A's money and B gives back its whole $400. Once the $50 has
 * gone back on A's card, nothing is held for the note, and B gives back only
 * the $350 its member paid: no pair gives back more than came in.
 *
 * Held is A's money (card, and account credit applied to it) that has neither
 * gone back nor is owed to the member or the club at A's price: what a
 * cancellation keeps beyond its policy.
 *
 * - **A not cancelled**: that figure as cancelling A now would freeze it, from
 *   the cancellation's own money (`paidCancellationMoney`, `INV-SSOT`), which
 *   leaves out money promised back by hand and card refunds still owed
 *   (`cancelNotOwnedCents`). With no credit and nothing owed it is
 *   paid - returned - (price + change fee). An A cut before #3809, whose credit
 *   is not capped at the lower price, holds nothing: its cancellation pays all
 *   of it out.
 * - **A cancelled**: what its CANCELLED event froze (`ledger.keptCents -
 *   policyKeptCents`), or from the paid figure where the event is older than
 *   those (#3611); never more than A still holds, so a later refund past what
 *   the cancellation kept is counted. A member's or officer's paid cancellation
 *   commits it (#3639). With no figures to read (a joiner whose organiser
 *   cancelled the group, or an event an old version lost), everything A has not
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
import { cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { parseCancelledEventSnapshot } from "@/lib/cancelled-event-snapshot";
import { readCardPlanHeldBackAsAdvice } from "@/lib/card-plan-held-back";
import { paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { organiserChildCancelBasis } from "@/lib/organiser-child-refund";
import { cancelNotOwnedCents, paidCancellationMoney } from "@/lib/paid-cancellation-money";

/** The `Payment` fields this reads. */
export const CARD_ANCHOR_HELD_SELECT = {
  id: true,
  bookingId: true,
  source: true,
  amountCents: true,
  refundedAmountCents: true,
  changeFeeCents: true,
  creditAppliedCents: true,
  booking: { select: { organiserSettled: true, parentBookingId: true, status: true, finalPriceCents: true } },
} satisfies Prisma.PaymentSelect;

type CardAnchor = Prisma.PaymentGetPayload<{ select: typeof CARD_ANCHOR_HELD_SELECT }>;

/** `returnedCents`: what the payment has given back (`organiserChildRefundedCents`). */
export async function readCardAnchorHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, returnedCents: number): Promise<number> {
  return anchor.booking.status === BookingStatus.CANCELLED ? cancelledHeldCents(store, anchor, returnedCents) : liveHeldCents(store, anchor, returnedCents);
}

/** What cancelling A now would keep beyond the policy, as its claim would freeze it; the policy's own tier changes nothing here. */
async function liveHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, returnedCents: number): Promise<number> {
  const { booking } = anchor;
  const organiserCard = paidByOrganiserCard({ ...booking, payment: anchor }) ? await organiserChildCancelBasis(store, booking, anchor) : null;
  const heldBack = await readCardPlanHeldBackAsAdvice(store, anchor.id);
  const appliedCreditCents = await deriveBookingAppliedCreditCents(anchor.bookingId, store);
  const money = paidCancellationMoney({
    payment: {
      amountCents: anchor.amountCents,
      refundedAmountCents: organiserCard?.committedRefundCents ?? returnedCents,
      changeFeeCents: anchor.changeFeeCents,
      creditAppliedCents: cancelTieredAppliedCreditCents(anchor, appliedCreditCents),
    },
    openNonCancellationHandBackCents: await cancelNotOwnedCents(store, anchor.id, heldBack, { organiserCard: organiserCard !== null }),
    finalPriceCents: booking.finalPriceCents,
    appliedCreditCents,
    restoresToMemberLedger: true,
    days: 0,
    policy: [],
    refundMethod: "card",
    capAppliedCredit: await bookingReducedThroughCreditGiveBack(anchor.bookingId, store),
  });
  return Math.max(0, money.ledgerKeptCents - money.policyKeptCents);
}

async function cancelledHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, returnedCents: number): Promise<number> {
  const event = await store.bookingEvent.findFirst({
    where: { bookingId: anchor.bookingId, type: BookingEventType.CANCELLED, ...NOT_A_SETTLEMENT_MARKER_WHERE },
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
