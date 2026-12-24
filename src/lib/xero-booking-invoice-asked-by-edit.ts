import type { Prisma } from "@prisma/client";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import {
  readXeroInvoiceEmailInstruction,
  XERO_INVOICE_EMAIL_ASKED_BY_EDIT,
  XERO_INVOICE_EMAIL_WITHHELD_AT_CREATION,
  xeroInvoiceEmailIsAskedByEdit,
  type XeroInvoiceEmailInstruction,
} from "@/lib/xero-invoice-email-instruction";

type LiveCreate = { id: string; status: string; invoiceEmailDelivery: string | null };

/** The instructions that already have Xero email nothing, so an edit's ask adds nothing to them. */
const XERO_EMAILS_NOTHING: readonly XeroInvoiceEmailInstruction[] = [
  XERO_INVOICE_EMAIL_ASKED_BY_EDIT,
  XERO_INVOICE_EMAIL_WITHHELD_AT_CREATION,
];

function xeroEmailsNothingOn(instruction: XeroInvoiceEmailInstruction | null): boolean {
  return instruction !== null && XERO_EMAILS_NOTHING.includes(instruction);
}

/** Every status a create can still run from: waiting, running, or failed and open to an officer's Retry. */
const CAN_STILL_RUN = ["PENDING", "RUNNING", "FAILED"];

/**
 * This booking's primary invoice creates that Xero would still email: anything
 * recorded but {@link XERO_EMAILS_NOTHING}, by the reader's rule, an
 * unrecognised value and null included.
 */
function createsXeroWouldEmail(bookingId: string, paymentId: string) {
  return {
    correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: paymentId,
    OR: [{ invoiceEmailDelivery: null }, { invoiceEmailDelivery: { notIn: [...XERO_EMAILS_NOTHING] } }],
  } satisfies Prisma.XeroSyncOperationWhereInput;
}

/**
 * #5552 (`INV-PAY-163`): `enqueueXeroBookingInvoiceOperation` calls this with
 * its caller's instruction and the live create it found, if any. A booking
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
 * With `markCreateAnEditOvertook`, the only write of the instruction after
 * enqueue, and safe where the rule
 * against one is about: the instruction has its own column, which no handler's
 * payload rewrite and no claim or outcome write touches, so a mark made while a
 * run is under way outlives that run's failure. A run reads it after it claims
 * the row, and again before it decides the email. The mark can only withhold an
 * email, never send one. A create withheld at creation is left alone: Xero
 * sends it nothing already, and its withheld row is the officer's record.
 *
 * Called again once the edit's insert has answered (#5603): one that lost to
 * another caller's create, or to an officer's Retry, is given that row, without
 * the edit's instruction; and a create the first marking was too early for can
 * have been claimed by a Retry behind the edit's own. So a live row an edit has
 * marked never stands for the others.
 *
 * With a live create the edit goes on to queue its credit allocation, which a
 * failure here must not stop, so it is logged. With none nothing is queued yet,
 * and it is thrown: the edit queues neither, and mints no create beside an
 * unmarked failed one.
 */
export async function markBookingInvoiceCreatesAskedByEdit(
  bookingId: string,
  paymentId: string,
  live: LiveCreate | null,
  asked: XeroInvoiceEmailInstruction | null,
) {
  if (!xeroInvoiceEmailIsAskedByEdit(asked)) return;
  try {
    await markFailedCreates(bookingId, paymentId);
    if (live && (await markWaitingCreate(live))) return;
    await markCreatesThatCanRun(bookingId, paymentId, live);
  } catch (error) {
    if (!live) throw error;
    logMarkingFailed(error, bookingId, live);
  }
}

/**
 * A create inserted for a caller with no instruction of its own (#5603), on the
 * one it inherited before the insert. A booking edit can have queued its own
 * create in between, and that one failed, so this row holds an instruction from
 * before the edit, and the edit's markings were too early for it. One create may
 * be active per invoice, so the edit's had ended when this one was inserted, and
 * reading the inherited instruction again sees it. The create is queued by now,
 * so a failure is logged, never thrown.
 */
export async function markCreateAnEditOvertook(
  bookingId: string,
  paymentId: string,
  inserted: LiveCreate,
  readInheritedAgain: () => Promise<XeroInvoiceEmailInstruction | null>,
) {
  if (xeroEmailsNothingOn(readXeroInvoiceEmailInstruction(inserted.invoiceEmailDelivery))) return;
  try {
    if (!xeroInvoiceEmailIsAskedByEdit(await readInheritedAgain())) return;
    const marked = await prisma.xeroSyncOperation.updateMany({
      where: { ...createsXeroWouldEmail(bookingId, paymentId), id: inserted.id, status: { in: CAN_STILL_RUN } },
      data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
    });
    logger.info(
      { bookingId, operationId: inserted.id, creates: marked.count },
      "A booking edit asked the member itself while this primary Xero invoice create was being queued, so the create takes the edit's instruction (#5603)",
    );
  } catch (error) {
    logMarkingFailed(error, bookingId, inserted);
  }
}

/** Says what the officer should look at: the row as it was read, and the member's possible second, larger ask. */
function logMarkingFailed(error: unknown, bookingId: string, create: LiveCreate) {
  logger.error(
    {
      err: error,
      bookingId,
      operationId: create.id,
      status: create.status,
      invoiceEmailDelivery: create.invoiceEmailDelivery,
    },
    "Could not check for, or record, a booking edit's own ask on this booking's primary Xero invoice create, so Xero may email the invoice before the applied credit is allocated. Check in Xero whether it emailed this invoice; if it did and an edit asked the member too, tell the member the net amount (#5603)",
  );
}

/**
 * The failed creates. An officer's Retry claims one from `FAILED` and runs it
 * on its own instruction (`runWithClaimedOriginal`), whatever a newer create
 * for the booking records. Every one is marked, not only the latest: each can
 * be retried. One statement guarded on `FAILED`, so it and that claim exclude
 * each other: the retry runs unemailed, or it claimed first and
 * `markCreatesThatCanRun` meets it running.
 */
async function markFailedCreates(bookingId: string, paymentId: string) {
  const marked = await prisma.xeroSyncOperation.updateMany({
    where: { ...createsXeroWouldEmail(bookingId, paymentId), status: "FAILED" },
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
 * The waiting create the edit reuses, unless Xero emails nothing on it already.
 * A compare-and-set on the row still `PENDING` with the instruction read here,
 * so it and the worker's claim (guarded on `PENDING` too) exclude each other. A
 * create returned to `PENDING` for a retry takes it too. Answers whether it
 * marked.
 */
async function markWaitingCreate(live: LiveCreate): Promise<boolean> {
  if (live.status !== "PENDING" || xeroEmailsNothingOn(readXeroInvoiceEmailInstruction(live.invoiceEmailDelivery))) return false;
  const marked = await prisma.xeroSyncOperation.updateMany({
    where: { id: live.id, status: "PENDING", invoiceEmailDelivery: live.invoiceEmailDelivery },
    data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
  });
  return marked.count > 0;
}

/**
 * A create that is running, or was claimed since it was read, marked where it
 * runs (#5603). By the invoice's key, not the row read: an officer's Retry can
 * have claimed another of its failed creates meanwhile. One statement over
 * every status a create can still run from: a run that fails, or gives its row
 * back, while this waits on the row is re-checked as that write left it, so the
 * mark lands either way. It writes the instruction alone, never the status or
 * claim, so the run's own outcome write is unaffected.
 */
async function markCreatesThatCanRun(bookingId: string, paymentId: string, live: LiveCreate | null) {
  const marked = await prisma.xeroSyncOperation.updateMany({
    where: { ...createsXeroWouldEmail(bookingId, paymentId), status: { in: CAN_STILL_RUN } },
    data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
  });
  const read = { bookingId, operationId: live?.id, statusRead: live?.status };
  if (marked.count > 0) {
    logger.info(
      { ...read, creates: marked.count },
      "A booking edit asked the member itself while this booking's primary Xero invoice create was under way, so a retry of it will not have Xero email the invoice, nor will that run unless it has already (#5603)",
    );
  } else if (live && !xeroEmailsNothingOn(readXeroInvoiceEmailInstruction(live.invoiceEmailDelivery))) {
    logger.warn(
      read,
      "A booking edit asked the member itself, but the primary Xero invoice create it reuses was not there to mark: it finished, or was marked or failed, after it was read. If it finished, Xero may have emailed that invoice before the applied credit is allocated (#5552)",
    );
  }
}

/**
 * Whether a booking edit has asked the member for this invoice itself, asked by
 * the create as it decides on Xero's email, and again just before the send
 * (#5603). `readAtStart` is what the
 * run read before its first provider call; an edit since then has marked the
 * row (`markCreatesThatCanRun`), so an instruction that would still send is read
 * again. It can only withhold. The invoice exists by now and is not linked yet, so a
 * read that fails must not throw: the run goes on what it read at the start, and
 * so has Xero email the member, who would otherwise not learn what they owe.
 */
export async function bookingEditAskedForInvoice(
  operationId: string | null,
  readAtStart: XeroInvoiceEmailInstruction | null,
): Promise<boolean> {
  if (!operationId || xeroEmailsNothingOn(readAtStart)) {
    return xeroInvoiceEmailIsAskedByEdit(readAtStart);
  }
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
