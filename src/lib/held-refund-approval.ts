/**
 * WHAT AN OFFICER CAN APPROVE OF A REFUND THE APP HELD (ALP-1230, `INV-PAY-196`), once other refunds on the payment have
 * moved since it was put on hold. Beside the decline (`held-refund-review.ts`); the payment and the claim are the route's.
 */
import type { Prisma } from "@prisma/client";
import { readOpenCardRefundDebt } from "@/lib/card-plan-held-back";
import { heldRefundPayableCents } from "@/lib/held-refund-request";
import type { CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { unansweredRefundCentsByTransaction } from "@/lib/open-card-refund-owed-by-charge";

/** Whether a Stripe refund nobody has answered for may have paid part of a card refund the payment still owes. Pure. */
export const waitsForStripeRefundAnswer = (payment: CardRefundOwedPaymentRow | null): boolean =>
  payment !== null && unansweredRefundCentsByTransaction(payment).size > 0;

/**
 * Null where this is the amount to approve (`heldRefundPayableCents`). Less than is on hold is refused while a Stripe refund
 * waits for an answer: the card refund it may have paid is still counted as owed whole, so what is left would be too little,
 * and an answer here is never undone. The caller holds `lock(1)` and the Payment row.
 */
export async function refuseHeldApproval(
  tx: Pick<Prisma.TransactionClient, "payment">,
  { paymentId, heldCents, ceilingCents, approvedCents }: { paymentId: string; heldCents: number; ceilingCents: number; approvedCents: number },
): Promise<{ kind: "heldAmountMoved"; payableCents: number; waitsForStripe: boolean } | null> {
  const payableCents = heldRefundPayableCents(heldCents, ceilingCents);
  const waitsForStripe = payableCents < heldCents && waitsForStripeRefundAnswer((await readOpenCardRefundDebt(tx as never, paymentId)).payment);
  return waitsForStripe || approvedCents !== payableCents ? { kind: "heldAmountMoved", payableCents, waitsForStripe } : null;
}
