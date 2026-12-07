/**
 * #4370 (`INV-SSOT`, `INV-PAY-128`): HOW FAR A PAYMENT'S REFUND CREDIT NOTES
 * COVER MORE THAN THE CASH STILL STANDING BEHIND THEM. A card refund's note
 * stays in Xero when Stripe fails the refund later, so notes covering more than
 * the refund cash on record (`sumRefundCreditNoteCoverageCents`, net of live
 * reversals, against `resolveRefundNoteEligibleCash`) were raised for refunds
 * that failed since. The one sizing of that excess: a "Paid another way"
 * close's card-note cover (`failedLaterCardNoteCoverCents`) and the inbound
 * recount's subtraction of failures no reversal answers
 * (`readFailedCardRefundRecountCentsByPayment`) both read it.
 *
 * #4383 review (money M1): less the card notes raised before #4383 above what
 * a capped late-capture receipt recorded (`readLateCapturePreCapOverNoteCents`).
 * Those over-notes are the officer's to correct in Xero, never refunds that
 * failed later: read as such, a close would reverse them and the recount take
 * them off, and Xero would be corrected twice.
 *
 * #4322: the same of a note raised before #4322 for a refund of a capture the
 * booking's invoice never received (`findCapturesXeroNeverReceived`). The
 * note-eligible cash now leaves that refund out, so its note reads as cover
 * above cash; it is the officer's to void, never a refund that failed later.
 * A note that names such a refund (`cardRefundNoteRowsWhere`) is taken off,
 * up to the refund. A payment-wide note names no refund, so where the excess
 * is still positive and such a refund has no note of its own answering all of
 * it, the excess cannot be told apart from that note and the answer is null.
 *
 * Signed: negative where the notes cover less than the cash. Null when a note
 * an officer resolved by hand has an amount that cannot be read, or (#4322) as
 * above; callers then decide nothing from it.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { cardRefundNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import { readLateCapturePreCapOverNoteCents } from "@/lib/late-capture-card-notes-in-xero";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import {
  readResolvedRefundCreditNoteCoverage,
  sumRefundCreditNoteCoverageCents,
  sumRefundCreditNoteCoverageOfRowsCents,
} from "@/lib/xero-resolved-in-xero-fences";

export async function readRefundNoteCoverageAboveCashCents(
  payment: { id: string; bookingId: string; refundedAmountCents: number },
  db: Prisma.TransactionClient = prisma,
): Promise<number | null> {
  const resolved = await readResolvedRefundCreditNoteCoverage(payment.id, db);
  if (resolved.unreadableOperationIds.length > 0) return null;
  const coveredCents = await sumRefundCreditNoteCoverageCents(payment.id, resolved, db);
  const { eligibleCashCents, neverReceivedPaymentIntentIds } = await resolveRefundNoteEligibleCash(payment, db);
  const preCapOverNoteCents = await readLateCapturePreCapOverNoteCents(payment.id, db);
  const aboveCashCents = coveredCents - eligibleCashCents - preCapOverNoteCents;
  if (aboveCashCents <= 0 || neverReceivedPaymentIntentIds.length === 0) return aboveCashCents;
  const neverReceived = await readNeverReceivedRefundNotes(payment.id, neverReceivedPaymentIntentIds, db);
  const restCents = aboveCashCents - neverReceived.ownNoteCents;
  if (restCents <= 0 || neverReceived.withoutOwnNoteCents <= 0) return restCents;
  return null;
}

/**
 * #4322: of the recorded refunds of these captures - the ones the note-eligible
 * cash left out - what notes naming each refund cover, counted as the
 * payment's coverage counts them and never above the refund, and what no such
 * note answers (a payment-wide note raised before #4322 may).
 */
async function readNeverReceivedRefundNotes(
  paymentId: string,
  paymentIntentIds: readonly string[],
  db: Prisma.TransactionClient,
): Promise<{ ownNoteCents: number; withoutOwnNoteCents: number }> {
  const refunds = await db.paymentRefund.findMany({
    where: { paymentId, stripePaymentIntentId: { in: [...paymentIntentIds] } },
    select: { stripeRefundId: true, amountCents: true, status: true },
  });
  let ownNoteCents = 0;
  let withoutOwnNoteCents = 0;
  for (const refund of refunds ?? []) {
    if (!isRecordedRefundStatus(refund.status)) continue;
    const refundedCents = Math.max(0, refund.amountCents);
    const notedCents = Math.min(
      refundedCents,
      await sumRefundCreditNoteCoverageOfRowsCents(paymentId, cardRefundNoteRowsWhere(paymentId, refund.stripeRefundId), db),
    );
    ownNoteCents += notedCents;
    withoutOwnNoteCents += refundedCents - notedCents;
  }
  return { ownNoteCents, withoutOwnNoteCents };
}
