/**
 * WHICH PAYMENT OF A GROUP PAID FOR A JOINER (#4521, `INV-PAY-195`, `INV-SSOT`). A group refunded in full can be paid
 * again, and its one settlement row then points at the later payment. Only a card payment can be followed by another: a
 * hand-back leaves a bank-paid settlement `SUCCEEDED`, so the organiser is told it is already settled.
 *
 * So an EARLIER payment is always a card payment, and it was given back whole, joiner by joiner. Every joiner it paid
 * for has a refund debt naming it, and their oldest names the payment that paid for them: a later debt can only be out
 * of the same one, because a joiner given back whole is never paid for again.
 *
 * EXAMPLE. $90.00 by card paid for Ana and Ben, and $45.00 went back for each. Cy joined and the organiser paid $45.00
 * more. Ana's debt names the first payment and the settlement names the second, so the first paid for Ana. Cy has no
 * debt, so the current payment did.
 *
 * Pure. That a named payment did settle the group is another question, and `findGroupCardPaymentOfChild`'s
 * (`organiser-child-refund-source.ts`): it needs the journal's receipts.
 */
import type { PaymentSource, PaymentStatus, Prisma } from "@prisma/client";

import { compareCardRefundOperations } from "@/lib/card-refund-tie-order";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isOrganiserChildRefundKey } from "@/lib/payment-recovery-keys";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";

/** What the rule reads of a joiner's refund debts; any other recovery row may be among them. */
export type JoinerRefundDebt = { id: string; paymentIntentId: string; idempotencyKey: string; createdAt: Date };
export const JOINER_REFUND_DEBT_SELECT = { id: true, paymentIntentId: true, idempotencyKey: true, createdAt: true } as const satisfies Prisma.PaymentRecoveryOperationSelect;

/** A joiner the organiser settled, as the group planner and the trial run read one. */
export const GROUP_CHILD_SIBLING_SELECT = {
  id: true,
  lodgeId: true,
  payment: { select: { amountCents: true, status: true, source: true, transactions: { orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { amountCents: true, status: true, reason: true } } } },
  paymentRecoveryOperations: { orderBy: { id: "asc" }, select: JOINER_REFUND_DEBT_SELECT },
} satisfies Prisma.BookingSelect;

/** A joiner's payment as the share rule reads it, with its own money rows: an organiser-paid joiner has none until an extra is paid. */
export type JoinerPayment = { amountCents: number; transactions: readonly { amountCents: number; status: PaymentStatus; reason: string | null }[] };

/**
 * What the group's one payment took for a joiner: what their payment records, less each extra the organiser paid for them
 * later on an invoice of its own, which the app adds to the same figure. $45.00 in the group's $90.00, then $10.00 for a
 * dearer night: the payment says $55.00 and the share is $45.00.
 */
export const joinerShareCents = (payment: JoinerPayment): number =>
  payment.amountCents - payment.transactions.reduce((sum, row) => sum + (row.reason === ORGANISER_EXTRA_RECEIPT_REASON && isCapturedTransactionStatus(row.status) ? row.amountCents : 0), 0);

type SettlementPayment = { source: PaymentSource; stripePaymentIntentId: string | null };

/** The card payment the joiner's oldest debt to the organiser's card names; null where they have none. */
export function cardPaymentNamedByDebts(debts: readonly JoinerRefundDebt[]): string | null {
  const [oldest] = debts.filter((debt) => isOrganiserChildRefundKey(debt.idempotencyKey)).sort(compareCardRefundOperations);
  return oldest?.paymentIntentId ?? null;
}

/** Whether the settlement is on this card payment now. */
export const isCurrentGroupCardPayment = (settlement: SettlementPayment, paymentIntentId: string): boolean =>
  settlement.source === "STRIPE" && settlement.stripePaymentIntentId === paymentIntentId;

/**
 * Whether a payment the settlement has since moved on from paid for the joiner. A bank settlement that still names a card
 * payment has moved on from nothing: a live bank request clears the name, so its record is damaged, and each joiner is
 * judged by what the settlement says, which the nightly census then reports.
 */
export function paidByEarlierGroupPayment(settlement: SettlementPayment, debts: readonly JoinerRefundDebt[]): boolean {
  if (settlement.source !== "STRIPE" && settlement.stripePaymentIntentId !== null) return false;
  const named = cardPaymentNamedByDebts(debts);
  return named !== null && !isCurrentGroupCardPayment(settlement, named);
}
