import { isBookingOwnAmountOwed } from "@/lib/booking-status";
import { isXeroInvoicingEnabled } from "@/lib/xero-invoicing-guard";
import { readBookingChangeInvoices, type BookingChangeInvoices } from "@/lib/booking-supplementary-invoice-identities";
import type { BookingDetailRecord } from "./load-booking-detail";
import type { BookingDetailViewer } from "./booking-detail-viewer";
import type { BookingDetailEditAccess } from "./booking-detail-edit-access";
import type { BookingDetailPayment } from "./booking-detail-payment";

/**
 * #5528 (`INV-PAY-169`, owner decision 27 Nov 2026, "invoice to follow"): the
 * change invoices the Internet Banking card names beside the primary invoice.
 * Read only where that card renders (the gate `BookingPaymentCards` applies)
 * and the primary invoice is linked, as only then is a change billed on a
 * supplementary invoice of its own. Not for an organiser's place: its change
 * is invoiced to the organiser (`INV-PAY-148`). Null: nothing to show.
 */
export async function loadBookingDetailChangeInvoices({
  booking,
  viewer,
  access,
  payment,
}: {
  booking: BookingDetailRecord;
  viewer: BookingDetailViewer;
  access: BookingDetailEditAccess;
  payment: BookingDetailPayment;
}): Promise<BookingChangeInvoices | null> {
  const ib = payment.internetBankingPayment;
  if (!ib?.xeroInvoiceId || access.isDeleted || !viewer.canManageBooking) return null;
  if (booking.organiserSettled || !isBookingOwnAmountOwed(booking)) return null;
  const read = await readBookingChangeInvoices(booking.id);
  // #5528 review: while the club has Xero off a queued change invoice is not
  // promised (the email's own rule); it is raised only if Xero is still connected.
  const invoices = read.awaitingInvoice && !(await isXeroInvoicingEnabled()) ? { ...read, awaitingInvoice: false } : read;
  return invoices.invoices.length > 0 || invoices.awaitingInvoice ? invoices : null;
}
