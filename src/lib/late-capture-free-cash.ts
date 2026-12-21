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
 */
export async function lateCaptureSliceFitsFreeCash(paymentId: string, slice: RefundAllocationSlice): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    const charge = await tx.paymentTransaction.findUniqueOrThrow({
      where: { id: slice.paymentTransactionId },
      select: { id: true, paymentId: true, kind: true, source: true, status: true, amountCents: true, refundedAmountCents: true, stripePaymentIntentId: true, createdAt: true, insertionSeq: true },
    });
    const heldBack = await readCardPlanHeldBack(tx, paymentId);
    return planCardRefundFromLedger([charge], slice.amountCents, heldBack.byTransaction).plannedAmountCents >= slice.amountCents;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}
