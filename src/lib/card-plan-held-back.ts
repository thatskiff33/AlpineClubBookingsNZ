/**
 * ALP-1024 (`INV-PAY-118`, `INV-PAY-150`): THE CENTS OF EACH CHARGE A NEW CARD
 * REFUND PLAN LEAVES ALONE.
 *
 * Two kinds of cash on a charge are already spoken for while still counted
 * refundable on its row: what a live superseded capture's machinery owns
 * (`readSupersededCaptureHeldBack`, `INV-PAY-150`), and what open card refund
 * rows will still send out of it. A plan that takes either is refused by the
 * member-money journal (`C1_source_cap`) and its row is left owed for good, a
 * stored plan never being re-planned (`INV-PAY-145`). The approval of a refund
 * appeal reads it today; one neutral reader (`readCardPlanHeldBack`) reads
 * every part itself, so no planner can pass half the input (ALP-1033 brings
 * the cancellation, edit, edit review and capacity race planners onto it).
 */
import type { Prisma } from "@prisma/client";

import { readOpenCardRefundDebt } from "@/lib/edit-refund-hand-back";
import { assertGlobalLockHeld } from "@/lib/global-lock-held";
import type { CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";
import { openCardRefundOwedByTransaction, openPlanlessCardRefundUnsentCents } from "@/lib/open-card-refund-owed-by-charge";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { planCardRefundFromLedger } from "@/lib/payment-transactions";
import { refundHeadroomIncrementCents } from "@/lib/refund-headroom";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";

/** A charge as the card planner reads it (`planCardRefundFromLedger`). */
export type CardPlanCharge = Parameters<typeof planCardRefundFromLedger>[0][number];

/**
 * Pure: the cents of each charge a new card plan leaves alone, by transaction
 * id, summed per charge and capped at what the charge still holds:
 * - the superseded-capture hold-back (`supersededByTransaction`);
 * - what open card refund rows with a stored plan still owe out of the charge
 *   (`openCardRefundOwedByTransaction`);
 * - (review F2) each open plan-less row, placed where the runner will derive
 *   it: the shared newest-first planner, as `payment-recovery.ts` sizes a
 *   missing plan, after the superseded hold-back and (money re-review R1)
 *   what the stored-plan rows owe - if those send first, their charges hold
 *   that much less, so the derived plan lands past them. A row the runner
 *   derives earlier lands on their charges instead, never on cents this plan
 *   leaves to the appeal (money re-review at 387914671a; the runner's own
 *   derivation is ALP-1033's). Each row placed holds back its cents from the
 *   next, as its made refund will.
 * A slice naming no charge of the payment holds nothing.
 */
export function cardPlanHeldBackByTransaction(input: {
  supersededByTransaction: ReadonlyMap<string, number>;
  payment: CardRefundOwedPaymentRow;
  charges: readonly CardPlanCharge[];
}): Map<string, number> {
  const { supersededByTransaction, payment, charges } = input;
  const owed = openCardRefundOwedByTransaction(payment);
  // What a plan-less row's derived plan lands past: the superseded hold-back, what stored plans owe, then each row placed before.
  const heldBackByTransaction = new Map(supersededByTransaction);
  for (const [transactionId, owedCents] of owed) heldBackByTransaction.set(transactionId, (heldBackByTransaction.get(transactionId) ?? 0) + owedCents);
  for (const cents of openPlanlessCardRefundUnsentCents(payment)) {
    for (const slice of planCardRefundFromLedger(charges, cents, heldBackByTransaction).slices) {
      owed.set(slice.paymentTransactionId, (owed.get(slice.paymentTransactionId) ?? 0) + slice.amountCents);
      heldBackByTransaction.set(slice.paymentTransactionId, (heldBackByTransaction.get(slice.paymentTransactionId) ?? 0) + slice.amountCents);
    }
  }
  const held = new Map(supersededByTransaction);
  for (const [transactionId, owedCents] of owed) {
    const charge = charges.find((row) => row.id === transactionId);
    if (charge) held.set(transactionId, refundHeadroomIncrementCents(charge, (held.get(transactionId) ?? 0) + owedCents));
  }
  return held;
}

/**
 * `cardPlanHeldBackByTransaction` on the payment's rows as they stand, every
 * part read here: the superseded hold-back, the payment's card refund rows
 * and recorded refunds (`readOpenCardRefundDebt`, the owed figure's one read)
 * and its charges. The caller holds `lock(1)` (asserted) and then the Payment
 * row (`INV-LOCK-002`), as every card refund row's writer and the refunded
 * total's do, in the transaction its plan is frozen in. No lock of its own.
 */
export async function readCardPlanHeldBack(
  tx: Pick<Prisma.TransactionClient, "$queryRaw" | "payment" | "paymentTransaction" | "paymentRecoveryOperation">,
  paymentId: string,
): Promise<Map<string, number>> {
  await assertGlobalLockHeld(tx, "readCardPlanHeldBack");
  const superseded = await readSupersededCaptureHeldBack(tx, paymentId);
  const { payment } = await readOpenCardRefundDebt(tx, paymentId);
  if (!payment) return superseded.byTransaction;
  const charges = await tx.paymentTransaction.findMany({
    where: { paymentId },
    select: { id: true, source: true, stripePaymentIntentId: true, status: true, amountCents: true, refundedAmountCents: true, createdAt: true, insertionSeq: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  return cardPlanHeldBackByTransaction({ supersededByTransaction: superseded.byTransaction, payment, charges });
}
