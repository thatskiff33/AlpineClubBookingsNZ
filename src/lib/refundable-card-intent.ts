/**
 * #5212 (`INV-PAY-160`): THE read of whether Stripe holds a record a card
 * refund can be owed against. Its own module so an edit's settlement can ask
 * before it promises a refund to the card without importing the recovery
 * queue, and so the queue's writer (`enqueueLedgerRefundRecovery`) answers
 * from the same read rather than a copy of it (`INV-SSOT`).
 */
import { PaymentSource, type Prisma } from "@prisma/client";
import { paidByOrganiserCard } from "@/lib/group-organiser-paid";
import { LEDGER_ROWS_NEWEST_FIRST } from "@/lib/payment-ledger-order";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";

type RefundableCardIntentReader = Pick<Prisma.TransactionClient, "payment">;

/**
 * The Stripe intent a card refund on this payment is owed against: its newest
 * captured Stripe charge's, else the payment's own. Null when Stripe holds no
 * record of the payment, so no card refund can be owed on it.
 */
export async function readRefundableCardIntentId(
  store: RefundableCardIntentReader,
  paymentId: string,
): Promise<string | null> {
  const payment = await store.payment.findUnique({
    where: { id: paymentId },
    include: {
      transactions: {
        orderBy: [...LEDGER_ROWS_NEWEST_FIRST],
      },
    },
  });

  const capturedTransaction = payment?.transactions.find(
    (transaction) =>
      transaction.source === PaymentSource.STRIPE &&
      Boolean(transaction.stripePaymentIntentId) &&
      isCapturedTransactionStatus(transaction.status),
  );
  return capturedTransaction?.stripePaymentIntentId ?? payment?.stripePaymentIntentId ?? null;
}

/**
 * Can a card refund debt be written on this payment at all? The question an
 * edit asks under its locks before it promises a refund to the card; the
 * debt's writer refuses on the same read (`NoRefundPaymentIntentError`), so
 * the two cannot disagree about a payment neither has changed. A payment row
 * in hand that names its own intent is already the answer, as it is the
 * read's last resort, so only a payment without one costs a query.
 */
export async function paymentHasRefundableCardIntent(
  store: RefundableCardIntentReader,
  payment: { id: string; stripePaymentIntentId: string | null },
): Promise<boolean> {
  if (payment.stripePaymentIntentId) return true;
  return (await readRefundableCardIntentId(store, payment.id)) !== null;
}

/**
 * #5212 (`INV-PAY-160`), #5290 (`INV-PAY-169`): THE answer to "does a refund
 * on this booking have a card to go back to?" (`INV-SSOT`). Only where it was
 * paid through Stripe and Stripe holds a record of the payment; otherwise the
 * refund is the treasurer's to send by bank transfer and no card refund is
 * promised or owed. A joiner the organiser paid for by card is answered by the
 * organiser's combined payment, which holds the intent; the joiner's mirror
 * never has one of its own. An edit's settlement and quote label
 * (`editReductionRefundsToCard`), an edit financial review's route, a
 * hand-back's bank refund line (`handBackHasNoCardRefund`) and the refund
 * allocator's intentless row (`applyLocalRefundAllocation`) all ask it.
 */
export async function bookingHasCardToRefund(
  store: RefundableCardIntentReader,
  booking: { organiserSettled: boolean; parentBookingId: string | null; payment: { id: string; source: string; stripePaymentIntentId: string | null } | null },
): Promise<boolean> {
  if (booking.payment?.source !== PaymentSource.STRIPE) return false;
  return paidByOrganiserCard(booking) || paymentHasRefundableCardIntent(store, booking.payment);
}
