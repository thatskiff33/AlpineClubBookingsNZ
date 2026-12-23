/**
 * The payment-wide inputs of the refunded-total floor
 * (`expectedRefundedFloorCents`, #3640) other than its account-credit
 * dispositions: what its charges captured, its card refunds still counted and
 * its card refunds' bank cash (`INV-PAY-141`). One reader of them for the
 * refund-reversal floor (`reversalFloorForTransaction` in
 * `payment-transactions.ts`) and the #3879 measurement, which pairs them with
 * two disposition figures (`restore-disposition-measure.ts`).
 */
import type { PaymentStatus, Prisma } from "@prisma/client";

import { readCardRefundBankCashByPayment } from "@/lib/card-refund-paid-another-way-cash";
import {
  EXCLUDED_LEDGER_REFUND_STATUSES,
  isCapturedTransactionStatus,
  NO_CARD_REFUND_BANK_CASH,
} from "@/lib/payment-transaction-status";

export async function readPaymentRefundedFloorInputs(
  db: Prisma.TransactionClient,
  payment: { id: string; transactions: ReadonlyArray<{ status: PaymentStatus; amountCents: number }> },
) {
  const counted = await db.paymentRefund.aggregate({
    where: { paymentId: payment.id, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
    _sum: { amountCents: true },
  });
  return {
    amountCents: payment.transactions
      .filter((transaction) => isCapturedTransactionStatus(transaction.status))
      .reduce((sum, transaction) => sum + transaction.amountCents, 0),
    cardRefundCents: counted._sum.amountCents ?? 0,
    bankCash: (await readCardRefundBankCashByPayment(db, { paymentId: payment.id })).get(payment.id) ?? NO_CARD_REFUND_BANK_CASH,
  };
}
