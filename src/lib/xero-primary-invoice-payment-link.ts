/**
 * #5721: the `INVOICE_PAYMENT` link from a booking's Payment to the card
 * payment recorded against its primary invoice, built once for the two runs
 * that close a booking-invoice operation: the run that raised the invoice and
 * sent the payment (from Xero's response), and the replay that meets the
 * invoice already raised (from the payment that run stored on the row, kept
 * through a give-back or a failure). A replay sends no payment, so the stored
 * one is the only id it has: none stored, no link, and Xero is never asked.
 * Both are written by the operation's completion through `upsertXeroObjectLink`
 * (unique on Payment, payment id and role), so a second replay rewrites the
 * same row rather than adding one.
 */
import { INVOICE_PAYMENT_ROLE } from "@/lib/xero-inbound/object-links";
import { asRecord, readNumber, readString } from "@/lib/xero-json";
import type { XeroObjectLinkInput } from "@/lib/xero-sync";

export function primaryInvoicePaymentLinks(
  payment: { id: string; amountCents: number },
  invoiceId: string,
  sent: unknown,
): XeroObjectLinkInput[] {
  const recorded = asRecord(sent);
  const paymentId = readString(recorded?.paymentID);
  if (!paymentId) return [];
  return [
    {
      localModel: "Payment",
      localId: payment.id,
      xeroObjectType: "PAYMENT",
      xeroObjectId: paymentId,
      xeroObjectNumber: readString(recorded?.invoiceNumber),
      role: INVOICE_PAYMENT_ROLE,
      metadata: { invoiceId, amount: readNumber(recorded?.amount) ?? payment.amountCents / 100 },
    },
  ];
}
