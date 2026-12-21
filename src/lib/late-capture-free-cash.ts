import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { lockPaymentForRefundedTotal, planCardRefundFromLedger, type RefundAllocationSlice } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";

/**
 * ALP-1051 (`INV-PAY-178`, `INV-PAY-150`, `INV-SSOT`): whether the slice fits in what the capture's own charge has FREE - past what
 * another door's open card refund row (an edit review's, an appeal's) or a live superseded refund still owes there
 * (`readCardPlanHeldBack`), planned by the card planner (`planCardRefundFromLedger`). Read under `lock(1)` then the
 * booking's Payment row, the order and reading of the treasurer's approval (`planLateCaptureApprovalRefund`); no new
 * key (`INV-LOCK-001`, `INV-LOCK-002`). A slice frozen over those cents is the same money asked for twice: Stripe
 * refuses whichever arrives second. The send stays outside this transaction, as every late-capture refund's does.
 * The read sees rows committed before it; a row another door commits after it is stopped by the journal's
 * reservation of the slice or, failing that, by Stripe's cap on the charge - never paid twice.
 * A replay (`attemptKey` already holds an unreleased reservation: an earlier attempt claimed this slice and may have
 * been answered by Stripe) is not re-checked, so it re-sends under the same key and finishes the earlier refund.
 */
export async function lateCaptureSliceFitsFreeCash(paymentId: string, slice: RefundAllocationSlice, attemptKey: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const claimed = await tx.memberMoneyRefundReservation.findFirst({ where: { attemptKey, release: null }, select: { id: true } });
    if (claimed) return true;
    const charge = await tx.paymentTransaction.findUniqueOrThrow({
      where: { id: slice.paymentTransactionId },
      select: { id: true, paymentId: true, kind: true, source: true, status: true, amountCents: true, refundedAmountCents: true, stripePaymentIntentId: true, createdAt: true, insertionSeq: true },
    });
    const heldBack = await readCardPlanHeldBack(tx, paymentId);
    return planCardRefundFromLedger([charge], slice.amountCents, heldBack.byTransaction).plannedAmountCents >= slice.amountCents;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}
