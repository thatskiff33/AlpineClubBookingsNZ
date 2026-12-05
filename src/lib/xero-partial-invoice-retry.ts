/**
 * Whether a PARTIAL invoice-create row on Xero Operations may be repaired as a
 * payment, and what an officer is told when it may not. Moved out of
 * `xero-operation-retry.ts` (#5718) so that file's retry decision stays one
 * call here; the rule and its order are unchanged.
 */
import { readXeroInvoiceOperationOutcome } from "@/lib/xero-booking-invoice-outcome";
import type { RetryableOperation } from "@/lib/xero-operation-retry-requeue-payloads";

/**
 * A PARTIAL membership subscription invoice: raised in Xero, not emailed,
 * either because Xero's email failed (the charge is EMAIL_FAILED) or because
 * the email was withheld on an installation whose role is not confirmed (the
 * charge stays INVOICE_CREATED). Both are re-driven by the charge's Retry on
 * the Subscriptions page, which records the send on the charge. Sending from
 * Xero by hand leaves the charge unsent, and a later Retry emails the member
 * a second time.
 */
export const SUBSCRIPTION_INVOICE_NOT_EMAILED_REASON =
  "This membership fee invoice is in Xero but was not emailed. Use Retry on its charge on the Subscriptions page, " +
  "which asks Xero to email it and records that on the charge. Do not send it from Xero by hand: the charge would " +
  "stay unsent, and a later Retry would email the member a second time. If the error says this installation's " +
  "role is not confirmed, confirm the role first; until then Retry holds the email back again.";

const EMAIL_ONLY_PARTIAL_INVOICE_REASON =
  "This invoice is partial because it was not emailed, not because its payment failed. Recording a payment here would falsely settle an unpaid invoice — send the invoice from Xero instead.";

/**
 * Whether a PARTIAL invoice-create operation is a PAYMENT problem at all.
 *
 * The repair handler for a PARTIAL invoice create is `createXeroPaymentForInvoice`
 * — it records a payment against the invoice. That is right when the payment
 * write is what failed, and dangerous otherwise: an invoice can also be marked
 * PARTIAL because only its EMAIL failed, and every such case is an
 * INTERNET_BANKING booking whose Xero payment is deliberately skipped because
 * the member has not paid yet. Repairing one of those records a bank payment
 * against an unpaid invoice and falsely settles it (#2258 review finding; the
 * hazard predates the switch but the fail-closed email gate routes more traffic
 * into it).
 *
 * Positive evidence only. A payload with a real `paymentError`, or one whose
 * shape we do not recognise, keeps the pre-existing behaviour; the repair is
 * refused only when the payload positively says the payment was skipped or that
 * the fault was the invoice email.
 *
 * #3001: the six payload keys below are read through
 * `readXeroInvoiceOperationOutcome`, which is now their one home, because the
 * officer-facing warning on the booking became a second reader of the same six
 * (`INV-SSOT`). The checks and THEIR ORDER are unchanged — the order is what
 * decides the live cases, as the note inside spells out — and the shared reader
 * deliberately does NOT collapse the three withhold reasons into one, so nothing
 * new is refused here. A key renamed at the writer is now a compile error in one
 * file instead of this fence silently starting to allow what it exists to refuse.
 */
export function partialInvoiceOperationHasPaymentFault(
  operation: Pick<RetryableOperation, "responsePayload">
): boolean {
  const outcome = readXeroInvoiceOperationOutcome(operation.responsePayload);
  if (!outcome) return true;
  if (outcome.paymentFailed) return true;
  if (outcome.paymentSkipped) return false;
  if (outcome.invoiceEmailFailed) return false;
  if (outcome.invoiceEmailWithheldByNoEmails) return false;
  // #2929: the creation-time "do not email the member" withhold is the SAME
  // hazard as the switch above and is checked beside it. `paymentSkipped`
  // normally catches an Internet Banking operation first -- but the
  // no-emails line proves that is not something to rely on, because it is
  // load-bearing on a payload that carries no `paymentSkipped` at all, and the
  // cost of being wrong here is a bank payment recorded against an invoice the
  // member has not paid.
  //
  // WHAT THIS LINE ACTUALLY GOVERNS, stated as strongly as it holds and no
  // stronger. The ORDER above decides the live cases, not this line: a payload
  // carrying `paymentSkipped: true` has already returned, and an
  // `invoiceSendError` has too, so this is reached only by a payload that
  // carries a creation-choice withhold and NEITHER of those. That conjunction
  // is impossible today in two independent ways -- a payment write error needs
  // a captured CARD payment, while this withhold needs an INTERNET_BANKING
  // one; and a creation-choice withhold is a complete, intended outcome that
  // completes the operation SUCCEEDED rather than PARTIAL, so no PARTIAL
  // payload ever carries it. The line therefore has no live traffic at all and
  // is pure defence, exactly like the no-emails line beside it: it is here so
  // that a future payload shape which DOES reach it cannot be repaired into a
  // false settlement.
  if (outcome.invoiceEmailWithheldByCreationChoice) return false;
  return true;
}

/**
 * Why a PARTIAL invoice create is not a payment repair, or `null` when it is
 * one. A subscription invoice has no payment leg to repair, and its email is
 * re-driven from its charge, never by hand in Xero (#5718).
 */
export function partialInvoiceNotRepairableReason(
  operation: Pick<RetryableOperation, "localModel" | "responsePayload">
): string | null {
  if (operation.localModel === "MembershipSubscriptionCharge") return SUBSCRIPTION_INVOICE_NOT_EMAILED_REASON;
  return partialInvoiceOperationHasPaymentFault(operation) ? null : EMAIL_ONLY_PARTIAL_INVOICE_REASON;
}
