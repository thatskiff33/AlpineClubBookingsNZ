import type { PaymentStatus, Prisma } from "@prisma/client";
import { foldMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";
import { foldIntoTransactionRefundedAmount } from "@/lib/payment-transactions";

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
