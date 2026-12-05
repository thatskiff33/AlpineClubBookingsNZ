/**
 * #5721: the `INVOICE_PAYMENT` link from a booking's Payment to the card
 * payment recorded against its primary invoice, built once for the two runs
 * that close a booking-invoice operation: the run that raised the invoice and
 * sent the payment (from Xero's response), and the replay that meets the
 * invoice already raised (from the payment that run stored on the row, kept
 * through a give-back or a failure). A replay sends no payment, so the stored
 * one is the only id it has: none stored, no link, and Xero is never asked.
 * Both are written by the operation's completion through `upsertXeroObjectLink`
 * (unique on Payment, payment id and role).
 */
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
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

/**
 * The replay's links: the stored payment's, only while no link for it exists.
 * One that does was written by the first run, an earlier replay, the PARTIAL
 * repair or the inbound sync, and its state is theirs: rewriting it would set
 * it active and drop the status the inbound sync recorded, so a payment Xero
 * since deleted would read as money held again (#4531). A failed read writes
 * nothing; no reader treats the link's absence as unpaid, and the inbound
 * invoice sync derives it when Xero next reports the invoice.
 */
export async function unrecordedPrimaryInvoicePaymentLinks(
  payment: { id: string; amountCents: number },
  invoiceId: string,
  stored: unknown,
): Promise<XeroObjectLinkInput[]> {
  const links = primaryInvoicePaymentLinks(payment, invoiceId, stored);
  const [link] = links;
  if (!link) return [];
  try {
    const recorded = await prisma.xeroObjectLink.findFirst({
      where: { localModel: link.localModel, localId: link.localId, xeroObjectType: link.xeroObjectType, xeroObjectId: link.xeroObjectId, role: link.role },
      select: { id: true },
    });
    return recorded ? [] : links;
  } catch (error) {
    logger.error({ err: error, paymentId: payment.id, xeroPaymentId: link.xeroObjectId }, "Could not read whether the replayed invoice's card payment is linked; no link is written");
    return [];
  }
}
