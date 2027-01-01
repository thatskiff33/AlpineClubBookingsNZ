/**
 * ALP-1270 (`INV-INT-058`, `INV-PAY-194`): A CANCELLED BOOKING'S INVOICE THAT MAY
 * BE IN XERO IS NOT CLOSED AS "NOTHING OWED" UNSEEN.
 *
 * Nothing is owed, so no invoice is raised. But an earlier send of this row may
 * have made one, and closing the row would lose the only sign of it. So the app
 * looks in Xero by the booking's reference first. None there: the row may close.
 * One there, or Xero could not be asked: the row fails again under the same code,
 * still held, and asks an officer for the invoice's number.
 */
import { getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { prisma } from "@/lib/prisma";
import { bookingInvoiceReference } from "@/lib/xero-booking-invoice-reference";
import { cancelledInvoiceStatus } from "@/lib/xero-cancelled-invoice-status";
import { findXeroInvoicesByReference } from "@/lib/xero-invoices-by-reference";
import { endedWithoutAnAnswer } from "@/lib/xero-operation-error-codes";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { CancelledBookingInvoiceInDoubtError } from "@/lib/xero-unrecorded-booking-invoice";
import logger from "@/lib/logger";

/** Throws unless the claimed row's earlier send is known to have left no live invoice in Xero. */
export async function assertCancelledBookingInvoiceNotInXero(bookingId: string, claim: XeroOperationClaim | null | undefined): Promise<void> {
  if (!claim) return;
  // An officer's Retry claims the failed row itself, which keeps its code while it runs.
  const row = await prisma.xeroSyncOperation.findUnique({ where: { id: claim.id }, select: { lastErrorCode: true } });
  if (!row || !endedWithoutAnAnswer(row.lastErrorCode)) return;
  const reference = bookingInvoiceReference(bookingId);
  let found;
  try {
    found = await findXeroInvoicesByReference(await getAuthenticatedXeroClient(), reference, { workflow: "createXeroInvoiceForBooking", context: `find invoice of cancelled booking ${bookingId}` });
  } catch (error) {
    logger.warn({ err: error, bookingId, operationId: claim.id }, "Xero could not be asked for a cancelled booking's invoice, so its operation stays open (ALP-1270)");
    throw new CancelledBookingInvoiceInDoubtError(reference, null, { cause: error });
  }
  const live = found.filter((invoice) => cancelledInvoiceStatus(invoice.status) === null);
  if (live.length > 0) throw new CancelledBookingInvoiceInDoubtError(reference, live.map((invoice) => invoice.invoiceNumber ?? invoice.invoiceID ?? "with no number"));
}
