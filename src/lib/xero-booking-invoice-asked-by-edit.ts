import type { Prisma } from "@prisma/client";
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

type LiveCreate = { id: string; status: string; invoiceEmailDelivery: string | null };

/** Whether this instruction already has Xero email nothing, so an edit's ask adds nothing to it. */
function xeroEmailsNothing(instruction: XeroInvoiceEmailInstruction | null): boolean {
  return xeroInvoiceEmailIsAskedByEdit(instruction) || xeroInvoiceEmailIsWithheldAtCreation(instruction);
}

/**
 * {@link xeroEmailsNothing}'s opposite in SQL, by the reader's rule: anything
 * but those two instructions, an unrecognised value and null included.
 */
const XERO_WOULD_EMAIL_IT = {
  OR: [
    { invoiceEmailDelivery: null },
    { invoiceEmailDelivery: { notIn: [XERO_INVOICE_EMAIL_ASKED_BY_EDIT, XERO_INVOICE_EMAIL_WITHHELD_AT_CREATION] } },
  ],
} satisfies Prisma.XeroSyncOperationWhereInput;

/**
 * #5552 (`INV-PAY-163`): `enqueueXeroBookingInvoiceOperation` calls this with
 * its caller's instruction and the live create it reuses, if any. A booking
 * edit that asked the member itself, net of credit, can meet a primary-invoice
 * create queued before it - by the missing-invoices or repair tools while Xero
 * was down, say. Left as it was, that create would raise the invoice at the
 * edited booking's whole worth and Xero would email it before the allocation
 * operation put the credit against it: a second, larger amount due than the one
 * the booking-changed email asked for. So every earlier create that can still
 * run takes the edit's `ASKED_BY_EDIT`, as a fresh one would have: the live one
 * the edit reuses, waiting or already running (#5603), and each `FAILED` one an
 * officer can still Retry.
 *
 * The one write of the instruction after enqueue, and safe where the rule
 * against one is about: the instruction has its own column, which no handler's
 * payload rewrite and no claim or outcome write touches, so a mark made while a
 * run is under way outlives that run's failure. A run reads it after it claims
 * the row, and again before it decides the email. The mark can only withhold an
 * email, never send one. A create withheld at creation is left alone: Xero
 * sends it nothing already, and its withheld row is the officer's record.
 */
export async function markBookingInvoiceCreatesAskedByEdit(
  bookingId: string,
  paymentId: string,
  live: LiveCreate | null,
  asked: XeroInvoiceEmailInstruction | null,
) {
  if (!xeroInvoiceEmailIsAskedByEdit(asked)) return;
  if (live) await markLiveCreate(bookingId, live);
  await markFailedCreates(bookingId, paymentId);
}

/**
 * The failed creates. An officer's Retry claims one from `FAILED` and runs it
 * on its own instruction (`runWithClaimedOriginal`), whatever a newer create
 * for the booking records. Every one is marked, not only the latest: each can
 * be retried. One statement guarded on `FAILED`, so it and that claim exclude
 * each other: the retry runs unemailed, or it claimed first and is the live
 * create the enqueue finds, or is given when its own insert loses to it.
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
      ...XERO_WOULD_EMAIL_IT,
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
 * The live create the edit reuses. Read `PENDING`, it takes a compare-and-set
 * on that status with the instruction read here, so it and the worker's claim
 * (guarded on `PENDING` too) exclude each other. A create returned to `PENDING`
 * for a retry takes it too.
 *
 * Read `RUNNING`, or claimed since, it is marked where it runs (#5603). One
 * statement over every status it can still run from: a run that fails, or gives
 * its row back, while this waits on the row is re-checked as that write left
 * it, so the mark lands either way. It writes the instruction alone, never the
 * status or claim, so the run's own outcome write is unaffected. A miss means
 * the create finished, or was marked by another edit.
 */
async function markLiveCreate(bookingId: string, live: LiveCreate) {
  if (xeroEmailsNothing(readXeroInvoiceEmailInstruction(live.invoiceEmailDelivery))) return;
  const data = { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT };
  if (live.status === "PENDING") {
    const unclaimed = await prisma.xeroSyncOperation.updateMany({
      where: { id: live.id, status: "PENDING", invoiceEmailDelivery: live.invoiceEmailDelivery },
      data,
    });
    if (unclaimed.count > 0) return;
  }
  const running = await prisma.xeroSyncOperation.updateMany({
    where: { id: live.id, status: { in: ["PENDING", "RUNNING", "FAILED"] }, ...XERO_WOULD_EMAIL_IT },
    data,
  });
  if (running.count > 0) {
    logger.info(
      { bookingId, operationId: live.id, statusRead: live.status },
      "A booking edit asked the member itself while this booking's primary Xero invoice create was running, so a retry of it will not have Xero email the invoice, nor will that run unless it has already (#5603)",
    );
    return;
  }
  logger.warn(
    { bookingId, operationId: live.id, statusRead: live.status },
    "A booking edit asked the member itself, but the primary Xero invoice create it reuses could not be marked: it finished, or was given another instruction, after it was read. If it finished, Xero may have emailed that invoice before the applied credit is allocated (#5552)",
  );
}

/**
 * Whether a booking edit has asked the member for this invoice itself, asked by
 * the create as it decides on Xero's email (#5603). `readAtStart` is what the
 * run read before its first provider call; an edit since then has marked the
 * row (`markLiveCreate`), so an instruction that would still send is read again.
 * It can only withhold. The invoice exists by now and is not linked yet, so a
 * read that fails must not throw: the run goes on what it read at the start.
 */
export async function bookingEditAskedForInvoice(
  operationId: string | null,
  readAtStart: XeroInvoiceEmailInstruction | null,
): Promise<boolean> {
  if (!operationId || xeroEmailsNothing(readAtStart)) return xeroInvoiceEmailIsAskedByEdit(readAtStart);
  try {
    const row = await prisma.xeroSyncOperation.findUnique({
      where: { id: operationId },
      select: { invoiceEmailDelivery: true },
    });
    return xeroInvoiceEmailIsAskedByEdit(readXeroInvoiceEmailInstruction(row?.invoiceEmailDelivery));
  } catch (error) {
    logger.warn(
      { err: error, operationId },
      "Could not re-read a primary Xero invoice create's email instruction before deciding its email; going on the one read when the run started (#5603)",
    );
    return false;
  }
}
