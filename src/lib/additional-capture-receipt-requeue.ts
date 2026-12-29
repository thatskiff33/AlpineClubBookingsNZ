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
 * already waits for an invoice on its way.
 *
 * ONCE PER CAPTURE STILL. The same row runs again, and only one that never
 * stored a decision, which is written before any Xero call. One an officer
 * marked resolved or non-replayable is theirs and stays as it is.
 *
 * NO KEY OF ITS OWN and no Xero call. The enqueue holds the gap's changes' keys;
 * {@link refusedReceiptWaitsForNewGapInvoice} takes the same ones, so whichever
 * of the refusal and the queue commits second sees the other.
 */
import type { Prisma } from "@prisma/client";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { readAdditionalCaptureReceiptPayload, XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE } from "@/lib/additional-capture-receipt-payload";
import { MAY_RUN_AGAIN } from "@/lib/xero-operation-resolution";
import { returnOutboxRowToPending, UNCLAIMED } from "@/lib/xero-outbox-pending-request";
import { findPrimaryInvoiceGapInvoice, readPrimaryInvoiceFeeAtLink, readPrimaryInvoiceGapBilling } from "@/lib/xero-primary-invoice-gap-anchors";

/** The refusals that end once the gap's own invoice is queued. */
export const REFUSED_FOR_WANT_OF_GAP_INVOICE = ["gap-review-task", "gap-invoice-not-in-xero"] as const;

const REFUSED_RECEIPT = {
  queueType: XERO_OUTBOX_ADDITIONAL_CAPTURE_RECEIPT_TYPE,
  status: "FAILED",
  ...MAY_RUN_AGAIN,
  OR: REFUSED_FOR_WANT_OF_GAP_INVOICE.map((reason) => ({ responsePayload: { path: ["refused"], equals: reason } })),
} satisfies Prisma.XeroSyncOperationWhereInput;

/** Puts the booking's receipts refused for want of the gap's invoice back to PENDING. `tx` holds the gap's changes' keys. Answers how many. */
export async function returnReceiptsWaitingForGapInvoice(tx: Prisma.TransactionClient, input: { bookingId: string; operationId?: string }): Promise<number> {
  const refused = await tx.xeroSyncOperation.findMany({
    where: { ...REFUSED_RECEIPT, requestPayload: { path: ["bookingId"], equals: input.bookingId }, ...(input.operationId ? { id: input.operationId } : {}) },
    orderBy: { id: "asc" },
    select: { id: true, requestPayload: true },
  });
  let returned = 0;
  for (const row of refused) {
    const queued = readAdditionalCaptureReceiptPayload(row.requestPayload);
    if (!queued || queued.plan) continue;
    const written = await returnOutboxRowToPending({ operationId: row.id, where: REFUSED_RECEIPT, data: UNCLAIMED, request: { keep: true }, store: tx });
    if (written.outcome === "pending") returned += 1;
  }
  return returned;
}

/**
 * THE OTHER ORDER: the app queued the gap's invoice after this receipt looked
 * for it and before its refusal was written, so nothing put the receipt back.
 * Asked once the refusal stands, under the gap's changes' keys. `decidedBeside`
 * is the gap invoice the refusal was about, if any: the same one again changes
 * nothing, so a receipt cannot go round for ever. True where the receipt waits
 * for a new invoice now, and no officer is told.
 */
export async function refusedReceiptWaitsForNewGapInvoice(input: { operationId: string; bookingId: string; primaryInvoiceId: string; decidedBeside: string | null }): Promise<boolean> {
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
      const invoice = (await findPrimaryInvoiceGapInvoice(bookingId, figures, tx))?.operation;
      if (!invoice || invoice.id === decidedBeside || invoice.status === "FAILED") return false;
      await returnReceiptsWaitingForGapInvoice(tx, { bookingId, operationId });
      const now = await tx.xeroSyncOperation.findUnique({ where: { id: operationId }, select: { status: true } });
      return now?.status !== "FAILED";
    });
  } catch (err) {
    logger.error({ err, operationId, bookingId }, "Could not check whether a refused card receipt's invoice has since been queued; it stays refused (ALP-1257)");
    return false;
  }
}
