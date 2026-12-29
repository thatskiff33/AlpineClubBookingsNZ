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
 *
 * A BOUNDED TURN. The outbox waits for this, so a run asks about at most
 * {@link SHORTFALLS_ASKED_PER_RUN} tasks, the ones left longest first, and puts
 * each at the back of the line BEFORE it asks. One that fails every time, or
 * cannot be sent yet, does not keep a newer one from its turn.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { recheckPrimaryInvoiceWorthGap } from "@/lib/xero-primary-invoice-fee-gap";
import {
  MEASURED_ON_WORTH_NOW,
  NO_CHANGE_CARRIES_SHORTFALL,
  PRIMARY_INVOICE_REVIEW_ENTITY_TYPE,
  PRIMARY_INVOICE_REVIEW_OPERATION_TYPE,
  SHORTFALL_BILLABLE_BOOKING,
} from "@/lib/xero-primary-invoice-review-task";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { decodeRawRows } from "@/lib/raw-sql-rows";
import { XERO_ACTIVE_OPERATION_STATUSES } from "@/lib/xero-active-operation-statuses";
import { PRIMARY_INVOICE_REVIEW_CODES } from "@/lib/xero-operation-error-codes";
import { APP_SENDS_INVOICE_REASON_PREFIX } from "@/lib/xero-operation-resolution";

export type ShortfallSweepResult = {
  /** Shortfalls whose invoice was asked for again. */
  asked: number;
  /** Of those, how many had their invoice queued. Two runs at once can each count one invoice; there is still only one. */
  queued: number;
  failed: number;
};

/** The most tasks one run asks about: each is several reads, one after another, before the outbox starts. */
export const SHORTFALLS_ASKED_PER_RUN = 25;

const SHORTFALL_ROW = z.object({ id: z.string(), bookingId: z.string(), xeroInvoiceId: z.string() });

/**
 * The tasks whose turn it is. Every open one, and every one the app closed whose
 * invoice, or the Retry of a refused one, is not on its way or in Xero
 * (`isActiveAttempt`, `reachedXero`); a refused one is asked about too, since an
 * officer may have marked it or its Retry, and one they gave an invoice's number
 * for bills the shortfall only while that invoice stands in Xero. Left out in the query itself, so none takes a place in the turn:
 * a person's Resolve (`resolvedByAPerson`), a cancelled or deleted booking, an
 * invoice the booking has since replaced, and a shortfall the app never bills -
 * one with no stored figures, or one no change can carry. A card receipt asks the
 * same of one task (`appMayStillBillShortfall`).
 */
async function shortfallsWhoseTurnItIs() {
  return decodeRawRows(
    await prisma.$queryRaw`
      SELECT task."id", booking."id" AS "bookingId", payment."xeroInvoiceId"
      FROM "XeroSyncOperation" task
      JOIN "Booking" booking ON booking."id" = task."localId"
      JOIN "Payment" payment ON payment."bookingId" = booking."id"
      WHERE task."entityType" = ${PRIMARY_INVOICE_REVIEW_ENTITY_TYPE}
        AND task."operationType" = ${PRIMARY_INVOICE_REVIEW_OPERATION_TYPE}
        AND task."localModel" = 'Booking'
        AND task."status" = 'FAILED'
        AND task."lastErrorCode" = ${PRIMARY_INVOICE_REVIEW_CODES.UNDERBILLED}
        AND booking."status"::text <> ${SHORTFALL_BILLABLE_BOOKING.status.not}
        AND booking."deletedAt" IS NULL
        AND payment."xeroInvoiceId" = task."requestPayload"->>'xeroInvoiceId'
        AND task."requestPayload"->>'measuredOn' IS DISTINCT FROM ${MEASURED_ON_WORTH_NOW}
        AND task."requestPayload"->>${NO_CHANGE_CARRIES_SHORTFALL}::text IS DISTINCT FROM 'true'
        AND (
          task."manuallyResolvedAt" IS NULL
          OR (
            task."manuallyResolvedById" IS NULL
            AND starts_with(task."manuallyResolvedReason", ${APP_SENDS_INVOICE_REASON_PREFIX})
            AND NOT EXISTS (
              SELECT 1 FROM "XeroSyncOperation" queued
              JOIN "XeroSyncOperation" invoice ON invoice."id" = queued."id"
                OR (queued."status" = 'FAILED' AND invoice."correlationKey" = queued."correlationKey" AND invoice."localId" = queued."localId")
              WHERE queued."id" = task."responsePayload"->>'queueOperationId'
                AND (
                  invoice."status" IN (${Prisma.join([...XERO_ACTIVE_OPERATION_STATUSES, "PARTIAL"])})
                  OR (invoice."status" = 'SUCCEEDED' AND COALESCE(invoice."xeroObjectId", '') <> '')
                )
            )
          )
        )
      ORDER BY task."updatedAt", task."id"
      LIMIT ${SHORTFALLS_ASKED_PER_RUN}`,
    SHORTFALL_ROW,
    "shortfall tasks whose turn it is",
  );
}

/** Asks again for the shortfalls' invoices the app may now be able to send, in turn. One that fails does not stop the others. */
export async function queueShortfallInvoicesNowPossible(): Promise<ShortfallSweepResult> {
  const tasks = await shortfallsWhoseTurnItIs();
  if (tasks.length === 0) return { asked: 0, queued: 0, failed: 0 };
  // To the back of the line first, so a run that stops part-way does not start with the same ones. Nothing else of the task changes.
  await prisma.xeroSyncOperation.updateMany({ where: { id: { in: tasks.map((task) => task.id) } }, data: { updatedAt: new Date() } });
  // Two tasks can stand for one shortfall.
  const shortfalls = new Map(tasks.map(({ bookingId, xeroInvoiceId }) => [`${bookingId}:${xeroInvoiceId}`, { bookingId, xeroInvoiceId }]));
  const result: ShortfallSweepResult = { asked: shortfalls.size, queued: 0, failed: 0 };
  for (const shortfall of shortfalls.values()) {
    try {
      const answer = await recheckPrimaryInvoiceWorthGap(shortfall);
      if (answer.queueOperationId && !answer.alreadyQueued) result.queued += 1;
    } catch (error) {
      result.failed += 1;
      logger.error({ err: error, ...shortfall }, "Could not check again whether a primary invoice's shortfall can be billed; a later scheduled run asks again (ALP-1257)");
    }
  }
  return result;
}
