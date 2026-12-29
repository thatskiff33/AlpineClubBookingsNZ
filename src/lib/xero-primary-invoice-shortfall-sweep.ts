/**
 * ALP-1257 (`INV-PAY-136`; owner decision, 29 Dec 2026): "While the task is
 * open, the app sends the invoice as soon as it can and closes the task."
 *
 * What keeps a shortfall's invoice waiting ends in many places: another
 * invoice is sent, refused, withdrawn or marked, by the outbox, a retry, a
 * cancellation or an officer. Only a replay of the first invoice's create used
 * to ask again, and most bookings never have one. So this asks at the start of
 * every scheduled outbox run (`xero-cron-runner.ts`), and an invoice it queues
 * goes out in that same run.
 *
 * IT DECIDES NOTHING ITSELF. Each booking is put through the same check the
 * create runs (`recheckPrimaryInvoiceWorthGap`), which claims the task in the
 * transaction that queues the invoice and leaves it open where the app still
 * cannot send. No Xero call is made here and no key is taken.
 */
import { recheckPrimaryInvoiceWorthGap } from "@/lib/xero-primary-invoice-fee-gap";
import { invoiceOperationSentForTask, MEASURED_ON_WORTH_NOW, PRIMARY_INVOICE_REVIEW_ENTITY_TYPE, PRIMARY_INVOICE_REVIEW_OPERATION_TYPE, resolvedByAPerson, SHORTFALL_BILLABLE_BOOKING } from "@/lib/xero-primary-invoice-review-task";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { asRecord, readString } from "@/lib/xero-json";
import { PRIMARY_INVOICE_REVIEW_CODES } from "@/lib/xero-operation-error-codes";
import { isResolvedInXero } from "@/lib/xero-operation-resolution";
import { reachedXero } from "@/lib/xero-supplementary-invoice-attempts";

export type ShortfallSweepResult = {
  /** Shortfalls whose invoice was asked for again. */
  asked: number;
  /** Of those, how many had their invoice queued by this run. */
  queued: number;
  failed: number;
};

/**
 * The tasks worth asking about: every open one, and every one the app closed
 * whose invoice is not on its way or in Xero. A person's Resolve is never here.
 */
async function shortfallsStillUnbilled(): Promise<Array<{ bookingId: string; xeroInvoiceId: string }>> {
  const tasks = (
    await prisma.xeroSyncOperation.findMany({
      where: {
        status: "FAILED",
        entityType: PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
        operationType: PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
        localModel: "Booking",
        lastErrorCode: PRIMARY_INVOICE_REVIEW_CODES.UNDERBILLED,
        manuallyResolvedById: null,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { localId: true, requestPayload: true, responsePayload: true, manuallyResolvedAt: true, manuallyResolvedById: true, manuallyResolvedReason: true },
    })
  ).filter((task) => !resolvedByAPerson(task));
  if (tasks.length === 0) return [];

  const sentAs = tasks.flatMap((task) => (isResolvedInXero(task) ? (invoiceOperationSentForTask(task) ?? []) : []));
  // A refused one is asked about too: its mark, or its Retry's, may be on another row.
  const goingOrInXero = new Set(
    (await prisma.xeroSyncOperation.findMany({ where: { id: { in: sentAs } }, select: { id: true, status: true, xeroObjectId: true } }))
      .filter((operation) => (XERO_ACTIVE_OPERATION_STATUSES as readonly string[]).includes(operation.status) || reachedXero(operation))
      .map((operation) => operation.id),
  );
  // Nothing new is billed against an invoice the booking has since replaced.
  const bookings = await prisma.booking.findMany({
    where: { id: { in: tasks.flatMap((task) => task.localId ?? []) }, ...SHORTFALL_BILLABLE_BOOKING },
    select: { id: true, payment: { select: { xeroInvoiceId: true } } },
  });
  const invoiceOf = new Map(bookings.map((booking) => [booking.id, booking.payment?.xeroInvoiceId ?? null]));

  const asked = new Map<string, { bookingId: string; xeroInvoiceId: string }>();
  for (const task of tasks) {
    const figures = asRecord(task.requestPayload);
    const xeroInvoiceId = readString(figures?.xeroInvoiceId);
    const queuedAs = invoiceOperationSentForTask(task);
    // One measured against the worth of the day has no stored figures, so the app never bills it.
    if (!task.localId || !xeroInvoiceId || figures?.measuredOn === MEASURED_ON_WORTH_NOW) continue;
    if (invoiceOf.get(task.localId) !== xeroInvoiceId) continue;
    if (isResolvedInXero(task) && queuedAs && goingOrInXero.has(queuedAs)) continue;
    asked.set(`${task.localId}:${xeroInvoiceId}`, { bookingId: task.localId, xeroInvoiceId });
  }
  return [...asked.values()];
}

/** Asks again for every shortfall's invoice the app may now be able to send. One that fails does not stop the others. */
export async function queueShortfallInvoicesNowPossible(): Promise<ShortfallSweepResult> {
  const shortfalls = await shortfallsStillUnbilled();
  const result: ShortfallSweepResult = { asked: shortfalls.length, queued: 0, failed: 0 };
  for (const shortfall of shortfalls) {
    try {
      const answer = await recheckPrimaryInvoiceWorthGap(shortfall);
      if (answer.queueOperationId && !answer.alreadyQueued) result.queued += 1;
    } catch (error) {
      result.failed += 1;
      logger.error({ err: error, ...shortfall }, "Could not check again whether a primary invoice's shortfall can be billed; the next scheduled run asks again (ALP-1257)");
    }
  }
  return result;
}
