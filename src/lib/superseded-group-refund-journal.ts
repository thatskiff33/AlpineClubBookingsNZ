/**
 * #4518 (Ledger M6b): THE JOURNAL'S PART IN REFUNDING A GROUP CARD PAYMENT THAT SETTLED NOTHING. The webhook
 * (`refundSupersededGroupSettlementIntent`) refunds one in full; these are its steps either side of the Stripe call,
 * and what a later delivery or a later failure adds. What each posts: `member-money/internal/superseded-group-capture.ts`.
 *
 * Nothing here asks Stripe for a refund, and Stripe is never called inside a transaction. While the
 * journal is inactive, or the organiser's booking is not in it, every step does nothing and the refund is sent as before.
 */
import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { cardRefundDoorOf } from "@/lib/card-refund-own-note-share";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { organiserBookingPaidByIntent } from "@/lib/group-settlement-children";
import { isAppSupersededGroupRefund, isLiveSupersededGroupRefund } from "@/lib/group-settlement-refund-alert";
import logger from "@/lib/logger";
import {
  groupReceiptNamesPayment,
  isBookingJournalInactive,
  MemberMoneyReservationRefused,
  postHandMadeSupersededGroupRefund,
  postSupersededGroupCapture,
  postSupersededGroupRefund,
  reserveCardRefundSlice,
  resolveBookingMoneyPostingContext,
  reverseSupersededGroupRefund,
  supersededGroupCaptureOwedBack,
  supersededGroupRefundRecordedRefused,
  unansweredSupersededGroupRefund,
  type BookingJournalContext,
  type CardRefundSliceReservation,
} from "@/lib/member-money/doors";
import { isRecordedRefundStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import { PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS, reportCardRefundReservationRefused } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { listRefundsForPaymentIntent } from "@/lib/stripe";
import { receiptCaptureTime } from "@/lib/stripe-capture-date";
import { stripeReferenceId } from "@/lib/stripe-references";

type RefundAnswer = Pick<Stripe.Refund, "id" | "amount" | "status"> & Partial<Pick<Stripe.Refund, "created">>;
type ActiveJournal = Extract<BookingJournalContext, { effectiveAt: Date }>;
type RefundInStripe = RefundAnswer & Pick<Stripe.Refund, "metadata">;

/** The key the webhook refunds a superseded payment under; a refusal moves it on (`keyAfterStripeRefusals`). */
export const supersededGroupRefundKey = (paymentIntentId: string) => `group_settlement_superseded_refund_${paymentIntentId}`;

/** One made by staff in Stripe itself, and standing. A joiner's refund comes out of the same payment once it settles its group, and is the app's. */
const isStandingHandMadeRefund = ({ status, metadata }: RefundInStripe) => cardRefundDoorOf(metadata) === "outside-app" && isRecordedRefundStatus(status ?? "pending");

const inconsistentRefund = (intent: Stripe.PaymentIntent, refund: RefundInStripe) => isLiveSupersededGroupRefund(refund)
  && (refund.amount !== intent.amount || (refund.metadata?.groupBookingId || null) !== (intent.metadata?.groupBookingId || null));

/** The debt a superseded payment leaves: all of it, owed back to the organiser. */
const captureReturnDebt = (paymentIntentId: string) => ({ obligation: { scope: "capture-return" as const, id: paymentIntentId }, senderKeyPrefix: supersededGroupRefundKey(paymentIntentId) });

const refundFact = (paymentIntentId: string, refund: RefundAnswer, heardAt: Date) => ({ stripeRefundId: refund.id, paymentIntentId, amountCents: refund.amount,
  status: refund.status ?? "pending", at: refund.created ? new Date(refund.created * 1000) : heardAt });

/**
 * The payment's refunds Stripe failed after making them, taken back: `refund.failed` may come late or never, and until
 * then each still reads as paying the debt, so the refund that replaces it would be refused. One the journal never held changes nothing.
 */
async function takeBackFailedRefunds(tx: Prisma.TransactionClient, journal: ActiveJournal, paymentIntentId: string, inStripe: readonly RefundInStripe[]) {
  for (const refund of inStripe.filter(({ status }) => isRefusedRefundStatus(status))) {
    await reverseSupersededGroupRefund(tx, journal, { stripeRefundId: refund.id, paymentIntentId, failedAt: journal.effectiveAt });
  }
}

async function takeBackFailedInOwnTransaction(journal: ActiveJournal, paymentIntentId: string, inStripe: readonly RefundInStripe[]) {
  if (!inStripe.some(({ status }) => isRefusedRefundStatus(status))) return;
  await prisma.$transaction((tx) => takeBackFailedRefunds(tx, journal, paymentIntentId, inStripe), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}

/** A refund Stripe failed while it was being recorded told the app before there was anything to take back, so Stripe is read once more. */
const takeBackFailedSince = async (journal: ActiveJournal, paymentIntentId: string) =>
  takeBackFailedInOwnTransaction(journal, paymentIntentId, await listRefundsForPaymentIntent(paymentIntentId));

export type SupersededGroupRefundStep = "send" | "group-paid" | "refused";

/** The organiser's booking and payment a superseded payment's money is held on; null when the group names none. */
async function organiserPayment(paymentIntent: Stripe.PaymentIntent) {
  if (!paymentIntent.metadata?.groupBookingId) return null;
  const settlement = await prisma.groupBookingSettlement.findUnique({ where: { stripePaymentIntentId: paymentIntent.id }, select: { groupBookingId: true } });
  const groupBookingId = settlement?.groupBookingId ?? paymentIntent.metadata.groupBookingId;
  const group = await prisma.groupBooking.findUnique({ where: { id: groupBookingId },
    select: { organiserBookingId: true, organiserBooking: { select: { payment: { select: { id: true } } } } } });
  const paymentId = group?.organiserBooking.payment?.id;
  return group && paymentId ? { groupBookingId, bookingId: group.organiserBookingId, paymentId } : null;
}

/**
 * Before Stripe is asked: under `lock(1)`, which every settle takes, re-read that the payment still settles no group,
 * then record its cash, the debt to give it back and the reservation this refund answers, all in one short transaction.
 *
 * - `group-paid`: the payment paid its group, so nothing is owed back and nothing is posted: a settle landed since the apply
 *   was asked again, or the group's receipt names it though the settlement has since moved to another payment. A settlement
 *   posts one receipt, for the first payment the journal recorded for it, so any other that was refunded and replaced is not
 *   recognised here.
 * - `refused`: the journal holds no room for this refund, so it is already reserved or made, or staff have refunded the
 *   payment by hand, which is recorded here. Logged and audited here; the caller tells the officers and asks Stripe for nothing.
 *
 * `inStripe` is what Stripe already holds of the payment's refunds.
 */
export async function reserveSupersededGroupRefund(paymentIntent: Stripe.PaymentIntent, idempotencyKey: string,
  inStripe: readonly RefundInStripe[]): Promise<SupersededGroupRefundStep> {
  const journal = await resolveBookingMoneyPostingContext();
  const fallback = inStripe.some((refund) => inconsistentRefund(paymentIntent, refund)) ? "refused" : "send";
  if (isBookingJournalInactive(journal)) return fallback;
  const held = await organiserPayment(paymentIntent);
  if (!held) return fallback;
  const { obligation, senderKeyPrefix } = captureReturnDebt(paymentIntent.id);
  const slice: CardRefundSliceReservation = {
    paymentId: held.paymentId,
    obligation: { ...obligation, ensureFaceCents: paymentIntent.amount },
    attemptKey: idempotencyKey,
    senderKeyPrefix,
    paymentTransactionId: null,
    heldByIntent: paymentIntent.id,
    amountCents: paymentIntent.amount,
    planAttemptKeys: [idempotencyKey],
  };
  try {
    const step = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      if (await organiserBookingPaidByIntent(tx, paymentIntent.id)) return "group-paid";
      if (await groupReceiptNamesPayment(tx, held.groupBookingId, paymentIntent.id)) return "group-paid";
      await postSupersededGroupCapture(tx, journal, { bookingId: held.bookingId, groupBookingId: held.groupBookingId, paymentIntentId: paymentIntent.id,
        amountCents: paymentIntent.amount, capturedAt: receiptCaptureTime(paymentIntent) });
      await takeBackFailedRefunds(tx, journal, paymentIntent.id, inStripe);
      let byHand: string | null = null;
      for (const refund of inStripe.filter((row) => isStandingHandMadeRefund(row) || inconsistentRefund(paymentIntent, row))) {
        const recorded = await postHandMadeSupersededGroupRefund(tx, journal, { bookingId: held.bookingId, paymentId: held.paymentId,
          obligation: slice.obligation, senderKeyPrefix, refund: refundFact(paymentIntent.id, refund, journal.effectiveAt) });
        if (recorded) byHand = refund.id;
      }
      if (byHand) return { byHand };
      await reserveCardRefundSlice(tx, journal, slice);
      return fallback;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    if (typeof step === "string") return step;
    await takeBackFailedSince(journal, paymentIntent.id);
    await reportCardRefundReservationRefused(slice, new MemberMoneyReservationRefused([`Stripe refund ${step.byHand}, made by hand, already gave back some or all of this payment`]));
    return "refused";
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
  const recorded = await prisma.$transaction((tx) => postSupersededGroupRefund(tx, journal, { attemptKey,
    refund: refundFact(paymentIntent.id, refund, journal.effectiveAt) }), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  if (recorded) await takeBackFailedSince(journal, paymentIntent.id);
}

/**
 * A delivery that finds nothing left to refund. An earlier one may have refunded the payment and stopped before it
 * recorded that, which its reservation with no answer says, open or released since by the settle that took the payment;
 * only then is Stripe asked for that refund, by the app's own reason.
 *
 * With none of the app's standing, staff may have refunded it by hand while no `charge.refunded` reached the journal
 * (the previous release took it, or it came before the reservation did), so a hand-made one is recorded next, and the
 * app's own is taken back if Stripe failed it after all. Both whether or not the reservation is still open.
 *
 * Stripe may also have failed that refund since. Its failure event is refused while the reservation is open
 * (`recordRefusedSupersededGroupRefund`), and no delivery that reaches here sends another refund, so nothing else can
 * answer the reservation: the newest refund Stripe refused releases it, and that event is then taken.
 */
export async function catchUpSupersededGroupRefund(paymentIntent: Stripe.PaymentIntent): Promise<void> {
  if (isBookingJournalInactive(await resolveBookingMoneyPostingContext())) return;
  const unanswered = () => unansweredSupersededGroupRefund(prisma, { paymentIntentId: paymentIntent.id, senderKeyPrefix: supersededGroupRefundKey(paymentIntent.id) });
  const asked = await unanswered();
  if (!asked) return;
  const inStripe = await listRefundsForPaymentIntent(paymentIntent.id);
  const ours = inStripe.filter(isAppSupersededGroupRefund);
  const live = ours.find((refund) => isLiveSupersededGroupRefund(refund) && !inconsistentRefund(paymentIntent, refund));
  if (live) return recordSupersededGroupRefund(paymentIntent, live, asked.stripeKey);
  await recordHandMadeSupersededGroupRefunds(paymentIntent.id, inStripe, paymentIntent);
  if (!asked.open) return;
  const newest = ours.filter((refund) => isRefusedRefundStatus(refund.status)).reduce<Stripe.Refund | undefined>((last, each) => (last && last.created >= each.created ? last : each), undefined);
  if (newest && (await unanswered())?.open) await recordSupersededGroupRefund(paymentIntent, newest, asked.stripeKey);
}

/**
 * `charge.refunded` for a payment no `PaymentTransaction` holds: staff refunded a superseded one by hand, as the officers'
 * alert asks when the app could not, so the debt the journal still holds is paid. The app's own refund is its sender's to
 * record. One the caps refuse is logged and left out, since Stripe's own record of it stands either way.
 */
export async function recordHandMadeSupersededGroupRefunds(paymentIntentId: string, refunds: readonly RefundInStripe[], intent?: Stripe.PaymentIntent): Promise<void> {
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return;
  // First, and whatever else is listed: a redelivery may find only the refund an earlier one recorded, failed since.
  await takeBackFailedInOwnTransaction(journal, paymentIntentId, refunds);
  let recorded = false;
  for (const refund of refunds.filter((row) => isStandingHandMadeRefund(row) || (intent && inconsistentRefund(intent, row)))) {
    try {
      const posted = await prisma.$transaction(async (tx) => {
        const held = await supersededGroupCaptureOwedBack(tx, paymentIntentId);
        return !!held && postHandMadeSupersededGroupRefund(tx, journal, { ...held, ...captureReturnDebt(paymentIntentId), refund: refundFact(paymentIntentId, refund, journal.effectiveAt) });
      }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
      recorded ||= posted;
    } catch (error) {
      if (!(error instanceof MemberMoneyReservationRefused)) throw error;
      logger.error({ err: error, paymentIntentId, stripeRefundId: refund.id }, "A hand-made refund of a group payment that settled nothing is more than the journal owes back; it is not recorded there (#4518)");
    }
  }
  if (recorded) await takeBackFailedSince(journal, paymentIntentId);
}

/**
 * Stripe failed a superseded payment's refund after making it (`refund.failed`): the journal owes it back again. One
 * whose making is not recorded yet throws while its reservation waits for that, so Stripe tells the app again after:
 * the payment's own redelivery records the refund, or releases the reservation (`catchUpSupersededGroupRefund`).
 * One the journal already recorded as refused outright has nothing to take back, whatever a later request still waits for.
 */
export async function recordRefusedSupersededGroupRefund(refund: Stripe.Refund): Promise<boolean> {
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return false;
  const paymentIntentId = stripeReferenceId(refund.payment_intent);
  if (!paymentIntentId) return false;
  const reversed = await prisma.$transaction((tx) => reverseSupersededGroupRefund(tx, journal, { stripeRefundId: refund.id, paymentIntentId, failedAt: journal.effectiveAt }), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
  if (reversed || !isAppSupersededGroupRefund(refund)) return reversed;
  const asked = await unansweredSupersededGroupRefund(prisma, { paymentIntentId, senderKeyPrefix: supersededGroupRefundKey(paymentIntentId) });
  if (asked?.open && !(await supersededGroupRefundRecordedRefused(prisma, refund.id))) throw new Error(`Stripe failed refund ${refund.id} before the app recorded it; asking for this event again`);
  return false;
}
