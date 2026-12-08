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
 * up to the refund, whatever the sign of the excess. A payment-wide note names
 * no refund (on a card payment every note is one), so where the excess is still
 * positive and such a refund is not answered in full by notes of its own, a
 * payment-wide note queued or completed at or after it makes the answer null -
 * unless the note carries `neverReceivedExcludedAtSizing`: this release
 * stamps every payment-wide note at enqueue, including a bank transfer's
 * canonical one, so it never answers one. A
 * later touch of the operation row is not that: `@updatedAt` moves on a claim,
 * an error or a settlement write without the amount being decided again. A
 * refund no note could have answered (the routing skipped it) leaves the
 * excess as it is: a later-failed card refund's note stays readable.
 *
 * Signed: negative where the notes cover less than the cash. Null when a note
 * an officer resolved by hand has an amount that cannot be read, or (#4322) as
 * above; callers then decide nothing from it.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { cardRefundNoteKeyTag, cardRefundNoteRowsWhere } from "@/lib/card-refund-paid-another-way-cash";
import { readLateCapturePreCapOverNoteCents } from "@/lib/late-capture-card-notes-in-xero";
import { isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import { resolveRefundNoteEligibleCash } from "@/lib/refund-note-eligible-cash";
import { asRecord } from "@/lib/xero-json";
import { sizedWithoutNeverReceivedRefunds } from "@/lib/xero-payment-credit-note-payload";
import {
  paymentRefundNoteCreateRowsWhere,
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
  if (neverReceivedPaymentIntentIds.length === 0) return aboveCashCents;
  // Signed whatever the raw figure: a pre-fix note naming such a refund is never cover a close reverses.
  const neverReceived = await readNeverReceivedRefundNotes(payment.id, neverReceivedPaymentIntentIds, db);
  const restCents = aboveCashCents - neverReceived.ownNoteCents;
  if (restCents <= 0 || !neverReceived.answerableByPaymentWideNote) return restCents;
  return null;
}

/**
 * #4322: of the recorded refunds of these captures - the ones the note-eligible
 * cash left out - what notes naming each refund cover, counted as the
 * payment's coverage counts them and never above the refund, and whether one
 * no such note answers in full may be answered by a payment-wide note: one not
 * cancelled, queued or completed at or after the refund was recorded
 * (`refundNotesSizedSince`), and not stamped as sized without never-received
 * refunds. A refund with no such note was never noted at all (the routing
 * skipped it), so it leaves the excess readable.
 */
async function readNeverReceivedRefundNotes(
  paymentId: string,
  paymentIntentIds: readonly string[],
  db: Prisma.TransactionClient,
): Promise<{ ownNoteCents: number; answerableByPaymentWideNote: boolean }> {
  const refunds = await db.paymentRefund.findMany({
    where: { paymentId, stripePaymentIntentId: { in: [...paymentIntentIds] } },
    select: { stripeRefundId: true, amountCents: true, status: true, createdAt: true },
  });
  let ownNoteCents = 0;
  const unanswered: Date[] = [];
  for (const refund of refunds ?? []) {
    if (!isRecordedRefundStatus(refund.status)) continue;
    const refundedCents = Math.max(0, refund.amountCents);
    const notedCents = Math.min(
      refundedCents,
      await sumRefundCreditNoteCoverageOfRowsCents(paymentId, cardRefundNoteRowsWhere(paymentId, refund.stripeRefundId), db),
    );
    ownNoteCents += notedCents;
    if (notedCents < refundedCents) unanswered.push(refund.createdAt);
  }
  if (unanswered.length === 0) return { ownNoteCents, answerableByPaymentWideNote: false };
  const earliest = new Date(Math.min(...unanswered.map((at) => at.getTime())));
  const paymentWide = await db.xeroSyncOperation.findMany({
    where: refundNotesSizedSince(paymentId, earliest),
    select: { correlationKey: true, requestPayload: true },
  });
  const answerable = (paymentWide ?? []).some((row) => namesNoRefund(row) && !sizedWithoutNeverReceivedRefunds(asRecord(row.requestPayload)));
  return { ownNoteCents, answerableByPaymentWideNote: answerable };
}

/**
 * #4322: refund-note creates whose amount may have been decided at or after
 * `since`. Queued then (`createdAt`) or execution finished then (`completedAt`).
 * Not `@updatedAt`: that moves on a claim, an error stamp or a settlement write
 * without the amount being decided again, and a note merely touched after a
 * skipped refund must not hide a later-failed refund's excess.
 */
function refundNotesSizedSince(paymentId: string, since: Date): Prisma.XeroSyncOperationWhereInput {
  return {
    AND: [
      paymentRefundNoteCreateRowsWhere(paymentId),
      { status: { not: "CANCELLED" } },
      { OR: [{ createdAt: { gte: since } }, { completedAt: { gte: since } }] },
    ],
  };
}

/** A refund-note create raised for the payment as a whole: it names no card refund and no "Paid another way" close. */
function namesNoRefund(row: { correlationKey: string | null; requestPayload: Prisma.JsonValue }): boolean {
  const payload = asRecord(row.requestPayload) ?? {};
  return !("cardRefundId" in payload) && !("paidAnotherWayTaskId" in payload) && !(row.correlationKey ?? "").includes(cardRefundNoteKeyMark());
}

/** What every card refund's own note key carries (`cardRefundNoteKeyTag`), without the refund id. */
function cardRefundNoteKeyMark(): string {
  return cardRefundNoteKeyTag("").replace(/:$/, "");
}
