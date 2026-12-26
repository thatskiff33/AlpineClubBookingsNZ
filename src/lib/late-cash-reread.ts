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
 * After the commit, never inside a transaction. Never throws, because the close
 * stands: a failure is logged, and **Sync from Xero now** or Xero's next report
 * reads the invoice instead. The inbound sync is loaded when it is called, so the
 * modules that close a task do not each carry it.
 */
export async function rereadInvoiceOfNeverArrivedTask(task: { id: string; paymentId: string | null; lateCashXeroPaymentIds: readonly string[] }): Promise<void> {
  if (task.paymentId === null || task.lateCashXeroPaymentIds.length === 0) return;
  try {
    const payment = await prisma.payment.findUnique({ where: { id: task.paymentId }, select: { xeroInvoiceId: true } });
    if (!payment?.xeroInvoiceId) return;
    const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
    await reconcileXeroInvoice(payment.xeroInvoiceId, await clubFormatValues());
  } catch (error) {
    logger.warn({ err: error, taskId: task.id, paymentId: task.paymentId }, "Could not re-read the invoice of a late bank transfer closed as never arrived; the next Xero sync reads it (ALP-1136)");
  }
}
