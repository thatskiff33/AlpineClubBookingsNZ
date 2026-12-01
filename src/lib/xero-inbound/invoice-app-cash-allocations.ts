/**
 * #5204: what the app itself has allocated to a booking's invoice from Xero
 * overpayments and prepayments, for the readers of that invoice's cash
 * (`invoice-cash-evidence.ts`). Overpayment-backed member credit spent on a
 * booking sits on its invoice as an overpayment allocation, exactly as money
 * an operator applied in bank reconciliation does. Read as cash it would be
 * counted twice: once as the credit the member spent, and again as a receipt
 * the cancel refunds, the hold expiry keeps the booking for, or the paid
 * settle records.
 *
 * The figure is every cent the booking's slices hold or are still returning,
 * confirmed in Xero or not: a slice is written before Xero is asked to
 * allocate it and settled only after Xero has removed it, so the figure is
 * never below what Xero holds for the app. The engine allocates to the
 * payment's own invoice only (`Payment.xeroInvoiceId`), never to a
 * supplementary, group or organiser invoice.
 */
import type { Invoice } from "xero-node";
import { prisma } from "@/lib/prisma";
import { NO_APP_CASH_ALLOCATIONS, type AppCashAllocations } from "./invoice-cash-evidence";

/**
 * For a caller that knows the booking and reads its invoice from Xero next:
 * read first, so a return that finishes in between cannot turn the allocation
 * Xero still listed into cash.
 */
export async function loadBookingAppCashAllocations(bookingIds: readonly string[]): Promise<AppCashAllocations> {
  if (bookingIds.length === 0) return NO_APP_CASH_ALLOCATIONS;
  const slices = await prisma.memberCreditCashAllocation.findMany({
    where: { appliedToBookingId: { in: [...bookingIds] } },
    select: { heldCents: true, returningCents: true, xeroCashCredit: { select: { xeroDocumentId: true } } },
  });
  if (slices.length === 0) return NO_APP_CASH_ALLOCATIONS;
  const cents = new Map<string, number>();
  for (const slice of slices) {
    const documentId = slice.xeroCashCredit.xeroDocumentId;
    cents.set(documentId, (cents.get(documentId) ?? 0) + slice.heldCents + slice.returningCents);
  }
  return cents;
}

/**
 * For a caller handed an invoice it did not read itself (the inbound paid
 * event). No query unless the invoice lists an overpayment or a prepayment.
 */
export async function loadInvoiceAppCashAllocations(
  invoice: Pick<Invoice, "invoiceID" | "overpayments" | "prepayments">,
): Promise<AppCashAllocations> {
  if (!invoice.invoiceID || (invoice.overpayments?.length ?? 0) + (invoice.prepayments?.length ?? 0) === 0) {
    return NO_APP_CASH_ALLOCATIONS;
  }
  const payments = await prisma.payment.findMany({ where: { xeroInvoiceId: invoice.invoiceID }, select: { bookingId: true } });
  return loadBookingAppCashAllocations(payments.map((payment) => payment.bookingId));
}
