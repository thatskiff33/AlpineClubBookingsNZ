/**
 * #5721: the `INVOICE_PAYMENT` link from a booking's Payment to the card
 * payment recorded against its primary invoice, built once for the two runs
 * that close a booking-invoice operation: the run that raised the invoice and
 * sent the payment (from Xero's response), and the replay that meets the
 * invoice already raised. A replay sends no payment and never asks Xero for
 * one; it links the payment the raising run recorded locally, from one of two
 * places, in this order:
 *
 * - the payment the raising run kept on the row's stored outcome: a cooldown
 *   give-back keeps it (`handBackWaitingInvoiceRun`);
 * - else the capture receipt's manifest under the payment's one key
 *   (`primaryInvoicePaymentKey`), which the raising run records even when it
 *   fails. A FAILED row needs it: the outbox's own failure write replaces the
 *   handler's `{ error, payment }` with the error alone.
 *
 * LIMIT: where neither holds the payment, no link is written and the inbound
 * invoice sync derives it when Xero next reports the invoice. The manifest is
 * missing when its own write failed (logged, never thrown), when the run could
 * not read which capture the cash came from, or when Xero's response carried no
 * cents and the run sent none (a payment found already on the invoice).
 *
 * A payment shown to belong to another invoice (the invoice pointer cleared and
 * the invoice raised again, `admin-payment-invoice-service.ts`) is never linked
 * under this one. Both links are written by the operation's completion through
 * `upsertXeroObjectLink`; replay and repair only fill missing links.
 */
import { readRecordedPrimaryInvoicePayment } from "@/lib/capture-receipt-senders";
import logger from "@/lib/logger";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { INVOICE_PAYMENT_ROLE } from "@/lib/xero-inbound/object-links";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import { invoicePaymentLinkMetadata } from "@/lib/xero-payment-link-metadata";
import type { XeroObjectLinkInput } from "@/lib/xero-sync";

export function primaryInvoicePaymentLinks(
  payment: { id: string; amountCents: number },
  invoiceId: string,
  sent: unknown,
): XeroObjectLinkInput[] {
  const recorded = asRecord(sent);
  const paymentId = readString(recorded?.paymentID);
  if (!paymentId) return [];
  const amountCents = providerAmountToCents(readNumber(recorded?.amount)) ?? payment.amountCents;
  return paymentLink(payment.id, invoiceId, paymentId, readString(recorded?.invoiceNumber), amountCents);
}

export function recoveredPrimaryInvoicePaymentLinks(
  payment: { id: string; amountCents: number },
  invoiceId: string,
  sent: unknown,
): XeroObjectLinkInput[] {
  return createOnly(primaryInvoicePaymentLinks(payment, invoiceId, sent));
}

function paymentLink(
  localPaymentId: string,
  invoiceId: string,
  paymentId: string,
  invoiceNumber: string | null,
  amountCents: number,
): XeroObjectLinkInput[] {
  return [
    {
      localModel: "Payment",
      localId: localPaymentId,
      xeroObjectType: "PAYMENT",
      xeroObjectId: paymentId,
      xeroObjectNumber: invoiceNumber,
      role: INVOICE_PAYMENT_ROLE,
      metadata: invoicePaymentLinkMetadata({ invoiceId, amountCents }),
    },
  ];
}

/**
 * The replay's link: the payment the raising run recorded (see the module
 * comment), written create-only. A link already recorded for that payment,
 * by the first run, an earlier replay, the PARTIAL repair or the inbound sync,
 * keeps its metadata and its activity, so one the inbound sync retired is never
 * reactivated (#4531). Where no link is written, its absence is harmless on
 * this path: a replay that gets this far closes its row SUCCEEDED, so the
 * PARTIAL repair never runs on it. One whose card payment failed or went
 * unanswered leaves its row PARTIAL first, and that repair looks on the invoice
 * in Xero before it pays (ALP-1300, `xero-unfinished-card-invoice.ts`).
 */
export async function replayedPrimaryInvoicePaymentLinks(
  payment: { id: string; amountCents: number },
  invoiceId: string,
  stored: unknown,
): Promise<XeroObjectLinkInput[]> {
  const kept = asRecord(stored);
  const keptPaymentId = readString(kept?.paymentID);
  const keptInvoiceId = readString(asRecord(kept?.invoice)?.invoiceID);
  if (keptPaymentId && keptInvoiceId) return keptInvoiceId === invoiceId ? recoveredPrimaryInvoicePaymentLinks(payment, invoiceId, kept) : invoiceMismatch(invoiceId, keptInvoiceId, keptPaymentId);
  const receipt = await readRecordedPrimaryInvoicePayment(payment.id);
  if (keptPaymentId) {
    // Kept without its invoice: the receipt, where it records this payment, says which invoice it was sent against.
    if (receipt?.providerPaymentId === keptPaymentId && receipt.invoiceId !== invoiceId) return invoiceMismatch(invoiceId, receipt.invoiceId, keptPaymentId);
    return recoveredPrimaryInvoicePaymentLinks(payment, invoiceId, kept);
  }
  if (!receipt) return [];
  if (receipt.invoiceId !== invoiceId) return invoiceMismatch(invoiceId, receipt.invoiceId, receipt.providerPaymentId);
  // A conflicting receipt has no cents: the Payment fallback may differ after a refund. No card reader uses this amount; inbound sync replaces it.
  return createOnly(paymentLink(payment.id, invoiceId, receipt.providerPaymentId, null, receipt.amountCents ?? payment.amountCents));
}

function invoiceMismatch(invoiceId: string, recordedInvoiceId: string | null, paymentId: string): XeroObjectLinkInput[] {
  logger.warn({ invoiceId, recordedInvoiceId, paymentId }, "Skipped replay payment link: recorded invoice does not match the current invoice");
  return [];
}

function createOnly(links: XeroObjectLinkInput[]): XeroObjectLinkInput[] {
  return links.map((link) => ({ ...link, createOnly: true }));
}
