/**
 * What the Xero Operations repair of a PARTIAL invoice create records as paid
 * (`xero-operation-retry.ts`): the invoice total read from the stored payloads
 * and, for a primary booking invoice, the cash its create stored (#4010); and
 * how the repaired row is closed (#4256).
 */
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { readXeroInvoiceOperationOutcome } from "@/lib/xero-booking-invoice-outcome";
import { isRecordedBookingInvoicePayment } from "@/lib/xero-inbound/object-links";
import { asArray, asRecord, readNumber } from "@/lib/xero-json";
import { readPaymentLinkAmountCents } from "@/lib/xero-payment-link-metadata";
import {
  parsePrimaryInvoiceFeeAtLink,
  paymentsOnNamedInvoiceBeforeLink,
  PRIMARY_INVOICE_NOTHING_LEFT_DUE_REASON,
} from "@/lib/xero-primary-invoice-fee-at-link";

/**
 * The invoice's total: Xero's response total, else the sum of the request's
 * lines; null when neither can be read. A supplementary invoice's cash.
 */
export function readStoredInvoiceTotalCents(
  operation: { requestPayload: unknown; responsePayload: unknown },
): number | null {
  const responsePayload = asRecord(operation.responsePayload);
  const invoiceResponse = asRecord(responsePayload?.invoice);
  const responseInvoice = asRecord(asArray(invoiceResponse?.invoices)[0]);
  const responseTotalCents = providerAmountToCents(readNumber(responseInvoice?.total));
  if (responseTotalCents !== null) {
    return responseTotalCents;
  }

  const requestPayload = asRecord(operation.requestPayload);
  const requestInvoice = asRecord(asArray(requestPayload?.invoices)[0]);
  const lineItems = asArray(requestInvoice?.lineItems)
    .map(asRecord)
    .filter((value): value is Record<string, unknown> => Boolean(value));

  if (lineItems.length === 0) {
    return null;
  }

  const totalCents = lineItems.reduce((sum, lineItem) => {
    const quantity = readNumber(lineItem.quantity) ?? 1;
    const unitAmount = readNumber(lineItem.unitAmount);
    if (unitAmount === null) {
      return sum;
    }

    // `unitAmount * quantity` first, then the cents boundary — the same
    // left-to-right evaluation the inline `Math.round(unitAmount * quantity *
    // 100)` performed, so the stored-total comparison is unchanged (#2685).
    const lineTotalCents = providerAmountToCents(unitAmount * quantity);
    return lineTotalCents === null ? sum : sum + lineTotalCents;
  }, 0);

  return totalCents > 0 || lineItems.some((lineItem) => readNumber(lineItem.unitAmount) === 0)
    ? totalCents
    : null;
}

/**
 * The Stripe cash the Xero Operations repair of a PARTIAL primary-invoice
 * create records (#4010): the payment that create tried to write, which it
 * stored with the invoice link. Never the invoice total, which on a card
 * booking with applied account credit overstates the card cash and leaves the
 * credit allocation nothing to settle; and never the stored invoice cash
 * alone, which is floored at an earlier unmatched payment already on the
 * invoice. Fallbacks, by the record's age (see `parsePrimaryInvoiceFeeAtLink`):
 * attempted payment, else stored cash (before #4010), else the total (before
 * #3955).
 */
export function primaryInvoiceRepairCashCents(
  requestPayload: unknown,
  xeroInvoiceId: string,
  invoiceTotalCents: number,
): number {
  const atLink = parsePrimaryInvoiceFeeAtLink(requestPayload, xeroInvoiceId);
  return atLink?.primaryInvoiceAttemptedCashCents ?? atLink?.primaryInvoiceCashCents ?? invoiceTotalCents;
}

/**
 * The skip reason and officer message for a repair that records no payment.
 * `creditTookAllCash` (a primary invoice whose stored cash is zero though its
 * total is not) is defensive: a create that skipped its payment says so with
 * `paymentSkipped`, which refuses the repair before this is reached, so the
 * path is effectively unreachable today.
 */
export function zeroCashRepairOutcome(repair: {
  linkRole: string;
  creditTookAllCash?: boolean;
}): { skipReason: string; message: string } {
  if (repair.creditTookAllCash) {
    return {
      skipReason: PRIMARY_INVOICE_NOTHING_LEFT_DUE_REASON,
      message:
        "Marked Xero booking invoice as repaired without payment recording: its applied account credit leaves no card cash to record.",
    };
  }
  const invoice = repair.linkRole === "INVOICE_PAYMENT" ? "booking" : "supplementary";
  return {
    skipReason: "Zero-total invoice does not require Xero payment recording.",
    message: `Marked zero-total Xero ${invoice} invoice as repaired without payment recording.`,
  };
}

/**
 * #4256: the completion of a claimed PARTIAL invoice row whose payment leg the
 * repair settled. SUCCEEDED, unless the invoice email also failed: the repair
 * sends no email, so the row stays PARTIAL for that, which the retry fence then
 * refuses to repair as a payment again.
 */
export const PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE =
  "The payment is now recorded in Xero, but the invoice email still failed. Send the invoice from Xero.";

export function repairedPartialInvoiceCompletion(
  operation: { responsePayload: unknown; xeroObjectNumber: string | null },
  invoiceId: string,
  paymentOutcome: Record<string, unknown>,
) {
  const emailStillFailed = readXeroInvoiceOperationOutcome(operation.responsePayload)?.invoiceEmailFailed;
  return {
    status: emailStillFailed ? ("PARTIAL" as const) : ("SUCCEEDED" as const),
    responsePayload: { ...(asRecord(operation.responsePayload) ?? {}), paymentError: null, ...paymentOutcome },
    xeroObjectType: "INVOICE",
    xeroObjectId: invoiceId,
    xeroObjectNumber: operation.xeroObjectNumber,
    // The payment fault's message would be stale; say what is left instead.
    ...(emailStillFailed ? { lastErrorMessage: PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE } : {}),
  };
}

/**
 * #4256: the payment an earlier run of THIS repair already recorded against the
 * invoice, read from its links, or null. The inbound sync links every payment
 * Xero reports on the invoice (a hand or bank-feed one, a part payment, one
 * since DELETED), so a link counts only when it is live money
 * (`isRecordedBookingInvoicePayment`) for this invoice at exactly the repair's
 * amount, read in either stored shape (`readPaymentLinkAmountCents`, #5749).
 * Anything else is not this payment, and the repair pays under its idempotency
 * key as before. ALP-1198: nor is a payment that was on an invoice an officer
 * named before the app linked it, though it is of the same amount
 * (`requestPayload` is the row's stored request).
 */
export function recordedRepairPayment(
  links: Array<{ xeroObjectId: string; xeroObjectType: string; role: string | null; metadata: unknown }>,
  repair: { invoiceId: string; amountCents: number },
  requestPayload?: unknown,
): { paymentId: string; amountCents: number } | null {
  const notThese = paymentsOnNamedInvoiceBeforeLink(requestPayload);
  for (const link of links) {
    if (!isRecordedBookingInvoicePayment(link) || notThese.includes(link.xeroObjectId)) continue;
    const metadata = asRecord(link.metadata);
    if (metadata?.invoiceId !== repair.invoiceId) continue;
    const amountCents = readPaymentLinkAmountCents(metadata);
    if (amountCents === repair.amountCents) return { paymentId: link.xeroObjectId, amountCents };
  }
  return null;
}
