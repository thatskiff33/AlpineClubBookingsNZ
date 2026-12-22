import type { Prisma } from "@prisma/client";
import { readCardPlanHeldBack } from "@/lib/card-plan-held-back";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { isRefundReservationOpen } from "@/lib/member-money";
import { lockPaymentForRefundedTotal, planCardRefundFromLedger, type RefundAllocationSlice } from "@/lib/payment-transactions";
import { refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";

/** ALP-1051 (`INV-SSOT`): the capture's own charge as every late-capture free-cash read loads it for the card planner. */
export const LATE_CAPTURE_CHARGE_SELECT = {
  id: true,
  paymentId: true,
  kind: true,
  source: true,
  status: true,
  amountCents: true,
  refundedAmountCents: true,
  stripePaymentIntentId: true,
  createdAt: true,
  insertionSeq: true,
} as const satisfies Prisma.PaymentTransactionSelect;

/**
 * ALP-1047 / ALP-1051 (`INV-PAY-150`, `INV-PAY-178`, `INV-SSOT`): the one rule for whether `amountCents` fits in what a
 * late capture's own charge has FREE past `heldBackByTransaction` (`readCardPlanHeldBack`), as the card planner
 * (`planCardRefundFromLedger`) plans it. The webhooks' automatic refund, the Xero repair's (ALP-1052) and the
 * treasurer's approval all ask it.
 */
export function lateCaptureAmountFitsFreeCash(
  charge: Parameters<typeof planCardRefundFromLedger>[0][number],
  amountCents: number,
  heldBackByTransaction: ReadonlyMap<string, number>,
): boolean {
  return planCardRefundFromLedger([charge], amountCents, heldBackByTransaction).plannedAmountCents >= amountCents;
}

/**
 * ALP-1051 (`INV-PAY-178`, `INV-PAY-150`, `INV-SSOT`): whether the slice fits in what the capture's own charge has FREE - past what
 * another door's open card refund row (an edit review's, an appeal's) or a live superseded refund still owes there
 * (`readCardPlanHeldBack`), planned by the card planner (`lateCaptureAmountFitsFreeCash`). Read under `lock(1)` then the
 * booking's Payment row, the order and reading of the treasurer's approval (`planLateCaptureApprovalRefund`); no new
 * key (`INV-LOCK-001`, `INV-LOCK-002`). A slice frozen over those cents is the same money asked for twice: Stripe
 * refuses whichever arrives second. The send stays outside this transaction, as every late-capture refund's does.
 * The read sees rows committed before it. The send in flight has no recovery row; ALP-1054: once it reserves its slice,
 * every door's hold-back (`readCardPlanHeldBack`) counts that reservation until the refund is recorded, so an appeal,
 * an edit review or the runner's first plan plans past it. ALP-1054 review: the hold-back leaves out the asking
 * sender's own reservations (`senderKeyPrefix`), a stale key of its own included. Limit: a door may plan onto this
 * charge after this read commits and before the slice is reserved (database work only, except that the Xero repair
 * checks every slice before it sends any, so a later slice's window also spans the earlier slices' Stripe calls), or
 * during an unreserved send. Whichever reserves second is refused (`C1_source_cap`, or Stripe's cap) and held for a
 * person: the door's row, left owed (`INV-PAY-145`), or the late capture, held for a treasurer. Nothing is paid twice.
 * A replay (`attemptKey`, the slice's Stripe key, already holds an open reservation: `isRefundReservationOpen`, an
 * earlier attempt claimed this slice and may have been answered by Stripe) is not re-checked, so it re-sends under
 * the same key and finishes the earlier refund. The limit: a slice the journal does not reserve (journal inactive, or the
 * booking outside its population or without a receipt: reserveCardRefundSlice's step 1) is checked on redelivery after a
 * lost Stripe answer like a first attempt and, once another row owes
 * on the charge, held for a treasurer rather than re-sent; Stripe's cap on the charge means nothing is paid twice.
 */
export async function lateCaptureSliceFitsFreeCash(paymentId: string, slice: RefundAllocationSlice, senderKeyPrefix: string): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await lockPaymentForRefundedTotal(tx, paymentId);
    if (await isRefundReservationOpen(tx, refundSliceStripeIdempotencyKey(senderKeyPrefix, slice))) return true;
    const charge = await tx.paymentTransaction.findUniqueOrThrow({ where: { id: slice.paymentTransactionId }, select: LATE_CAPTURE_CHARGE_SELECT });
    // ALP-1054 review (M-F1, C-F3): this sender's own open reservations are not another door's cash.
    const heldBack = await readCardPlanHeldBack(tx, paymentId, { ownSenderKeyPrefix: senderKeyPrefix });
    return lateCaptureAmountFitsFreeCash(charge, slice.amountCents, heldBack.byTransaction);
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
}
