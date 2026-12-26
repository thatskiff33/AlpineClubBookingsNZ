import { clubFormatValues } from "@/lib/club-format-server";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";

/**
 * ALP-1136 (`INV-PAY-186`): read the invoice from Xero again once a late transfer's
 * task is closed as never arrived. A real transfer may have reached the app while
 * the task was open and been counted as its money, and Xero sends no later change
 * for it: this reading raises its task at once.
 *
 * Not for a task with no payments recorded: a mistake still in Xero would be read
 * as new money, and raised again while the officer is still looking at it.
 *
 * After the commit, never inside a transaction. An officer waits on it, so it
 * tries Xero again once, briefly. Never throws, because the close stands: false
 * when the invoice was not read, so the officer is told to choose **Sync from
 * Xero now** (`HAND_BACK_NEVER_ARRIVED_NOT_READ`). A failure is logged. The
 * inbound sync is loaded when it is called, so the modules that close a task do
 * not each carry it.
 */
export async function rereadInvoiceOfNeverArrivedTask(task: { id: string; paymentId: string | null; lateCashXeroPaymentIds: readonly string[] }): Promise<boolean> {
  if (task.paymentId === null || task.lateCashXeroPaymentIds.length === 0) return false;
  try {
    const payment = await prisma.payment.findUnique({ where: { id: task.paymentId }, select: { xeroInvoiceId: true } });
    if (!payment?.xeroInvoiceId) return false;
    const [{ reconcileXeroInvoice }, { failIfRecountLeftUnsettled }, { HAND_MADE_DOCUMENT_READ }] = await Promise.all([
      import("@/lib/xero-inbound/invoice"), import("@/lib/xero-inbound/recount-left-unsettled"), import("@/lib/xero-hand-made-document"),
    ]);
    failIfRecountLeftUnsettled(await reconcileXeroInvoice(payment.xeroInvoiceId, await clubFormatValues(), { read: HAND_MADE_DOCUMENT_READ }));
    return true;
  } catch (error) {
    logger.warn({ err: error, taskId: task.id, paymentId: task.paymentId }, "Could not re-read the invoice of a late bank transfer closed as never arrived; the officer is told to choose Sync from Xero now (ALP-1136)");
    return false;
  }
}
