/**
 * THE CASH A REFUND CREDIT NOTE MAY ANSWER (#3635 round-3 R1, `INV-PAY-110`).
 *
 * The one figure every refund-note sizing and gap reads: the enqueue's cap
 * (`enqueueXeroRefundCreditNoteOperation`), the note's execution-time cap
 * (`createXeroCreditNote`), the refund-gap reader behind the nightly self-heal
 * list and the booking page (`readRefundCreditNoteGap`), the hardening
 * report's over-coverage count, the refund-note link-repair script's coverage
 * target (`xero-refund-note-link-repair.ts`, #3635 C3) and the coverage above
 * cash (`readRefundNoteCoverageAboveCashCents`).
 *
 * A refund note's Stripe-account refund payment takes out of Xero money a
 * receipt put in. So the figure is the payment's provider-backed CASH refund
 * evidence (`resolveStripeCashRefundEvidence`, #2902) LESS the refunds of card
 * money Xero never received, each refund left out once:
 *
 *  1. LATE CAPTURES (`lateCaptureExcludedCents`). A late capture on a cancelled
 *     booking is a receipt Xero does not hold until the app records it
 *     (`readLateCaptureXeroReceipt`): refunded before then - on a treasurer's
 *     approval, after a withdrawal, in the dashboard and then closed, or
 *     automatically by the webhook - it deliberately gets no note. A receipt
 *     resolved by hand is left out too: its refunds are recorded by hand, and
 *     the repair tool says so. #4383: a receipt capped at its invoice's room
 *     (`INV-PAY-139`) put only part of the capture in, so the refunds above
 *     that part are left out (`lateCaptureNotableRefundCents`); the rest is the
 *     officer's, as the receipt's alert says.
 *  2. CAPTURES THE BOOKING'S INVOICE NEVER RECEIVED (#4322,
 *     `neverReceivedExcludedCents`): a duplicate capture refunded
 *     automatically, a superseded intent's refund on a bank transfer, and a
 *     second card capture the invoice's payment never recorded - kept on the
 *     booking, or never recorded as paid. Which captures those are is the one
 *     classifier's answer (`findCapturesXeroNeverReceived`); a late capture is
 *     never asked of it, so no refund is left out twice.
 *
 * Counted as ordinary cash, either deliberate gap read as a missing note, and
 * the nightly self-heal raised it 24 hours later against the booking's
 * invoice: money taken out of Xero's Stripe account that never went in.
 *
 * Refund rows are matched to their capture by `PaymentRefund.stripePaymentIntentId`;
 * which intents are late captures is `findLateCapturePaymentIntents`, plus
 * (#4170), on a cancelled booking, any capture that landed after the cancel
 * (`findCapturesLandedAfterCancellation`) while it has no record row yet. A
 * pre-ledger payment (no `PaymentRefund` rows) predates late-capture holds and
 * the list of captures an invoice recorded, and is left to the evidence's
 * legacy rule.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { findCapturesXeroNeverReceived } from "@/lib/captures-xero-never-received";
import { findCapturesLandedAfterCancellationOnBooking } from "@/lib/late-capture-landed-after";
import {
  resolveStripeCashRefundEvidence,
  type StripeCashRefundEvidence,
} from "@/lib/stripe-cash-refund-evidence";
import {
  findLateCapturePaymentIntents,
  lateCaptureNotableRefundCents,
  readLateCaptureXeroReceipt,
} from "@/lib/late-capture-xero-receipt";

export interface RefundNoteEligibleCash {
  /** The payment's cash refund evidence, as `resolveStripeCashRefundEvidence` reads it. */
  evidence: StripeCashRefundEvidence;
  /** Cash refunds of late captures the app never recorded in Xero, or above what it recorded: no note answers them. */
  lateCaptureExcludedCents: number;
  /** ALP-1294: the rest of their refunds, which notes on those captures' own receipts answer: part of `eligibleCashCents`, never of the booking invoice's money. */
  lateCaptureEligibleCents: number;
  /** #4322: cash refunds of card captures the booking's invoice never received: no note answers them. */
  neverReceivedExcludedCents: number;
  /** The captures those refunds were of (`findCapturesXeroNeverReceived`), for a reader that must name them. */
  neverReceivedPaymentIntentIds: readonly string[];
  /** What refund credit notes on this payment may cover. Never negative. */
  eligibleCashCents: number;
}

/**
 * The refund-note gap: eligible cash no note covers yet, never negative - what
 * the nightly self-heal asks for (`readRefundCreditNoteGap`). Pure, so the
 * #3879 measurement asks it of a second cash figure without a second copy.
 */
export function refundNoteUncoveredCents(eligibleCashCents: number, coveredCents: number): number {
  return Math.max(0, eligibleCashCents - coveredCents);
}

export async function resolveRefundNoteEligibleCash(
  payment: { id: string; bookingId: string; refundedAmountCents: number },
  db: Prisma.TransactionClient = prisma,
): Promise<RefundNoteEligibleCash> {
  const evidence = await resolveStripeCashRefundEvidence(payment, db);
  if (evidence.source !== "provider-ledger" || evidence.cashRefundCents <= 0) {
    return {
      evidence,
      lateCaptureExcludedCents: 0,
      lateCaptureEligibleCents: 0,
      neverReceivedExcludedCents: 0,
      neverReceivedPaymentIntentIds: [],
      eligibleCashCents: evidence.cashRefundCents,
    };
  }
  const centsByIntent = await readRecordedRefundCentsByIntent(payment.id, db);
  const intents = [...centsByIntent.keys()];
  const lateIntents = await findLateCaptureIntentsOnPayment(payment.id, intents, db);
  let lateCaptureExcludedCents = 0;
  let lateCaptureEligibleCents = 0;
  for (const intent of lateIntents) {
    const refundedCents = centsByIntent.get(intent) ?? 0;
    const receipt = await readLateCaptureXeroReceipt(intent, db);
    const notableCents = lateCaptureNotableRefundCents(receipt, refundedCents);
    lateCaptureEligibleCents += notableCents;
    lateCaptureExcludedCents += refundedCents - notableCents;
  }
  // #4322: of the rest, the captures the booking's invoice never received. A
  // late capture is never asked about, so each refund is left out once.
  const neverReceived = await findCapturesXeroNeverReceived(payment, intents.filter((intent) => !lateIntents.has(intent)), db);
  const neverReceivedPaymentIntentIds = [...neverReceived.keys()];
  const neverReceivedExcludedCents = neverReceivedPaymentIntentIds.reduce((sum, intent) => sum + (centsByIntent.get(intent) ?? 0), 0);
  return {
    evidence,
    lateCaptureExcludedCents,
    lateCaptureEligibleCents,
    neverReceivedExcludedCents,
    neverReceivedPaymentIntentIds,
    eligibleCashCents: Math.max(0, evidence.cashRefundCents - lateCaptureExcludedCents - neverReceivedExcludedCents),
  };
}

/**
 * The payment's recorded refunds, summed per payment intent - which capture
 * each refunded, by `PaymentRefund.stripePaymentIntentId`. Shared with the
 * nightly lost-record check (#4149), which asks about exactly these intents.
 */
export async function readRecordedRefundCentsByIntent(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "paymentRefund"> = prisma,
): Promise<Map<string, number>> {
  const rows = await db.paymentRefund.findMany({
    where: { paymentId, stripePaymentIntentId: { not: null } },
    select: { stripePaymentIntentId: true, amountCents: true, status: true },
  });
  const centsByIntent = new Map<string, number>();
  for (const row of rows ?? []) {
    if (!row.stripePaymentIntentId || !isRecordedRefundStatus(row.status)) continue;
    centsByIntent.set(
      row.stripePaymentIntentId,
      (centsByIntent.get(row.stripePaymentIntentId) ?? 0) + Math.max(0, row.amountCents),
    );
  }
  return centsByIntent;
}

/**
 * The late captures among these intents of one payment: recorded as such, or
 * (#4170), on a cancelled booking, landed after the cancel with no record row
 * yet (lost, or refunded outside the app) - `readCaptureLandedAfterCancellation`'s
 * rule, for many at once. ALP-1294: a cancelled booking's own invoice asks too,
 * since a late capture's money is on a receipt of its own.
 */
export async function findLateCaptureIntentsOnPayment(
  paymentId: string,
  paymentIntentIds: readonly string[],
  db: Prisma.TransactionClient = prisma,
): Promise<Set<string>> {
  const late = await findLateCapturePaymentIntents([...paymentIntentIds], db);
  for (const intent of await findUnrecordedLateCaptureIntents(paymentId, paymentIntentIds.filter((id) => !late.has(id)), db)) late.add(intent);
  return late;
}

/**
 * The intents among these, on a payment whose booking is cancelled, whose
 * capture landed after the cancel (`findCapturesLandedAfterCancellation`). None
 * on a booking that is not cancelled: a superseded intent's cancel claim there
 * says nothing about a late capture.
 */
async function findUnrecordedLateCaptureIntents(
  paymentId: string,
  paymentIntentIds: readonly string[],
  db: Prisma.TransactionClient,
): Promise<Set<string>> {
  if (paymentIntentIds.length === 0) return new Set();
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { booking: { select: { status: true } } },
  });
  return findCapturesLandedAfterCancellationOnBooking(payment?.booking?.status, paymentIntentIds, db);
}
