import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";

import { ORGANISER_CHILD_REFUND_KEY_WHERE } from "@/lib/payment-recovery-keys";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";

type Db = Prisma.TransactionClient;

/**
 * What is already spoken for on the combined intent and on this child: counted
 * refunds Stripe has made, plus every child-refund debt not yet closed. A debt
 * whose refund is recorded closes in the SAME transaction (step 3 of
 * `organiser-child-refund.ts`), so nothing is counted twice.
 */
export async function committedCents(db: Db, paymentIntentId: string, childPaymentId: string) {
  const [recorded, owed] = await Promise.all([
    db.paymentRefund.aggregate({
      where: { stripePaymentIntentId: paymentIntentId, status: { notIn: EXCLUDED_LEDGER_REFUND_STATUSES } },
      _sum: { amountCents: true },
    }),
    db.paymentRecoveryOperation.findMany({
      where: {
        paymentIntentId,
        ...ORGANISER_CHILD_REFUND_KEY_WHERE,
        status: { not: PaymentRecoveryOperationStatus.SUCCEEDED },
      },
      select: { paymentId: true, amountCents: true },
    }),
  ]);
  return {
    recordedCents: recorded._sum.amountCents ?? 0,
    owedCents: owed.reduce((sum, op) => sum + op.amountCents, 0),
    childOwedCents: owed
      .filter((op) => op.paymentId === childPaymentId)
      .reduce((sum, op) => sum + op.amountCents, 0),
  };
}
