/**
 * #3643 (`INV-PAY-108`, ORCHESTRATOR DECISION 3 on the thread): a later PAID
 * invoice event for a payment whose cancel raised a part-payment review.
 *
 * The review is the treasurer's instruction to settle, in Xero, the cash
 * recorded against the invoice when the booking was cancelled as unpaid. When
 * the invoice later reports PAID - because the treasurer cleared the rest with
 * a credit note, as the review tells them to, or because more cash arrived -
 * the inbound sync's late-cash arms would otherwise size a hand-back (an
 * organisation's booking) or mint account credit (a member's) from the
 * invoice's whole cash, which includes the reviewed part payment: the same
 * money handed back twice.
 *
 * Sizing "only the cash beyond the review" was tried and rejected: it assumes
 * the reviewed payment is still on the invoice, and the review tells the
 * treasurer to refund it or apply it, which usually takes it off. So while a
 * review exists, OPEN or DISMISSED, both arms size nothing and mint nothing.
 * This module writes the fact onto the review instead, in the arm's own
 * transaction: when the sync learned the invoice was paid, and the invoice's
 * cash in cents. A DISMISSED review is put back on the queue; an OPEN one stays
 * open. The email the caller sends is best-effort; this note is the record.
 *
 * ONCE PER PAYMENT. The note is written while it is empty, and again when a
 * later event reads the invoice's cash in full and it holds money the note does
 * not cover: more than the note says (ALP-1117: a second transfer), or a payment
 * the review has never listed, whatever the total (ALP-1136: one taken off in
 * Xero and another put on). A review noted before those payments were recorded
 * lists none, so there any other total counts. The review then carries the new
 * total and goes back on the queue if it was closed. A replayed or re-polled
 * event, or a payment only taken off, brings nothing new, so it adds nothing.
 *
 * NEVER LOST TO A DISMISSAL (ALP-1117). The arm holds `pg_advisory_xact_lock(1)`,
 * and an officer's dismissal of a review and their reopen of one both take it
 * first (`manual-refund-task-resolution.ts`, `manual-refund-task-reopen.ts`), so
 * they cannot commit between this read and this write. A server running the code
 * before ALP-1117 dismisses without it. So the update names the status and the
 * note it read, and one that matches nothing reads the review again and decides
 * again; it never answers that the cash was routed while no row says so.
 *
 * The review is found by its marker (`partPaymentReviewPaymentId`), never by
 * `paymentId`, which a review leaves NULL on purpose (migration
 * 20261014010000).
 */
import { ManualRefundTaskStatus, type Prisma } from "@prisma/client";

import { bookingOwner } from "@/lib/booking-owner";
import { recordManualRefundTaskReopenAudit } from "@/lib/manual-refund-task-reopen-audit";
import type { InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

export type PartPaymentReviewRouting =
  | { routed: false }
  | {
      routed: true;
      taskId: string;
      /** A DISMISSED review was put back on the queue by this event. */
      reopened: boolean;
      /** This event wrote the note, or brought cash it did not cover; false on a replay. */
      noted: boolean;
    };

/** Reads of the review before the settle gives up: nothing was written, and a stored event is retried. */
const NOTE_ATTEMPTS = 3;

type LateCashEvent = {
  paymentId: string;
  /** The invoice this PAID event is for, for the audit entry. */
  eventInvoiceId: string;
  /** The invoice's cash at this read, as the arm quantified it, whether Xero gave all of it, and the payments it lists. */
  cash: Pick<InvoiceCash, "knownCents" | "complete" | "listedIds">;
};

/** Whether a full reading holds cash the review's note does not cover. */
function bringsNewCash(review: { partPaymentReviewXeroPaidCents: number | null; lateCashXeroPaymentIds: string[] }, cash: LateCashEvent["cash"]): boolean {
  const notedCents = review.partPaymentReviewXeroPaidCents ?? 0;
  if (!cash.complete) return false;
  if (cash.knownCents > notedCents) return true;
  if (review.lateCashXeroPaymentIds.length === 0) return cash.knownCents !== notedCents;
  return cash.listedIds?.some((id) => !review.lateCashXeroPaymentIds.includes(id)) ?? false;
}

export async function routeLateCashToPartPaymentReview(tx: Prisma.TransactionClient, input: LateCashEvent): Promise<PartPaymentReviewRouting> {
  for (let attempt = 1; attempt <= NOTE_ATTEMPTS; attempt += 1) {
    const routing = await noteLateCashOnReview(tx, input);
    if (routing !== "changed") return routing;
  }
  throw new Error(`The part-payment review for payment ${input.paymentId} kept changing while its invoice's cash was being noted; nothing was written; a stored event is retried`);
}

/** One read and one guarded write. `changed`: the review moved in between, so nothing was written. */
async function noteLateCashOnReview(tx: Prisma.TransactionClient, input: LateCashEvent): Promise<PartPaymentReviewRouting | "changed"> {
  const cashCents = input.cash.knownCents;
  const review = await tx.manualRefundTask.findUnique({
    where: { partPaymentReviewPaymentId: input.paymentId },
    select: {
      id: true,
      bookingId: true,
      kind: true,
      amountCents: true,
      raisedAmountCents: true,
      status: true,
      completedAt: true,
      completedByMemberId: true,
      note: true,
      partPaymentReviewXeroPaidAt: true,
      partPaymentReviewXeroPaidCents: true,
      lateCashXeroPaymentIds: true,
      booking: { select: { memberId: true } },
    },
  });
  if (!review) return { routed: false };
  const alreadyNoted = review.partPaymentReviewXeroPaidAt !== null;
  if (alreadyNoted && !bringsNewCash(review, input.cash)) {
    return { routed: true, taskId: review.id, reopened: false, noted: false };
  }

  const note = {
    partPaymentReviewXeroPaidAt: new Date(),
    partPaymentReviewXeroPaidCents: cashCents,
    // Every payment ever noted, so one that comes and goes is noted once. Only a full reading's list is all of them.
    lateCashXeroPaymentIds: [...new Set([...review.lateCashXeroPaymentIds, ...((input.cash.complete && input.cash.listedIds) || [])])],
  };
  const reopen = review.status === ManualRefundTaskStatus.DISMISSED;
  // The dismissing officer's own note is left as they wrote it; the reopen's
  // reason goes in the audit entry, as on the officer's reopen.
  const claimed = await tx.manualRefundTask.updateMany({
    where: {
      id: review.id,
      status: review.status,
      partPaymentReviewXeroPaidAt: review.partPaymentReviewXeroPaidAt,
    },
    data: reopen
      ? {
          ...note,
          status: ManualRefundTaskStatus.OPEN,
          completedAt: null,
          completedByMemberId: null,
        }
      : note,
  });
  if (claimed.count === 0) return "changed";
  if (reopen) {
    await recordManualRefundTaskReopenAudit({
      task: review,
      subjectMemberId: bookingOwner(review.booking).memberId,
      actingMemberId: null,
      summary: "Part-payment review put back on the queue: Xero reported the invoice paid",
      details:
        "Xero reported this cancelled booking's invoice as paid while a part-payment review existed, so nothing was credited or handed back automatically; the review carries the date and the invoice's cash.",
      extraMetadata: {
        partPaymentReviewPaymentId: input.paymentId,
        xeroInvoiceId: input.eventInvoiceId,
        xeroPaidCents: cashCents,
      },
      store: tx,
    });
  }
  return { routed: true, taskId: review.id, reopened: reopen, noted: true };
}
