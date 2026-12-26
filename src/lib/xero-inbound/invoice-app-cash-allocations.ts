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
 * allocate it and settled only after Xero has removed it, so at any one moment
 * the figure is never below what Xero then holds for the app. An invoice is not
 * read at the same moment, so WHEN the slices are read matters: a return can
 * commit after Xero answered, still listing the allocation, and a spend can
 * after the slices were read. The paid settle therefore reads them on both
 * sides of the invoice and takes the larger for each document (ALP-1131); the
 * readers take no more off a document than Xero lists on it. The engine
 * allocates to the payment's own invoice only (`Payment.xeroInvoiceId`), never
 * to a supplementary, group or organiser invoice.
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
 * The same by the invoice's id alone, for a caller about to read that invoice
 * from Xero: `reconcileXeroInvoice`, which hands it to the paid settle.
 */
export async function loadAppCashAllocationsOfInvoice(invoiceId: string): Promise<AppCashAllocations> {
  const payments = await prisma.payment.findMany({ where: { xeroInvoiceId: invoiceId }, select: { bookingId: true } });
  return loadBookingAppCashAllocations(payments.map((payment) => payment.bookingId));
}

/**
 * For the paid settle, handed an invoice already read: for each document, the
 * larger of `beforeRead` (read before Xero was asked) and what the slices hold
 * now. Now alone would take an allocation returned since for a transfer; before
 * alone, one spent since. It reads nothing now unless the invoice lists an
 * overpayment or a prepayment.
 */
export async function loadInvoiceAppCashAllocations(
  invoice: Pick<Invoice, "invoiceID" | "overpayments" | "prepayments">,
  beforeRead: AppCashAllocations,
): Promise<AppCashAllocations> {
  if (!invoice.invoiceID || (invoice.overpayments?.length ?? 0) + (invoice.prepayments?.length ?? 0) === 0) {
    return NO_APP_CASH_ALLOCATIONS;
  }
  const larger = new Map(await loadAppCashAllocationsOfInvoice(invoice.invoiceID));
  for (const [documentId, cents] of beforeRead) larger.set(documentId, Math.max(cents, larger.get(documentId) ?? 0));
  return larger;
}
