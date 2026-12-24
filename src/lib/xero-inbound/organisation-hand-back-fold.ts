import type { Prisma } from "@prisma/client";
import { writeMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold-write";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";

/**
 * ALP-1068 (`INV-PAY-126`): cash that arrives for an organisation's booking
 * already CANCELLED can be settled at the stored figure with an invoice
 * correction counted, and no cancel is left to fold it onto the rows. The task
 * raised beside this call pays the cash back, and closing it writes those cents
 * to a row, where a recount of a cancelled booking would take the correction to
 * be already. So the correction is folded here, as a cancel folds it.
 *
 * `handBackCents` are kept free on the receipt, so closing the task never fails
 * for want of room. On a receipt handed back in full nothing is left to fold,
 * and the rows' own total is the payment.
 *
 * Runs in the settle's transaction, which holds `lock(1)` and the Payment row
 * and has written the receipt and the payment's columns; no lock of its own.
 */
export async function foldCorrectionBesideHandBack(
  tx: Prisma.TransactionClient,
  { paymentId, receiptRowId, handBackCents }: { paymentId: string; receiptRowId: string | undefined; handBackCents: number },
): Promise<void> {
  if (!receiptRowId) return;
  const payment = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, status: true, refundedAmountCents: true } });
  const { byTransaction } = await readSupersededCaptureHeldBack(tx, paymentId);
  const heldBackByTransaction = new Map(byTransaction).set(receiptRowId, (byTransaction.get(receiptRowId) ?? 0) + handBackCents);
  await writeMirrorRefundIntoLedger(tx, payment, heldBackByTransaction);
}
