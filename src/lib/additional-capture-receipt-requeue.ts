/**
 * ALP-1257 (`INV-PAY-136`, `INV-PAY-139`): A CARD RECEIPT REFUSED FOR WANT OF THE
 * GAP'S INVOICE GOES BACK TO WAIT FOR IT, once the app queues that invoice.
 *
 * A receipt that finds the booking's shortfall with a treasurer
 * (`gap-review-task`), or its invoice not in Xero (`gap-invoice-not-in-xero`),
 * is refused. The app may queue that invoice later, unpaid: a capture with a
 * receipt is recorded by its receipt only. Left refused, Xero would show the
 * member owing money the club holds, with nobody told. So the transaction that
 * queues the invoice puts such receipts back to PENDING, where the worker
 * already waits for an invoice on its way. One refused beside its own change's
 * invoice goes back too, since the new one may take it; if not, it is refused
 * once more, with its alert.
 *
 * ALP-1328 (`INV-PAY-191`): the same invoice may instead arrive on the very
 * operation the receipt was refused beside, when it failed and an officer's
 * Retry sent it. Nothing is queued then, so the sender puts back what waited for
 * it ({@link returnReceiptsOnceGapInvoiceIsInXero}).
 *
 * ONCE PER CAPTURE STILL. The same row runs again, and only one that never
 * stored a decision, which is written before any Xero call. One an officer
 * marked resolved or non-replayable is theirs and stays as it is.
 *
 * NO KEY OF ITS OWN and no Xero call. The enqueue holds the gap's changes' keys;
 * {@link refusedReceiptWaitsForNewGapInvoice} and the sender's return take the
 * same ones, so whichever of the refusal and the queue, or the refusal and the
 * return, commits second sees the other.
 */
import type { Prisma } from "@prisma/client";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { readAdditionalCaptureReceiptPayload, XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { asRecord } from "@/lib/xero-json";
import { MAY_RUN_AGAIN } from "@/lib/xero-operation-resolution";
import { returnOutboxRowToPending, UNCLAIMED } from "@/lib/xero-outbox-pending-request";
import { findPrimaryInvoiceGapInvoice, readPrimaryInvoiceFeeAtLink, readPrimaryInvoiceGapBilling } from "@/lib/xero-primary-invoice-gap-anchors";

/** The refusals that end once the gap's own invoice is queued. */
const REFUSED_FOR_WANT_OF_GAP_INVOICE = ["gap-review-task", "gap-invoice-not-in-xero"] as const;

const REFUSED_RECEIPT = {
  queueType: XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
  status: "FAILED",
  ...MAY_RUN_AGAIN,
  OR: REFUSED_FOR_WANT_OF_GAP_INVOICE.map((reason) => ({ responsePayload: { path: ["refused"], equals: reason } })),
} satisfies Prisma.XeroSyncOperationWhereInput;

/**
 * Puts the booking's receipts refused for want of the gap's invoice back to
 * PENDING. `tx` holds the gap's changes' keys. Answers how many. `arrivedOn`:
 * the gap's operation whose invoice is now in Xero, where nothing was queued; a
 * receipt refused for another missing invoice is then left, since that one is
 * still missing and it would only be refused, and an officer told, again.
 */
export async function returnReceiptsWaitingForGapInvoice(tx: Prisma.TransactionClient, { bookingId, arrivedOn }: { bookingId: string; arrivedOn?: string }): Promise<number> {
  const refused = await tx.xeroSyncOperation.findMany({
    where: { ...REFUSED_RECEIPT, requestPayload: { path: ["bookingId"], equals: bookingId } },
    orderBy: { id: "asc" },
    select: { id: true, requestPayload: true, responsePayload: true },
  });
  let returned = 0;
  for (const row of refused) {
    if (readAdditionalCaptureReceiptPayload(row.requestPayload)?.plan) continue;
    const missing = asRecord(row.responsePayload)?.supplementaryOperationId;
    if (arrivedOn && typeof missing === "string" && missing !== arrivedOn) continue;
    const written = await returnOutboxRowToPending({ operationId: row.id, where: REFUSED_RECEIPT, data: UNCLAIMED, request: { keep: true }, store: tx });
    if (written.outcome === "pending") returned += 1;
  }
  return returned;
}

/**
 * THE OTHER ORDER: the app queued the gap's invoice after this receipt looked
 * for it and before its refusal was written, so nothing put the receipt back.
 * Asked once the refusal stands, under the gap's changes' keys. `decidedBeside`
 * is the gap invoice the refusal was about, if any, and whether it was in Xero
 * then: the same one again changes nothing, so a receipt cannot go round for
 * ever, unless it has reached Xero since (ALP-1328). True where the receipt goes
 * back now, and no officer is told.
 */
export async function refusedReceiptWaitsForNewGapInvoice(input: { operationId: string; bookingId: string; primaryInvoiceId: string; decidedBeside: { operationId: string; inXero: boolean } | null }): Promise<boolean> {
  const { operationId, bookingId, primaryInvoiceId, decidedBeside } = input;
  try {
    const figures = await readPrimaryInvoiceFeeAtLink(bookingId, primaryInvoiceId);
    if (!figures) return false;
    const { anchorIds } = await readPrimaryInvoiceGapBilling(bookingId, figures);
    if (anchorIds.length === 0) return false;
    // Imported here: the enqueue puts receipts back too.
    const { lockSupplementaryInvoiceAnchors } = await import("@/lib/xero-supplementary-invoice-enqueue");
    return await prisma.$transaction(async (tx) => {
      await lockSupplementaryInvoiceAnchors(tx, { bookingId, billedChangeIds: anchorIds, mayRecordUnnamedCapture: false });
      const found = await findPrimaryInvoiceGapInvoice(bookingId, figures, tx);
      if (!found?.operation) return false;
      const same = found.operation.id === decidedBeside?.operationId;
      if (same && (decidedBeside.inXero || !gapInvoiceArrived(found))) return false;
      await returnReceiptsWaitingForGapInvoice(tx, { bookingId, ...(same ? { arrivedOn: found.operation.id } : {}) });
      const now = await tx.xeroSyncOperation.findUnique({ where: { id: operationId }, select: { status: true } });
      return now?.status !== "FAILED";
    });
  } catch (err) {
    logger.error({ err, operationId, bookingId }, "Could not check whether a refused card receipt's invoice has since been queued; it stays refused (ALP-1257)");
    return false;
  }
}

/** The gap's invoice is in Xero on its own operation, or that operation's Retry, and no officer answered it by hand. */
const gapInvoiceArrived = (gap: Awaited<ReturnType<typeof findPrimaryInvoiceGapInvoice>>): boolean =>
  Boolean(gap?.link?.active && gap.operation && !gap.operation.manuallyResolvedAt);

/**
 * ALP-1328 (`INV-PAY-191`): once a supplementary invoice of the booking has been
 * sent, first time or on an officer's Retry, and its link stored: if the gap's
 * invoice is now in Xero, the receipts refused for want of it go back to
 * PENDING. Asked after the send completes, never at the Retry's claim, when the
 * invoice may still fail. Its own short transaction, holding only the gap's
 * changes' keys. Answers how many went back.
 */
export async function returnReceiptsOnceGapInvoiceIsInXero({ bookingId }: { bookingId: string }): Promise<number> {
  const refused = await prisma.xeroSyncOperation.count({ where: { ...REFUSED_RECEIPT, requestPayload: { path: ["bookingId"], equals: bookingId } } });
  if (refused === 0) return 0;
  const payment = await prisma.payment.findUnique({ where: { bookingId }, select: { xeroInvoiceId: true } });
  if (!payment?.xeroInvoiceId) return 0;
  const figures = await readPrimaryInvoiceFeeAtLink(bookingId, payment.xeroInvoiceId);
  if (!figures) return 0;
  const { anchorIds } = await readPrimaryInvoiceGapBilling(bookingId, figures);
  if (anchorIds.length === 0) return 0;
  // Imported here: the enqueue puts receipts back too.
  const { lockSupplementaryInvoiceAnchors } = await import("@/lib/xero-supplementary-invoice-enqueue");
  return prisma.$transaction(async (tx) => {
    await lockSupplementaryInvoiceAnchors(tx, { bookingId, billedChangeIds: anchorIds, mayRecordUnnamedCapture: false });
    const gap = await findPrimaryInvoiceGapInvoice(bookingId, figures, tx);
    if (!gap?.operation || !gapInvoiceArrived(gap)) return 0;
    return returnReceiptsWaitingForGapInvoice(tx, { bookingId, arrivedOn: gap.operation.id });
  });
}
