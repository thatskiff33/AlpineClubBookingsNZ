import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { isNeverArrivedReceipt } from "@/lib/xero-inbound/ib-receipt-reasons";
import { addFinding } from "./xero-booking-repair-findings";
import type { BookingClassificationContext, MutableFinding } from "./xero-booking-repair-types";

type RepairPayment = NonNullable<BookingClassificationContext["booking"]["payment"]>;

/**
 * #3639 review F6: why a cancelled booking has no invoice-clearing credit note,
 * once cash retired it. The one home of this finding; the caller decides that
 * cash did.
 *
 * ALP-1136 (`INV-PAY-186`): that cash can turn out to be a mistake in Xero. Its
 * receipt then holds nothing, but the note it retired is not raised again here,
 * so an officer is told to.
 */
export function addRetiredClearingNoteFinding(findings: MutableFinding[], payment: Pick<RepairPayment, "id" | "transactions">, invoiceId: string): void {
  const cashNeverArrived =
    payment.transactions.some(isNeverArrivedReceipt) &&
    !payment.transactions.some((row) => isCapturedTransactionStatus(row.status) && row.amountCents > 0);
  addFinding(findings, {
    code: "MANUAL_REVIEW_REQUIRED",
    severity: cashNeverArrived ? "warning" : "info",
    summary: cashNeverArrived
      ? "An officer closed this cancelled booking's late bank transfer as money that never arrived, after it had retired the invoice-clearing credit note. If the mistaken payment is no longer on the invoice in Xero and nothing else has paid it, the invoice is unpaid again: raise its credit note in Xero by hand."
      : "Cash was recorded on this cancelled booking's invoice, so its invoice-clearing credit note was retired and no such note is owed. This says nothing about money to pay back: if Money to settle has an open task for this booking, it still needs doing.",
    safeToAutoApply: false,
    details: { paymentId: payment.id, invoiceId },
    actionKeys: [],
  });
}
