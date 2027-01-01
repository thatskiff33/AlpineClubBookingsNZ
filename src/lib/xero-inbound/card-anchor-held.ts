/**
 * #5466 D2 (`INV-PAY-126`): WHAT A CARD BOOKING STILL HOLDS FOR ITS SHARED
 * NOTES. Booking A paid $400 by card and was cut to $350, and its $50 credit
 * note pays part of booking B's invoice. While A's payment still holds that
 * $50, the note is A's money and B gives back its whole $400. Once the $50 has
 * gone back on A's card, nothing is held for the note, and B gives back only
 * the $350 its member paid: no pair gives back more than came in.
 *
 * Held is A's money (card, and account credit applied to it) that has neither
 * gone back nor is owed to the member or the club at A's price, less what the
 * policy kept of A's price cuts (`bookingEditPolicyKeptCents`), which is the
 * club's: A cut by $50 at 50% gives $25 back, the club keeps $25, and the $25
 * note has nothing held for it once that $25 is back.
 *
 * Money a lost card dispute took has gone back too, all of it, once
 * (`lostToDisputesCents`). It comes off A's own price first, whether A is
 * cancelled yet or not, so B's share is the same whichever goes first: $20 of
 * A's $400 lost leaves the $50 held, $370 leaves $30. Until a refund by hand
 * gives a loss up it only caps what is held at the money A has left. Money lost
 * on a charge that still owes a card refund is in what is owed already
 * (`lossWithinOwedCardRefundsCents`). One order differs: credit that A's
 * part-refund cancellation keeps covers that much of the loss (a stated limit).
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
 *   those (#3611); never more than A still holds past what has gone back or
 *   is owed back since, so a later refund past what the cancellation kept is
 *   counted from when it is approved. A member's or officer's paid cancellation
 *   commits it (#3639). With no figures to read (a joiner whose organiser
 *   cancelled the group, or an event an old version lost), everything A has not
 *   given back counts as held: a policy's kept share then hides a note already
 *   refunded (a stated limit).
 *
 * THE LIMIT: held money is not matched to its reason. What the club kept with
 * no edit's record of it (a later cut's refund by hand dismissed, an edit
 * review's own decision) reads as held for the note; and what an edit's policy
 * kept still comes off where the club has since given that share back.
 *
 * Reads only, on the caller's client, as the cancellation reads them; no lock.
 */
import { BookingEventType, BookingStatus, type Prisma } from "@prisma/client";
import { bookingReducedThroughCreditGiveBack } from "@/lib/booking-credit-give-back-marker";
import { bookingEditPolicyKeptCents } from "@/lib/booking-edit-policy-kept";
import { cancelTieredAppliedCreditCents } from "@/lib/booking-payment-state";
import { parseCancelledEventSnapshot } from "@/lib/cancelled-event-snapshot";
import { readCardPlanHeldBackAsAdvice, readRefundedAfterCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { disputeLossAvailableToTask, isDisputeLossHandBack, lossAppliedOnPayment, lostCentsOnPayment, readHandBackDisputeContext } from "@/lib/manual-refund-task-hand-back-journal";
import { CANCELLATION_HAND_BACK_WHERE, isEditRefundHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { deriveBookingAppliedCreditCents } from "@/lib/member-credit";
import { organiserChildCancelBasis, organiserChildRefundedCents } from "@/lib/organiser-child-refund";
import { cancelCashHeldBackByCharge, cancelNotOwnedCents, paidCancellationMoney } from "@/lib/paid-cancellation-money";
import { disputeIsLost } from "@/lib/stripe-dispute-note";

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

/** What A's payment holds of its notes' money, in cents, never below 0. */
export async function readCardAnchorHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor): Promise<number> {
  const owed = await readGoneOrOwed(store, anchor);
  const appliedCreditCents = await deriveBookingAppliedCreditCents(anchor.bookingId, store);
  const tieredCreditCents = cancelTieredAppliedCreditCents(anchor, appliedCreditCents);
  const credit = { appliedCreditCents, tieredCreditCents };
  const { beyondPriceCents, creditLeftCents } =
    anchor.booking.status === BookingStatus.CANCELLED ? await cancelledHeldCents(store, anchor, owed, credit) : await liveHeldCents(store, anchor, owed, credit);
  // Taken off once: neither figure above leaves it out, for card money or for credit still applied above the new price.
  const heldCents = beyondPriceCents - (await bookingEditPolicyKeptCents(anchor.bookingId, store));
  // Never more than A has left: only a loss no hand-back gave up brings that lower. After the policy's share, which was
  // part of A's price, so the loss takes that before the note's money. The card money may be below 0 (the bank took what
  // had been paid back by hand already), and then the credit left makes it good.
  const cardLeftCents = anchor.amountCents - owed.returnedCents - owed.notOwnedCents - owed.unappliedLossCents;
  return Math.max(0, Math.min(heldCents, cardLeftCents + creditLeftCents));
}

/** `unappliedLossCents`: lost to a card dispute, and neither given up by a refund by hand nor within one still owed, by hand or on the card. */
type GoneOrOwed = { returnedCents: number; notOwnedCents: number; unappliedLossCents: number };
type AppliedCredit = { appliedCreditCents: number; tieredCreditCents: number };
/** What A has beyond its price before a loss no hand-back gave up, and the applied credit A still has that no cancellation gives back. */
type Held = { beyondPriceCents: number; creditLeftCents: number };

/**
 * What has gone back and what is owed back already, as the cancellation counts
 * them. The hold-back is read before what has gone back, so a refund recorded
 * between the two is counted twice, never missed (`readRefundedAfterCardPlanHeldBack`).
 */
async function readGoneOrOwed(store: Prisma.TransactionClient, anchor: CardAnchor): Promise<GoneOrOwed> {
  const byOrganiserCard = paidByOrganiserCard({ ...anchor.booking, payment: anchor });
  const heldBack = await readCardPlanHeldBackAsAdvice(store, anchor.id);
  let notOwnedCents = await cancelNotOwnedCents(store, anchor.id, heldBack, { organiserCard: byOrganiserCard });
  if (anchor.booking.status === BookingStatus.CANCELLED) {
    // Its own cancellation's refund, while owed, comes off as it would once made: by card above, by hand here.
    const ownHandBacks = await store.manualRefundTask.aggregate({ where: { paymentId: anchor.id, status: "OPEN", ...CANCELLATION_HAND_BACK_WHERE }, _sum: { amountCents: true } });
    notOwnedCents += ownHandBacks._sum.amountCents ?? 0;
  }
  const payment = { id: anchor.id, refundedAmountCents: (await readRefundedAfterCardPlanHeldBack(store, anchor.id)) ?? anchor.refundedAmountCents };
  const returnedCents = byOrganiserCard
    ? (await organiserChildCancelBasis(store, anchor.booking, payment)).committedRefundCents
    : await organiserChildRefundedCents(store, payment);
  const lost = await lostToDisputesCents(store, anchor);
  const withinOwedCardCents = await lossWithinOwedCardRefundsCents(store, anchor.id, cancelCashHeldBackByCharge(heldBack, { organiserCard: byOrganiserCard }));
  // The refunds by hand took theirs first: this takes off only what they left, so no cent is absorbed twice.
  return { returnedCents: returnedCents + lost.appliedCents, notOwnedCents, unappliedLossCents: Math.max(0, lost.unappliedCents - withinOwedCardCents) };
}

/**
 * What lost disputes took out of a charge that still owes a card refund, or is itself a duplicate to go back: owed
 * already in `notOwnedCents`, and no longer there to send, since no card refund issues on a lost charge (`INV-PAY-154`).
 * Charge by charge: a refund owed on another charge still goes out in full, so it takes none of the loss.
 */
async function lossWithinOwedCardRefundsCents(store: Prisma.TransactionClient, paymentId: string, owedByCharge: ReadonlyMap<string, number>): Promise<number> {
  if (owedByCharge.size === 0) return 0;
  const lostByCharge = new Map<string, number>();
  for (const { paymentTransactionId, status, amountCents } of await store.stripeDispute.findMany({ where: { paymentId }, select: { paymentTransactionId: true, status: true, amountCents: true } })) {
    if (paymentTransactionId && disputeIsLost(status)) lostByCharge.set(paymentTransactionId, (lostByCharge.get(paymentTransactionId) ?? 0) + amountCents);
  }
  return [...owedByCharge].reduce((sum, [chargeId, owedCents]) => sum + Math.min(owedCents, lostByCharge.get(chargeId) ?? 0), 0);
}

/**
 * What lost card disputes took from A (#4516), each cent once, in two parts.
 * Applied: taken off a refund by hand, so gone back in its place. Unapplied:
 * the rest, less the part an open hand-back counted in `notOwnedCents` has
 * still to give up (`disputeLossAvailableToTask`), which is there already as
 * owed. So lowering or dismissing that task moves nothing here: what is owed
 * falls by exactly what the applied part rises. A late win takes both away.
 */
async function lostToDisputesCents(store: Prisma.TransactionClient, anchor: CardAnchor): Promise<{ appliedCents: number; unappliedCents: number }> {
  const context = await readHandBackDisputeContext(store, { bookingId: anchor.bookingId, paymentId: anchor.id });
  const lostCents = lostCentsOnPayment(anchor.id, context.disputes);
  const appliedCents = Math.min(lostCents, lossAppliedOnPayment(anchor.id, context.paymentTasks));
  // A's own cancellation's hand-back is in `notOwnedCents` only where A read as cancelled. One raised since that read
  // (a cancel committing under this recount, which holds no lock) must not take the loss with it.
  const cancelled = anchor.booking.status === BookingStatus.CANCELLED;
  const countedAsOwedCents = context.paymentTasks
    .filter((task) => task.status === "OPEN" && isDisputeLossHandBack(task) && (cancelled || isEditRefundHandBackTask(task)))
    .reduce((sum, task) => sum + Math.min(task.amountCents ?? 0, disputeLossAvailableToTask(task, context)), 0);
  return { appliedCents, unappliedCents: lostCents - appliedCents - countedAsOwedCents };
}

/** What cancelling A now would keep beyond the policy, as its claim would freeze it; the policy's own tier changes nothing here. */
async function liveHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, owed: GoneOrOwed, credit: AppliedCredit): Promise<Held> {
  const money = paidCancellationMoney({
    payment: { amountCents: anchor.amountCents, refundedAmountCents: owed.returnedCents, changeFeeCents: anchor.changeFeeCents, creditAppliedCents: credit.tieredCreditCents },
    openNonCancellationHandBackCents: owed.notOwnedCents,
    finalPriceCents: anchor.booking.finalPriceCents,
    appliedCreditCents: credit.appliedCreditCents,
    restoresToMemberLedger: true,
    days: 0,
    policy: [],
    refundMethod: "card",
    capAppliedCredit: await bookingReducedThroughCreditGiveBack(anchor.bookingId, store),
  });
  // Not `appliedCreditBeyondMirrorCents`: credit the payment does not count is owed back by hand (`INV-PAY-024`).
  return { beyondPriceCents: money.paidAboveRefundableCents + money.appliedCreditAboveRefundableCents, creditLeftCents: money.appliedCreditAboveRefundableCents };
}

async function cancelledHeldCents(store: Prisma.TransactionClient, anchor: CardAnchor, owed: GoneOrOwed, credit: AppliedCredit): Promise<Held> {
  const event = await store.bookingEvent.findFirst({
    where: { bookingId: anchor.bookingId, type: BookingEventType.CANCELLED, ...NOT_A_SETTLEMENT_MARKER_WHERE },
    orderBy: { occurredAt: "desc" },
    select: { snapshot: true },
  });
  const snapshot = parseCancelledEventSnapshot(event?.snapshot);
  const beyondMirrorCents = snapshot?.appliedCreditCents == null ? 0 : credit.appliedCreditCents - credit.tieredCreditCents;
  const creditLeftCents = (snapshot?.appliedCreditCents ?? 0) - (snapshot?.creditRestoredCents ?? 0) - beyondMirrorCents;
  const stillThereCents = anchor.amountCents - owed.returnedCents - owed.notOwnedCents + creditLeftCents;
  const held = (beyondPriceCents: number): Held => ({ beyondPriceCents, creditLeftCents });
  if (!snapshot) return held(stillThereCents);
  if (snapshot.keptCents !== null && snapshot.policyKeptCents !== null) {
    return held(Math.min(stillThereCents, snapshot.keptCents - snapshot.policyKeptCents - beyondMirrorCents));
  }
  if (snapshot.paidAmountCents === null) return held(stillThereCents);
  return held(Math.min(stillThereCents, snapshot.paidAmountCents - anchor.booking.finalPriceCents - anchor.changeFeeCents));
}
