/**
 * POST THE LINE FOR MONEY AN OFFICER HANDED BACK (#3599, programme #3527).
 *
 * Called once, from `resolveManualRefundTask`, inside its transaction and
 * after its status-guarded claim, whenever the completion took the
 * `local-allocation` route — the one on which the club sends money it holds
 * back by hand and `applyLocalRefundAllocation` records it. That is every
 * cancelled Internet Banking or cash booking's hand-back (#3529) and every
 * edit-review refund settled the same way; the Stripe route posts through its
 * `PaymentRefund` row (#3581) and the account-credit route through its credit
 * row (`booking-ledger-credit-sync.ts`), so each completion posts exactly once.
 *
 * THE METHOD IS INTERNET BANKING BY DECISION, not by inference: the owner's
 * wording decision for #3529 (20 Sep 2026) names a hand-back "Refund requested
 * via internet banking", and `refundMethodForEditReviewRoute` is its one home
 * (`INV-PAY-101`). A booking an officer marked paid in cash is handed back
 * the same way.
 *
 * NOT FOR A CARD PAYMENT (review of #3609). The route is chosen from the task's
 * KIND, so a legacy task on a Stripe capture — a late capture on a deleted
 * booking — also completes on it. That money goes back on the card, and the
 * refund posts `CARD_REFUND` from its `PaymentRefund` row when Stripe reports
 * it (#3581); a `BANK_REFUND` here as well would record one refund twice, the
 * second by the wrong method. So a Stripe payment's completion posts nothing.
 * One exception is not a completion that reaches here: a dead card refund
 * the treasurer closed as paid another way has no refund row, so its close
 * posts its own `BANK_REFUND` on its own completed task
 * (`closeCardRefundPaidAnotherWay`, `INV-PAY-122`, `INV-MONEY-035`). The other
 * is `noCardRefundWillPost`: money no card refund carries, so no refund row
 * will ever post it, and it posts here on a card payment too. That is a
 * cancellation's card refund shortfall (#4097, `INV-PAY-129`), and a card
 * payment Stripe holds no record of (#5290, `bookingHasCardToRefund`),
 * whose hand-back the treasurer paid by bank transfer (`handBackHasNoCardRefund`).
 *
 * Build in pure code, caught and logged; write unwrapped (#3590's review). The
 * key is the task id, and a task completes at most once, so a replay of the
 * same completion posts nothing (`INV-MONEY-033`).
 */
import type { PaymentSource, Prisma } from "@prisma/client";

import { planHandBackLine } from "@/lib/booking-ledger-credit-posting";
import { buildBookingLedgerRows, writeBookingLedgerRows } from "@/lib/booking-ledger-write";
import logger from "@/lib/logger";
import { readNoCardRefundAtRaise } from "@/lib/hand-back-no-card-refund-at-raise";
import { isCancelCardShortfallTask } from "@/lib/manual-refund-task-settlement-rules";
import { bookingHasCardToRefund } from "@/lib/refundable-card-intent";
import type { RefundMethod } from "@/lib/xero-refund-method";

/**
 * `noCardRefundWillPost` for a task (`INV-SSOT`): no Stripe refund can ever
 * carry its money, so its completion posts its own bank refund line. That is a
 * cancellation's card refund shortfall (#4097), or a hand-back on a card
 * payment raised because the booking had no card to refund (#5212, #5290),
 * both fixed when the task was raised: the shortfall by its key, the rest by
 * what the raise recorded (`readNoCardRefundAtRaise`). A dispute-held
 * hand-back (#5151, #4911) recorded that it had a card: Stripe knows that
 * payment, so it posts nothing, as before. A task raised before that record
 * existed is read from the live rule (`bookingHasCardToRefund`), which can
 * only err toward posting nothing. The completion (on its route's payment,
 * before its allocation) and the back-post both ask this.
 */
export async function handBackHasNoCardRefund(
  store: Pick<Prisma.TransactionClient, "payment">,
  task: Parameters<typeof isCancelCardShortfallTask>[0] & { reviewContext: unknown },
  paymentId: string | null,
): Promise<boolean> {
  if (isCancelCardShortfallTask(task)) return true;
  if (paymentId === null) return false;
  const payment = await store.payment.findUnique({ where: { id: paymentId },
    select: { id: true, source: true, stripePaymentIntentId: true, booking: { select: { organiserSettled: true, parentBookingId: true } } } });
  if (payment?.source !== "STRIPE") return false;
  return readNoCardRefundAtRaise(task.reviewContext) ?? !(await bookingHasCardToRefund(store, { ...payment.booking, payment }));
}

export async function postHandBackLedgerLine({
  bookingId,
  lodgeId,
  manualRefundTaskId,
  amountCents,
  refundMethod,
  paymentSource,
  noCardRefundWillPost = false,
  officerMemberId,
  store,
}: {
  bookingId: string;
  lodgeId: string;
  manualRefundTaskId: string;
  amountCents: number;
  /** From `refundMethodForEditReviewRoute`, the one home of route → method. */
  refundMethod: RefundMethod;
  /** The source of the payment the money comes back out of; null when the task has none. */
  paymentSource: PaymentSource | null;
  /** #4097, #5290: no card refund will post this money (a cancel's card shortfall, or no Stripe record to refund). */
  noCardRefundWillPost?: boolean;
  officerMemberId: string;
  store: Pick<Prisma.TransactionClient, "bookingLedgerLine">;
}): Promise<void> {
  if (paymentSource === "STRIPE" && !noCardRefundWillPost) return;
  let rows: ReturnType<typeof buildBookingLedgerRows> = [];
  try {
    // Money handed back by hand is a bank transfer and nothing else: a card
    // refund or account credit arriving here would be a routing bug, refused
    // in pure code where refusing is safe (review of #3609).
    if (refundMethod !== "internet-banking") {
      throw new Error(`INV-MONEY-035: a hand-back cannot be a ${refundMethod} refund`);
    }
    rows = buildBookingLedgerRows([
      planHandBackLine({
        bookingId,
        lodgeId,
        manualRefundTaskId,
        amountCents,
        settlementMethod: "INTERNET_BANKING",
        officerMemberId,
      }),
    ]);
  } catch (error) {
    logger.error(
      { err: error, bookingId, manualRefundTaskId },
      "Booking ledger: could not build the hand-back line; the completion stands and the gap is the census's to report (#3599)",
    );
    return;
  }
  await writeBookingLedgerRows(store, rows);
}
