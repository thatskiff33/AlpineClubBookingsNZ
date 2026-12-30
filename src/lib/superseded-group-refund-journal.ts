/**
 * #4518 (Ledger M6b): THE JOURNAL'S PART IN REFUNDING A GROUP CARD PAYMENT THAT SETTLED NOTHING. The webhook
 * (`refundSupersededGroupSettlementIntent`) refunds one in full; these are its steps either side of the Stripe call,
 * and what a later delivery or a later failure adds. What each posts: `member-money/internal/superseded-group-capture.ts`.
 *
 * Nothing here asks Stripe for a refund, and Stripe is never called inside a transaction. While the
 * journal is inactive, or the organiser's booking is not in it, every step does nothing and the refund is sent as before.
 */
import type Stripe from "stripe";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { organiserBookingPaidByIntent } from "@/lib/group-settlement-children";
import { SUPERSEDED_REFUND_REASON } from "@/lib/group-settlement-refund-alert";
import {
  isBookingJournalInactive,
  MemberMoneyReservationRefused,
  openSupersededGroupRefund,
  postSupersededGroupCapture,
  postSupersededGroupRefund,
  reserveCardRefundSlice,
  resolveBookingMoneyPostingContext,
  reverseSupersededGroupRefund,
  type CardRefundSliceReservation,
} from "@/lib/member-money/doors";
import { isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS, reportCardRefundReservationRefused } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { listRefundsForPaymentIntent } from "@/lib/stripe";
import { receiptCaptureTime } from "@/lib/stripe-capture-date";

type RefundAnswer = Pick<Stripe.Refund, "id" | "amount" | "status"> & Partial<Pick<Stripe.Refund, "created">>;

/** The key the webhook refunds a superseded payment under; a refusal moves it on (`keyAfterStripeRefusals`). */
export const supersededGroupRefundKey = (paymentIntentId: string) => `group_settlement_superseded_refund_${paymentIntentId}`;

export type SupersededGroupRefundStep = "send" | "group-paid" | "refused";

/** The organiser's booking and payment a superseded payment's money is held on; null when the group names none. */
async function organiserPayment(paymentIntent: Stripe.PaymentIntent) {
  const groupBookingId = paymentIntent.metadata?.groupBookingId;
  if (!groupBookingId) return null;
  const group = await prisma.groupBooking.findUnique({ where: { id: groupBookingId },
    select: { organiserBookingId: true, organiserBooking: { select: { payment: { select: { id: true } } } } } });
  const paymentId = group?.organiserBooking.payment?.id;
  return group && paymentId ? { groupBookingId, bookingId: group.organiserBookingId, paymentId } : null;
}

/**
 * Before Stripe is asked: under `lock(1)`, which every settle takes, re-read that the payment still settles no group,
 * then record its cash, the debt to give it back and the reservation this refund answers, all in one short transaction.
 *
 * - `group-paid`: a settle landed since the apply was asked again, so nothing is owed back and nothing is posted.
 * - `refused`: the journal holds no room for this refund, so it is already reserved or made. Logged and audited here;
 *   the caller tells the officers and asks Stripe for nothing.
 *
 * `inStripe` is what Stripe already holds of the payment's refunds: one it failed after making it (`refund.failed` late
 * or never delivered) is reversed first, or the debt would still read as paid and this refund be refused.
 */
export async function reserveSupersededGroupRefund(paymentIntent: Stripe.PaymentIntent, idempotencyKey: string,
  inStripe: readonly Pick<Stripe.Refund, "id" | "status" | "metadata">[]): Promise<SupersededGroupRefundStep> {
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return "send";
  const held = await organiserPayment(paymentIntent);
  if (!held) return "send";
  const failed = inStripe.filter((refund) => refund.metadata?.reason === SUPERSEDED_REFUND_REASON && isRefusedRefundStatus(refund.status));
  const slice: CardRefundSliceReservation = {
    paymentId: held.paymentId,
    obligation: { scope: "capture-return", id: paymentIntent.id, ensureFaceCents: paymentIntent.amount },
    attemptKey: idempotencyKey,
    senderKeyPrefix: supersededGroupRefundKey(paymentIntent.id),
    paymentTransactionId: null,
    heldByIntent: paymentIntent.id,
    amountCents: paymentIntent.amount,
    planAttemptKeys: [idempotencyKey],
  };
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      if (await organiserBookingPaidByIntent(tx, paymentIntent.id)) return "group-paid";
      await postSupersededGroupCapture(tx, journal, { bookingId: held.bookingId, groupBookingId: held.groupBookingId, paymentIntentId: paymentIntent.id,
        amountCents: paymentIntent.amount, capturedAt: receiptCaptureTime(paymentIntent) });
      for (const refund of failed) await reverseSupersededGroupRefund(tx, journal, { stripeRefundId: refund.id, failedAt: journal.effectiveAt });
      await reserveCardRefundSlice(tx, journal, slice);
      return "send";
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (error) {
    if (!(error instanceof MemberMoneyReservationRefused)) throw error;
    await reportCardRefundReservationRefused(slice, error);
    return "refused";
  }
}

/** After Stripe answered: the refund it made, or the reservation of one it refused, once. A failure is the caller's: the redelivery catches it up. */
export async function recordSupersededGroupRefund(paymentIntent: Stripe.PaymentIntent, refund: RefundAnswer, attemptKey: string): Promise<void> {
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return;
  const held = await organiserPayment(paymentIntent);
  if (!held) return;
  await prisma.$transaction((tx) => postSupersededGroupRefund(tx, journal, { bookingId: held.bookingId, attemptKey, refund: {
    stripeRefundId: refund.id, paymentIntentId: paymentIntent.id, amountCents: refund.amount, status: refund.status ?? "pending",
    at: refund.created ? new Date(refund.created * 1000) : journal.effectiveAt } }), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/**
 * A delivery that finds nothing left to refund. An earlier one may have refunded the payment and stopped before it
 * recorded that, which its open reservation says; only then is Stripe asked for that refund, by the app's own reason.
 */
export async function catchUpSupersededGroupRefund(paymentIntent: Stripe.PaymentIntent): Promise<void> {
  if (isBookingJournalInactive(await resolveBookingMoneyPostingContext())) return;
  const open = await openSupersededGroupRefund(prisma, { paymentIntentId: paymentIntent.id, senderKeyPrefix: supersededGroupRefundKey(paymentIntent.id) });
  if (!open) return;
  const made = (await listRefundsForPaymentIntent(paymentIntent.id)).find(({ status, metadata }) =>
    metadata?.reason === SUPERSEDED_REFUND_REASON && !isRefusedRefundStatus(status));
  if (made) await recordSupersededGroupRefund(paymentIntent, made, open.stripeKey);
}

/** Stripe failed a superseded payment's refund after making it (`refund.failed`): the journal owes it back again. */
export async function recordRefusedSupersededGroupRefund(refund: Stripe.Refund): Promise<boolean> {
  if (refund.metadata?.reason !== SUPERSEDED_REFUND_REASON) return false;
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return false;
  return prisma.$transaction((tx) => reverseSupersededGroupRefund(tx, journal, { stripeRefundId: refund.id, failedAt: journal.effectiveAt }), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}
