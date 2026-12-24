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

/**
 * Every status a create can still run from and email: waiting, running, or
 * failed and open to an officer's Retry. Not `PARTIAL`, which a Retry also
 * claims: that invoice is raised and linked, and its Retry sends no email.
 */
const CAN_STILL_RUN = ["PENDING", "RUNNING", "FAILED"];

/** Every primary invoice create of this booking, whatever its status or instruction. */
function createsOfTheInvoice(bookingId: string, paymentId: string) {
  return {
    correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: paymentId,
  } satisfies Prisma.XeroSyncOperationWhereInput;
}

/**
 * This booking's primary invoice creates that Xero would still email: anything
 * recorded but {@link XERO_EMAILS_NOTHING}, by the reader's rule, an
 * unrecognised value and null included.
 */
function createsXeroWouldEmail(bookingId: string, paymentId: string) {
  return {
    ...createsOfTheInvoice(bookingId, paymentId),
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
 * enqueue, and safe where the rule against one is about: the instruction has its
 * own column, which no handler's payload rewrite and no claim or outcome write
 * touches, so a mark made while a run is under way outlives that run's failure.
 * A run reads it after it claims the row, before it decides the email, and again
 * just before the send. The mark can only withhold an email, never send one. A
 * create withheld at creation is left alone: Xero
 * sends it nothing already, and its withheld row is the officer's record.
 *
 * Called again once the edit's insert has answered (#5603): one that lost to
 * another caller's create, or to an officer's Retry, is given that row, without
 * the edit's instruction; and a create the first marking was too early for can
 * have been claimed by a Retry behind the edit's own. So a live row an edit has
 * marked never stands for the others, the waiting one just marked included: it
 * can have failed and been given back since it was read, and another caller's
 * create have been inserted, and failed, in between.
 *
 * A failure of an earlier statement, over the failed creates or the waiting one,
 * leaves the last, which covers both, to mark them all. If that fails as well:
 * with a live create the edit goes on to queue its credit allocation, which a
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
  const failedCreatesMarked = await markFailedCreates(bookingId, paymentId).then(
    () => true,
    (error: unknown) => {
      logger.warn({ err: error, bookingId }, "Could not mark a booking's failed primary Xero invoice creates; marking every one that can still run instead (#5603)");
      return false;
    },
  );
  let reused = live;
  if (live && failedCreatesMarked) {
    const waitingCreateMarked = await markWaitingCreate(live).catch((error: unknown) => {
      logger.warn({ err: error, bookingId, operationId: live.id }, "Could not mark a booking's waiting primary Xero invoice create; marking every one that can still run instead (#5603)");
      return false;
    });
    if (waitingCreateMarked) reused = { ...live, invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT };
  }
  try {
    await markCreatesThatCanRun(bookingId, paymentId, reused);
  } catch (error) {
    if (!reused) throw error;
    logMarkingFailed(error, bookingId, reused);
  }
}

/**
 * A create inserted for any caller but an edit that asked the member itself
 * (#5603), on the instruction it was given (booking creation) or inherited before
 * the insert (the missing-invoices tool, an edit that did not ask). An edit that
 * asked can have queued its own create in between, and that one failed, so this
 * row holds an instruction from before the edit, and the edit's markings were too
 * early for it. One create may be active per invoice, so the edit's had ended
 * when this one was inserted, and a read now sees it. Where the edit instead
 * reused a create, or was handed another caller's, its ask is only a mark, which
 * may not have committed yet: the edit then marks this row itself
 * (`markCreatesThatCanRun`).
 *
 * It asks whether ANY other create records an edit's ask, not what the newest
 * one records: a create a marking missed can be newer than the edit's and would
 * hide it. The create is queued by now, so a failure is logged, never thrown.
 */
export async function markCreateAnEditOvertook(
  bookingId: string,
  paymentId: string,
  inserted: LiveCreate,
) {
  if (xeroEmailsNothingOn(readXeroInvoiceEmailInstruction(inserted.invoiceEmailDelivery))) return;
  try {
    const askedByEdit = await prisma.xeroSyncOperation.findFirst({
      where: { ...createsOfTheInvoice(bookingId, paymentId), id: { not: inserted.id }, invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
      select: { id: true },
    });
    if (!askedByEdit) return;
    const marked = await prisma.xeroSyncOperation.updateMany({
      where: { ...createsXeroWouldEmail(bookingId, paymentId), id: inserted.id, status: { in: CAN_STILL_RUN } },
      data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
    });
    const context = { bookingId, operationId: inserted.id };
    if (marked.count > 0) {
      logger.info(
        context,
        "A booking edit has asked the member itself, so this primary Xero invoice create, queued on an instruction from before it, takes the edit's instruction (#5603)",
      );
    } else {
      logger.warn(
        context,
        "A booking edit has asked the member itself, but this primary Xero invoice create, queued on an instruction from before it, was not there to mark: it was marked already, or it finished, and then Xero may have emailed that invoice before the applied credit is allocated (#5603)",
      );
    }
  } catch (error) {
    logMarkingFailed(error, bookingId, inserted);
  }
}

/**
 * Says what the officer should look at: the row as it was read, or as this
 * marking left it, and the member's possible second, larger ask. The create left
 * unmarked can be another of the invoice's, where the row named is marked
 * already, so the key they share is logged too.
 */
function logMarkingFailed(error: unknown, bookingId: string, create: LiveCreate) {
  logger.error(
    {
      err: error,
      bookingId,
      correlationKey: buildXeroBookingInvoiceCorrelationKey(bookingId),
      operationId: create.id,
      status: create.status,
      invoiceEmailDelivery: create.invoiceEmailDelivery,
    },
    "Could not check for, or record, a booking edit's own ask on this booking's primary Xero invoice creates, so Xero may email the invoice, from the create named here or another with its correlation key, before the applied credit is allocated. Check in Xero whether it emailed this invoice; if it did and an edit asked the member too, tell the member the net amount (#5603)",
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
 * runs (#5603), and any other the statements before this one missed; once the
 * waiting create is marked it normally finds none. By the invoice's key, not the
 * row read: an officer's Retry can have claimed another of its failed creates
 * meanwhile. One statement over every status a create can still run from: a run
 * that fails, or gives its row back, while this waits on the row is re-checked as
 * that write left it, so the mark lands either way. It writes the instruction
 * alone, never the status or claim, so the run's own outcome write is unaffected.
 *
 * Run once more when it marked any. While it waited, that same write can have
 * let another caller insert a create, which this statement's snapshot is too old
 * to see, and whose own look for an edit's ask (`markCreateAnEditOvertook`) can
 * have come before the mark committed. A create committed before the rerun
 * began is marked by it; the caller of one committed after sees the first mark.
 */
async function markCreatesThatCanRun(bookingId: string, paymentId: string, live: LiveCreate | null) {
  let creates = await markEveryCreateNow(bookingId, paymentId);
  if (creates > 0) creates += await markEveryCreateNow(bookingId, paymentId);
  const read = { bookingId, operationId: live?.id, statusRead: live?.status };
  if (creates > 0) {
    logger.info(
      { ...read, creates },
      "A booking edit asked the member itself while this booking's primary Xero invoice create could still run, so no later run of it will have Xero email the invoice, nor will one under way unless it has already (#5603)",
    );
  } else if (live && !xeroEmailsNothingOn(readXeroInvoiceEmailInstruction(live.invoiceEmailDelivery))) {
    logger.warn(
      read,
      "A booking edit asked the member itself, but the primary Xero invoice create it reuses was not there to mark: it finished, or was marked or failed, after it was read. If it finished, Xero may have emailed that invoice before the applied credit is allocated (#5552)",
    );
  }
}

/** The one statement of `markCreatesThatCanRun`; answers how many it marked. */
async function markEveryCreateNow(bookingId: string, paymentId: string): Promise<number> {
  const marked = await prisma.xeroSyncOperation.updateMany({
    where: { ...createsXeroWouldEmail(bookingId, paymentId), status: { in: CAN_STILL_RUN } },
    data: { invoiceEmailDelivery: XERO_INVOICE_EMAIL_ASKED_BY_EDIT },
  });
  return marked.count;
}

/**
 * `bookingEditAskedForInvoice` asked as late as the run can, just before it has
 * Xero send the email, for an edit's mark made while the email was being cleared
 * (#5603). One read of the run's own row, which waits on no lock, so that
 * clearance is still fresh (`sendXeroInvoiceEmail`).
 */
export async function bookingEditAskedJustBeforeSend(
  operationId: string | null,
  readAtStart: XeroInvoiceEmailInstruction | null,
  invoice: { bookingId: string; invoiceId?: string },
): Promise<boolean> {
  const asked = await bookingEditAskedForInvoice(operationId, readAtStart);
  if (asked) {
    logger.info(
      { ...invoice, operationId },
      "Did not ask Xero to email this invoice: a booking edit asked the member itself while the email was being cleared to send",
    );
  }
  return asked;
}

/**
 * Whether a booking edit has asked the member for this invoice itself, asked by
 * the create as it decides on Xero's email, and again just before the send
 * (#5603). `readAtStart` is what the run read before its first provider call; an
 * edit since then has marked the row (`markCreatesThatCanRun`), so an
 * instruction that would still send is read again. It can only withhold. The
 * invoice exists by now and is not linked yet, so a read that fails must not
 * throw: the run goes on what it read at the start, and so has Xero email the
 * member, who would otherwise not learn what they owe.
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
