/**
 * `INV-SSOT` (`INV-PAY-149`, `INV-PAY-186`): what one card refund row's runner would send, and, for a superseded intent's refund that keeps no
 * plan, what its charge's ledger leaves it to give back. The re-arm, the owed figure of a held row and an officer's answer all read it here.
 * Pure: no transaction, lock or provider.
 */
import { heldOnUnexplainedRefund } from "@/lib/card-refund-hold-refunds";
import { attributeRecordedRefunds, cardRefundsAttributedByOperation, isCountedCardRefund, parseRefundAllocationPlan, type CardRefundAttributionRow } from "@/lib/open-card-refund-owed";
import { refundHeadroomIncrementCents } from "@/lib/refund-headroom";

/** What a re-arm's send is read from: the row's stored plan, or a superseded intent's own charge (review S1). */
export interface ReArmedRow {
  type: string;
  paymentId: string;
  amountCents: number;
  allocationPlan: unknown;
  paymentTransactionId?: string | null;
  /** A superseded intent's charge, as its runner reads it; null or absent where unknown. Another payment's is ignored. */
  paymentTransaction?: SupersededCharge | null;
}

/** A superseded intent's charge, as its refund's settlements read it. */
export interface SupersededCharge {
  paymentId: string;
  amountCents: number;
  refundedAmountCents: number;
}

/** The row's charge, only while it is on the row's own payment (review R2: one rule for the list, the re-arm and the close). */
export function ownCharge(operation: Pick<ReArmedRow, "paymentId" | "paymentTransaction">): SupersededCharge | null {
  const charge = operation.paymentTransaction;
  return charge && charge.paymentId === operation.paymentId ? charge : null;
}

/** A superseded intent's refund with no stored plan: its runner sizes one request on its charge's ledger (S1). */
export function isSizedOnLedger(operation: Pick<ReArmedRow, "type" | "allocationPlan">): boolean {
  return operation.type === "REFUND_SUPERSEDED_PAYMENT" && !parseRefundAllocationPlan(operation.allocationPlan)?.length;
}

/**
 * #4368 review F1, S1: what the runner would send for a re-armed row.
 *
 * - A stored plan: every slice not marked `madeRefundId`, at its whole amount
 *   (`refundPlanOrRetryRefusals`, `processBookingModificationRefundOperation`).
 * - A superseded intent's refund with no plan: one request its runner sizes on
 *   the ledger after the preflight records Stripe's refunds - what its charge
 *   still holds, up to its amount (`refundHeadroomIncrementCents`,
 *   `processRefundSupersededPaymentOperation`). Read under the Payment row by
 *   the re-arm; any refund recorded after only lowers it.
 * - Any other row with no plan (a legacy booking modification's, whose runner
 *   derives its plan at the time), or a superseded one whose charge is not
 *   known: null - it cannot be checked.
 */
export function reArmWouldSendCents(operation: ReArmedRow): number | null {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  if (plan && plan.length > 0) return plan.reduce((sum, slice) => sum + (slice.madeRefundId ? 0 : slice.amountCents), 0);
  const charge = ownCharge(operation);
  if (operation.type === "REFUND_SUPERSEDED_PAYMENT" && charge) return refundHeadroomIncrementCents(charge, operation.amountCents);
  return null;
}

/**
 * `INV-SSOT` (ALP-1242): what a row sized on its charge's ledger still has to give back, where its charge can say: what the charge still holds,
 * as its runner sizes it. Money that went back before the row was raised is the member's already. Null where the row is sized another way,
 * its charge holds nothing, or what that charge gave back may have paid another debt, so what it holds may not be what the member is owed: the
 * owed figure gives a refund on it to another row, by a mark or by its amount, or some of it went back another way than by card.
 */
export function leftOnItsCharge(payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string }): number | null {
  const sends = isSizedOnLedger(operation) ? reArmWouldSendCents(operation) : null;
  if (sends === null || sends === 0) return null;
  const gaveBack = payment.refunds.filter((refund) => refund.paymentTransactionId === operation.paymentTransactionId && isCountedCardRefund(refund));
  if (gaveBack.reduce((sum, { amountCents }) => sum + amountCents, 0) !== ownCharge(operation)!.refundedAmountCents) return null;
  const others = [...cardRefundsAttributedByOperation(payment)].filter(([id]) => id !== operation.id).flatMap(([, refunds]) => refunds.map(({ stripeRefundId }) => stripeRefundId));
  return gaveBack.some(({ stripeRefundId }) => others.includes(stripeRefundId)) ? null : sends;
}

/**
 * What such a row was raised to give back, for an answer to cut: that, and what refunds on its own charge have paid of it since: an answer
 * takes off, and marks, those an officer said repaid the row, and no goodwill. The row's whole amount where its charge cannot say.
 */
export function askedOfItsCharge(payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string }): number {
  const left = leftOnItsCharge(payment, operation);
  if (left === null) return operation.amountCents;
  let paidSinceCents = 0;
  attributeRecordedRefunds(payment, (_refund, { id }, _slice, cents) => {
    if (id === operation.id) paidSinceCents += cents;
  });
  return Math.min(operation.amountCents, left + paidSinceCents);
}

/** `leftOnItsCharge`, only while the row waits for an officer to explain a hand-made refund: what the row, its answers and its bank close all say it owes. */
export const heldSendCents = (payment: CardRefundAttributionRow, operation: ReArmedRow & { id: string; lastError: string | null }): number | null =>
  heldOnUnexplainedRefund(operation.lastError) ? leftOnItsCharge(payment, operation) : null;
