import type { XeroSyncOperation } from "@prisma/client";

import { bookingWorthCents } from "@/lib/booking-payment-state";
import { prisma } from "@/lib/prisma";
import { storedInvoiceRequestLines } from "@/lib/xero-json";
import { invoiceLineItemsTotalCents } from "@/lib/xero-modification-line-items";
import { buildXeroBookingInvoiceCorrelationKey } from "@/lib/xero-booking-invoice-key";
import { raisePrimaryInvoiceReviewTask } from "@/lib/xero-primary-invoice-review-task";
import { isUnansweredXeroCreate } from "@/lib/xero-unanswered-write";

/**
 * ALP-1198 (`INV-INT-058`): AN OFFICER HAS JUST RESOLVED A BOOKING INVOICE XERO
 * NEVER ANSWERED FOR. A booking changed since then queued an invoice at its new
 * price, and that copy was closed; the resolve now stands for every later one.
 * So nothing else would ever say that the invoice in Xero is for the wrong
 * amount. Where it is, or the booking was cancelled, the treasurer gets the
 * same Xero Operations task a gap found at the link does (#3980).
 *
 * `operation` is the row as read BEFORE the mark. The booking is read after it:
 * an edit that commits first is measured here.
 */
export async function reviewResolvedInvoiceWorth(operation: XeroSyncOperation, resolvedById: string): Promise<void> {
  if (operation.entityType !== "INVOICE" || operation.localModel !== "Payment" || !operation.localId || operation.xeroObjectId !== null || !isUnansweredXeroCreate(operation)) return;
  const payment = await prisma.payment.findUnique({
    where: { id: operation.localId },
    select: { changeFeeCents: true, booking: { select: { id: true, finalPriceCents: true, status: true } } },
  });
  const { storedLines } = storedInvoiceRequestLines(operation.requestPayload);
  if (!payment || !storedLines || operation.correlationKey !== buildXeroBookingInvoiceCorrelationKey(payment.booking.id)) return;

  const { booking } = payment;
  const askedCents = invoiceLineItemsTotalCents(storedLines);
  const worthCents = bookingWorthCents({ finalPriceCents: booking.finalPriceCents, changeFeeCents: payment.changeFeeCents });
  const cancelled = booking.status === "CANCELLED";
  const gapCents = cancelled ? -askedCents : worthCents - askedCents;
  if (gapCents === 0) return;
  await raisePrimaryInvoiceReviewTask({
    kind: gapCents < 0 ? "OVERBILLED" : "UNDERBILLED",
    bookingId: booking.id,
    xeroInvoiceId: null,
    gapCents,
    figures: { resolvedOperationId: operation.id, askedCents, worthCentsNow: worthCents, bookingCancelled: cancelled },
    resolved: { operationId: operation.id, askedCents, worthCents, cancelled },
    createdByMemberId: resolvedById,
  });
}
