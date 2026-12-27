import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import logger from "@/lib/logger";
import type { NeverArrivedReread } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { prisma } from "@/lib/prisma";
import { HAND_MADE_DOCUMENT_READ } from "@/lib/xero-hand-made-document";

/**
 * ALP-1136 (`INV-PAY-188`): THE INVOICE IS READ FROM XERO AGAIN once a late
 * transfer's task is closed as never arrived. A real transfer may have reached the
 * app while the task was open and been counted as its money, and Xero sends no
 * later change for it: this reading raises its task.
 *
 * STORED FIRST, READ AFTER. The close's own transaction stores the reading as an
 * inbound event for the invoice, as a webhook would, so neither a restart nor a
 * failed read loses it: the inbound job takes any the app has not finished, and
 * tries a failed one again. The door then runs that event at once, so the officer
 * usually has the answer. The two never both run it: each claims the event first.
 *
 * Not for a task with no payments recorded: a mistake still in Xero would be read
 * as new money, and raised again while the officer is still looking at it.
 */
type ClosedTask = { id: string; paymentId: string | null; lateCashXeroPaymentIds: readonly string[] };

/** The reading a close owes: the stored event, or null when the app cannot make one and the officer is asked to. */
export type QueuedReread = { taskId: string; eventId: string | null };

/** What the stored event is, wherever inbound events are listed. */
export const NEVER_ARRIVED_REREAD_SOURCE = "late-transfer-never-arrived";

/** After the close's claim, in its transaction: one event for each close that won. Takes no lock. */
export async function queueNeverArrivedReread(tx: Prisma.TransactionClient, task: ClosedTask): Promise<QueuedReread> {
  const nothing = { taskId: task.id, eventId: null };
  if (task.paymentId === null || task.lateCashXeroPaymentIds.length === 0) return nothing;
  const payment = await tx.payment.findUnique({ where: { id: task.paymentId }, select: { xeroInvoiceId: true } });
  if (!payment?.xeroInvoiceId) return nothing;
  const event = await tx.xeroInboundEvent.create({
    data: {
      source: NEVER_ARRIVED_REREAD_SOURCE,
      eventCategory: "INVOICE",
      eventType: "REREAD",
      resourceId: payment.xeroInvoiceId,
      correlationKey: `${NEVER_ARRIVED_REREAD_SOURCE}:${task.id}:${randomUUID()}`,
      payload: { manualRefundTaskId: task.id, paymentId: task.paymentId },
    },
    select: { id: true },
  });
  return { taskId: task.id, eventId: event.id };
}

/**
 * After the commit, never inside a transaction: the fast path. An officer waits on
 * it, so it tries Xero again once, briefly. Never throws, because the close stands.
 * The inbound sync is loaded when it is called, so the modules that close a task do
 * not each carry it.
 *
 * READ IS READ IN FULL (ALP-1202). Xero can answer without the invoice's cash being
 * readable in full: the settle then decides nothing, and nothing reads it again by
 * itself. The officer is told what they are told when the app cannot make the reading.
 * Only the door says so: one the inbound job finishes later, and only in part, tells nobody.
 */
export async function rereadInvoiceOfNeverArrivedTask({ taskId, eventId }: QueuedReread): Promise<NeverArrivedReread> {
  if (eventId === null) return "not-read";
  try {
    const { processStoredXeroInboundEvents } = await import("@/lib/xero-inbound/event-processing");
    await processStoredXeroInboundEvents({ eventIds: [eventId], limit: 1, read: HAND_MADE_DOCUMENT_READ });
    // Asked of the event, not of this run: the inbound job may have taken it first.
    const event = await prisma.xeroInboundEvent.findUnique({ where: { id: eventId }, select: { status: true, correlationKey: true } });
    if (event?.status !== "PROCESSED") return "retrying";
    return (await finishedReadingWasInFull(taskId, event.correlationKey)) ? "read" : "not-read";
  } catch (error) {
    logger.warn({ err: error, taskId, eventId }, "Could not re-read the invoice of a late bank transfer closed as never arrived; the inbound job reads it (ALP-1136)");
    return "retrying";
  }
}

/** False when its answer can't be looked up: the event is finished, so nothing tries it again, and a retry must not be promised. */
async function finishedReadingWasInFull(taskId: string, correlationKey: string): Promise<boolean> {
  try {
    const { inboundInvoiceCashReadInFull } = await import("@/lib/xero-inbound/reconcile-operation");
    return await inboundInvoiceCashReadInFull(correlationKey);
  } catch (error) {
    logger.warn({ err: error, taskId, correlationKey }, "Could not look up whether the invoice of a late bank transfer closed as never arrived was read in full; the officer is asked to sync (ALP-1202)");
    return false;
  }
}
