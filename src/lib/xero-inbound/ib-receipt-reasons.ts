/**
 * What a bank-transfer PRIMARY receipt's `reason` says about its figure
 * (#3979, `INV-PAY-125`, `INV-PAY-126`): recorded from the invoice's cash, or
 * at the stored figure the payment was born with. A leaf, read by the inbound
 * settle (`settle-from-cash.ts`), the refunded-total decision
 * (`linked-refunded-total.ts`) and the Xero repair tool, so none of them
 * imports another for it.
 */
import { PaymentSource, PaymentTransactionKind, type PaymentStatus } from "@prisma/client";
import { PART_PAYMENT_RECOGNISED_REASON } from "@/lib/part-payment-recognition-reason";
import { isCapturedTransactionStatus, LEGACY_PRIMARY_BACKFILL_REASON } from "@/lib/payment-transaction-status";

/**
 * The `reason` on a bank-transfer PRIMARY receipt the settle recorded at the
 * invoice's cash. The refunded-total repair reads it (`INV-PAY-126`): an invoice
 * correction counts as refunded only against a receipt recorded at the stored
 * figure (before #3979, or kept), never against one recorded from cash.
 */
export const IB_RECEIPT_FROM_CASH_REASON = "xero_invoice_paid_cash";

/** The `reason` on a PRIMARY receipt the settle creates when none exists and it keeps the stored figure. */
export const IB_RECEIPT_KEPT_REASON = "xero_invoice_paid_reconciliation";

/**
 * The `reason` on the further PRIMARY receipt written for a later bank transfer
 * on a cancelled booking's invoice (ALP-1117, `later-cash-hand-back.ts`). It
 * holds only the cash beyond the first receipt, so it says nothing about
 * whether that first receipt still includes the corrected amount.
 */
export const IB_LATER_CASH_REASON = "xero_invoice_later_cash";

/**
 * ALP-1136 (`INV-PAY-188`): what the `reason` of a late transfer's receipt starts
 * with once officers said its money never arrived
 * (`late-cash-never-arrived.ts`). The receipt then holds 0 cents. The reason it
 * had follows the colon, so putting the task back can restore it.
 */
export const IB_NEVER_ARRIVED_REASON = "xero_invoice_cash_never_arrived";

export const neverArrivedReceiptReason = (reason: string | null) => (reason === null ? IB_NEVER_ARRIVED_REASON : `${IB_NEVER_ARRIVED_REASON}:${reason}`);

/** Whether a receipt was set to 0 because its money never arrived. */
export const isNeverArrivedReceipt = (row: { reason: string | null }) => row.reason?.split(":")[0] === IB_NEVER_ARRIVED_REASON;

/** The reason a receipt had before it was set to 0, or its own when it never was. */
export function reasonBeforeNeverArrived(reason: string | null): string | null {
  if (reason === IB_NEVER_ARRIVED_REASON) return null;
  return isNeverArrivedReceipt({ reason }) ? reason!.slice(IB_NEVER_ARRIVED_REASON.length + 1) : reason;
}

/**
 * The CANCELLED event's `reason` when a bank transfer arrived with no beds left
 * and the settle cancelled the booking. `organisation-late-cash-audit.ts` finds
 * by it the organisations' bookings such a settle once reported as credited.
 */
export const IB_LATE_CAPACITY_CANCEL_REASON = "Internet Banking payment reconciled after capacity was no longer available.";

/**
 * The reasons a bank-transfer PRIMARY receipt carries when it holds the figure
 * the payment was BORN with, not cash read from Xero: the payment's creation
 * (`booking-create.ts`, the switch to bank transfer), the settle before #3979 or
 * when it keeps the stored figure (`xero_invoice_paid_reconciliation`), the
 * legacy backfill, and none. An explicit allowlist (#3979 final review): any
 * other reason - the cash marker above, a part payment recognised at cancel
 * (`PART_PAYMENT_RECOGNISED_REASON`), an officer's cash - is not a stored
 * figure. Whether it is proved to be the invoice's own bank-transfer cash is
 * `isCashSizedBankReceipt`'s question.
 */
const STORED_FIGURE_RECEIPT_REASONS: ReadonlySet<string | null> = new Set([
  null,
  "internet_banking_booking_payment",
  "internet_banking_switch_at_pay",
  IB_RECEIPT_KEPT_REASON,
  LEGACY_PRIMARY_BACKFILL_REASON,
]);

export function isInternetBankingPrimary(row: { kind: PaymentTransactionKind; source: PaymentSource }): boolean {
  return row.kind === PaymentTransactionKind.PRIMARY && row.source === PaymentSource.INTERNET_BANKING;
}

/**
 * #3979 (`INV-PAY-126`): whether an invoice correction still counts as refunded
 * against this payment - a bank-transfer PRIMARY receipt is captured, and every
 * captured one holds the stored figure (`STORED_FIGURE_RECEIPT_REASONS`). Such a
 * receipt is the figure the payment was born with (settled before #3979, or
 * kept by the settle), so it still includes the corrected amount, and counting
 * the correction keeps the payment's net at the cash. A payment never
 * captured, or with a cash-sized receipt, never counts one. A later transfer's
 * own receipt (`IB_LATER_CASH_REASON`) is left out of the question, and so is one
 * whose money never arrived (`isNeverArrivedReceipt`), which holds nothing: the
 * other receipts still answer it. Pure, over the payment's rows: the refunded-total
 * repair and the Xero repair tool both read it.
 */
export function receiptCountsInvoiceCorrections(
  rows: ReadonlyArray<{ kind: PaymentTransactionKind; source: PaymentSource; status: PaymentStatus; reason: string | null }>,
): boolean {
  const receipts = rows.filter((row) => isCapturedInternetBankingPrimary(row) && row.reason !== IB_LATER_CASH_REASON && !isNeverArrivedReceipt(row));
  return receipts.length > 0 && receipts.every((row) => STORED_FIGURE_RECEIPT_REASONS.has(row.reason));
}

/**
 * ALP-1136: the same question of one receipt set to 0 because its money never
 * arrived: whether the cents it held included the invoice's corrections.
 */
export function neverArrivedReceiptCountedCorrections(row: { kind: PaymentTransactionKind; source: PaymentSource; status: PaymentStatus; reason: string | null }): boolean {
  return receiptCountsInvoiceCorrections([{ ...row, reason: reasonBeforeNeverArrived(row.reason) }]);
}

/**
 * A captured bank-transfer PRIMARY receipt: the one row filter both
 * `receiptCountsInvoiceCorrections` and `isStoredFigureBankReceipt` apply
 * before asking about the stored figure, so it is written once.
 */
export function isCapturedInternetBankingPrimary(row: {
  kind: PaymentTransactionKind;
  source: PaymentSource;
  status: PaymentStatus;
}): boolean {
  return isInternetBankingPrimary(row) && isCapturedTransactionStatus(row.status);
}

/**
 * #4069 (`INV-PAY-159`): a captured bank-transfer PRIMARY receipt holding the
 * figure its payment was born with (`STORED_FIGURE_RECEIPT_REASONS`), not cash
 * read from Xero. The cash-cover reader (`booking-cash-evidence.ts`) cannot
 * prove what such a receipt took, so it reads it as unknown.
 */
export function isStoredFigureBankReceipt(row: {
  kind: PaymentTransactionKind;
  source: PaymentSource;
  status: PaymentStatus;
  reason: string | null;
}): boolean {
  return isCapturedInternetBankingPrimary(row) && STORED_FIGURE_RECEIPT_REASONS.has(row.reason);
}

/**
 * The reasons a bank-transfer PRIMARY receipt carries when its figure IS cash
 * read from Xero: the paid invoice's, a part payment's the cancel recognised,
 * a later transfer's. An allowlist of its own, not the rest of the one above: a
 * reason neither names says nothing about what the invoice held.
 */
const CASH_SIZED_RECEIPT_REASONS: ReadonlySet<string | null> = new Set([IB_RECEIPT_FROM_CASH_REASON, PART_PAYMENT_RECOGNISED_REASON, IB_LATER_CASH_REASON]);

/** ALP-1131 (`INV-PAY-184`): a captured bank-transfer PRIMARY receipt whose figure is proved to be cash. */
export function isCashSizedBankReceipt(row: {
  kind: PaymentTransactionKind;
  source: PaymentSource;
  status: PaymentStatus;
  reason: string | null;
}): boolean {
  return isCapturedInternetBankingPrimary(row) && CASH_SIZED_RECEIPT_REASONS.has(row.reason);
}
