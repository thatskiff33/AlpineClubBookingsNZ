import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import {
  readXeroInvoiceEmailInstruction,
  XERO_INVOICE_EMAIL_ASKED_BY_EDIT,
  xeroInvoiceEmailIsAskedByEdit,
  xeroInvoiceEmailIsWithheldAtCreation,
  type XeroInvoiceEmailInstruction,
} from "@/lib/xero-invoice-email-instruction";

/**
 * #5552 (`INV-PAY-163`): `enqueueXeroBookingInvoiceOperation` calls this
 * where it reuses a waiting create, with its caller's instruction. A booking
 * edit that asked the member itself, net of credit, can reuse a primary-invoice
 * create queued before it - by the missing-invoices or repair tools while Xero
 * was down, say. Left as it was,
 * that create would raise the invoice at the edited booking's whole worth and
 * Xero would email it before the allocation operation put the credit against
 * it: a second, larger amount due than the one the booking-changed email asked
 * for. So the waiting create takes the edit's `ASKED_BY_EDIT`, as a fresh one
 * would have.
 *
 * The one write of the instruction after enqueue, and safe where the rule
 * against one is about: the instruction has its own column, which no handler's
 * payload rewrite touches, and the worker reads it only after it claims the
 * row. A create returned to `PENDING` for a retry takes it too, which can only
 * withhold an email, never send one.
 * The update is a compare-and-set on the row still `PENDING` with the
 * instruction read here, so it and the worker's claim (`status: "PENDING"`
 * too) exclude each other: either the create runs unemailed, or it was claimed
 * first and is already in flight, which this cannot reach and only logs. A
 * create withheld at creation is left alone: Xero sends it nothing already,
 * and its withheld row is the officer's record.
 */
export async function markWaitingBookingInvoiceAskedByEdit(
  bookingId: string,
  waiting: { id: string; status: string; invoiceEmailDelivery: string | null },
  asked: XeroInvoiceEmailInstruction | null,
) {
  if (!xeroInvoiceEmailIsAskedByEdit(asked)) return;
  const recorded = readXeroInvoiceEmailInstruction(waiting.invoiceEmailDelivery);
  if (xeroInvoiceEmailIsAskedByEdit(recorded) || xeroInvoiceEmailIsWithheldAtCreation(recorded)) return;
  const marked = waiting.status === "PENDING"
    ? await prisma.xeroSyncOperation.updateMany({
        where: { id: waiting.id, status: "PENDING", invoiceEmailDelivery: waiting.invoiceEmailDelivery },
        data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
      })
    : { count: 0 };
  if (marked.count === 0) {
    logger.warn(
      { bookingId, operationId: waiting.id },
      "A booking edit asked the member itself, but the primary Xero invoice create it reuses was already running; Xero may email that invoice before the applied credit is allocated (#5552)",
    );
  }
}
