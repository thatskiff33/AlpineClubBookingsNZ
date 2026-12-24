import { PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { reconcileMadeRefundReservations } from "@/lib/member-money";
import type { BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";

/** What one reconcile run did: the batches posted, and each payment that failed, posting nothing, with its error. */
export interface RefundReconcileRun {
  posted: number;
  failed: { paymentId: string; error: string }[];
}

/**
 * The owner's `--reconcile` over every population payment (`pnpm run member-money:refund-reservations --reconcile`),
 * each in its own transaction under its Payment row (`reconcileMadeRefundReservations`). A payment that fails rolls back
 * alone and is recorded; the run carries on, so one bad payment never holds back the ones after it, on this run or a
 * rerun (#5535). The context is resolved before any transaction (`INV-LOCK-004`). No provider call.
 */
export async function reconcileRefundReservations(context: BookingJournalContext, paymentIds: readonly string[]): Promise<RefundReconcileRun> {
  const run: RefundReconcileRun = { posted: 0, failed: [] };
  for (const paymentId of paymentIds) {
    try {
      run.posted += await prisma.$transaction((tx) => reconcileMadeRefundReservations(tx, context, paymentId), PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
    } catch (error) {
      run.failed.push({ paymentId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return run;
}
