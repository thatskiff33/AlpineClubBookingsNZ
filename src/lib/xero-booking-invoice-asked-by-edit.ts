import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import {
  readXeroInvoiceEmailInstruction,
  XERO_INVOICE_EMAIL_ASKED_BY_EDIT,
  XERO_INVOICE_EMAIL_WITHHELD_AT_CREATION,
  xeroInvoiceEmailIsAskedByEdit,
  xeroInvoiceEmailIsWithheldAtCreation,
  type XeroInvoiceEmailInstruction,
} from "@/lib/xero-invoice-email-instruction";

type WaitingCreate = { id: string; status: string; invoiceEmailDelivery: string | null };

/**
 * #5552 (`INV-PAY-163`): `enqueueXeroBookingInvoiceOperation` calls this with
 * its caller's instruction and the waiting create it found, if any. A booking
 * edit that asked the member itself, net of credit, can meet a primary-invoice
 * create queued before it - by the missing-invoices or repair tools while Xero
 * was down, say. Left as it was, that create would raise the invoice at the
 * edited booking's whole worth and Xero would email it before the allocation
 * operation put the credit against it: a second, larger amount due than the one
 * the booking-changed email asked for. So every earlier create that can still
 * run takes the edit's `ASKED_BY_EDIT`, as a fresh one would have: the waiting
 * one the edit reuses, and each `FAILED` one an officer can still Retry.
 *
 * The one write of the instruction after enqueue, and safe where the rule
 * against one is about: the instruction has its own column, which no handler's
 * payload rewrite touches, and a run reads it only after it claims the row. It
 * can only withhold an email, never send one. A create withheld at creation is
 * left alone: Xero sends it nothing already, and its withheld row is the
 * officer's record.
 */
export async function markBookingInvoiceCreatesAskedByEdit(
  bookingId: string,
  paymentId: string,
  waiting: WaitingCreate | null,
  asked: XeroInvoiceEmailInstruction | null,
) {
  if (!xeroInvoiceEmailIsAskedByEdit(asked)) return;
  await markFailedCreates(bookingId, paymentId);
  if (waiting) await markWaitingCreate(bookingId, waiting);
}

/**
 * The failed creates. An officer's Retry claims one from `FAILED` and runs it
 * on its own instruction (`runWithClaimedOriginal`), whatever a newer create
 * for the booking records. Every one is marked, not only the latest: each can
 * be retried. One statement guarded on `FAILED`, so it and that claim exclude
 * each other: the retry runs unemailed, or it claimed first and is in flight.
 * The filter is the reader's rule in SQL: anything but the two instructions
 * that already send nothing, an unrecognised value and null included.
 */
async function markFailedCreates(bookingId: string, paymentId: string) {
  const marked = await prisma.xeroSyncOperation.updateMany({
    where: {
      correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
      direction: "OUTBOUND",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: paymentId,
      status: "FAILED",
      OR: [
        { invoiceEmailDelivery: null },
        { invoiceEmailDelivery: { notIn: [XERO_INVOICE_EMAIL_ASKED_BY_EDIT, XERO_INVOICE_EMAIL_WITHHELD_AT_CREATION] } },
      ],
    },
    data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
  });
  if (marked.count > 0) {
    logger.info(
      { bookingId, failedCreates: marked.count },
      "A booking edit asked the member itself, so a retry of this booking's failed primary Xero invoice create will not have Xero email it (#5552)",
    );
  }
}

/**
 * The waiting create the edit reuses. A compare-and-set on the row still
 * `PENDING` with the instruction read here, so it and the worker's claim
 * (guarded on `PENDING` too) exclude each other: either the create runs
 * unemailed, or the write misses and only logs. A create returned to `PENDING`
 * for a retry takes it too.
 */
async function markWaitingCreate(bookingId: string, waiting: WaitingCreate) {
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
      { bookingId, operationId: waiting.id, statusRead: waiting.status },
      "A booking edit asked the member itself, but the primary Xero invoice create it reuses could not be marked: it was already running, or was claimed, finished or given another instruction after it was read. If it is running, Xero may email that invoice before the applied credit is allocated (#5552)",
    );
  }
}
