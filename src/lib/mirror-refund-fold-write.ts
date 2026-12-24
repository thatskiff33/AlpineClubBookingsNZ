import { PaymentSource, PaymentStatus, type Prisma } from "@prisma/client";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { foldIntoTransactionRefundedAmount } from "@/lib/payment-transactions";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";

/**
 * `foldMirrorRefundIntoLedger`, written: what is only on
 * `Payment.refundedAmountCents` goes onto the payment's captured rows, oldest
 * first, each step capped at the row's headroom by the shared compare-and-set
 * (#3640), so a card refund the `charge.refunded` webhook commits in between
 * survives. The caller holds `lock(1)` and the Payment row (`INV-LOCK-002`) and
 * read `payment` under it. It must leave the booking CANCELLED in the same
 * transaction: from then on a recount reads the correction off the rows, and on
 * a live booking it would count it a second time (`INV-PAY-126`).
 *
 * `heldBackByTransaction` is required, so no caller can forget the cents
 * something else still owes on a row (`INV-PAY-150`).
 */
export async function writeMirrorRefundIntoLedger(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: PaymentStatus; refundedAmountCents: number },
  heldBackByTransaction: ReadonlyMap<string, number>,
  options?: { acceptFullyRefunded?: boolean },
): Promise<void> {
  await foldMirrorRefundIntoLedger(
    payment,
    () => tx.paymentTransaction.findMany({
      where: { paymentId: payment.id, status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } },
      orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
      select: { id: true, amountCents: true, refundedAmountCents: true },
    }),
    (row, amountCents) => foldIntoTransactionRefundedAmount({ paymentTransactionId: row.id, amountCents, store: tx }),
    heldBackByTransaction,
    options,
  );
}

/**
 * ALP-1068 (`INV-PAY-126`): a paid bank transfer already refunded in full can
 * hold an invoice correction no row carries, and the paid claim, which folds
 * one onto the rows, refuses it. The cancel that takes such a booking instead
 * (`cancelUncapturedPaidBooking`) folds it for the same reason: once the booking
 * is CANCELLED a recount reads the correction off the rows.
 *
 * What the payment's live superseded captures still owe, read before that
 * cancel's status flip, as the paid claim reads it; null for any other payment,
 * which that cancel leaves as it is. The caller leaves out a child an organiser
 * settled, as the group cancel leaves its REFUNDED child.
 */
export async function readRefundedTransferHeldBack(
  tx: Prisma.TransactionClient,
  payment: { id: string; source: PaymentSource; status: PaymentStatus },
): Promise<ReadonlyMap<string, number> | null> {
  if (payment.source !== PaymentSource.INTERNET_BANKING || payment.status !== PaymentStatus.REFUNDED) return null;
  return (await readSupersededCaptureHeldBack(tx, payment.id)).byTransaction;
}

/** The fold for a payment `readRefundedTransferHeldBack` answered for: the one caller that accepts a fully REFUNDED payment. */
export async function foldRefundedTransferCorrection(
  tx: Prisma.TransactionClient,
  payment: { id: string; status: PaymentStatus; refundedAmountCents: number },
  heldBackByTransaction: ReadonlyMap<string, number>,
): Promise<void> {
  await writeMirrorRefundIntoLedger(tx, payment, heldBackByTransaction, { acceptFullyRefunded: true });
}
