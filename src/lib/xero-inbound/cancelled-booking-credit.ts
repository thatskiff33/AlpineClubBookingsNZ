/**
 * What a booking's cancellation settled of its applied credit, as the inbound credit-note repair
 * (`credit-note-repairs.ts`) reads it under the member's credit ledger lock (`INV-PAY-194`).
 */
import type { Prisma } from "@prisma/client";

import { loadBookingClearingCoverage } from "@/lib/invoice-clearing-amount";
import { CANCELLED_BOOKING_STATUS, cancellationCreditRestoreWhere, keptAppliedCreditCents } from "@/lib/member-credit-booking-rows";

/**
 * What the booking's cancellation gave back of its applied credit, or null where it is not cancelled and its
 * credit still follows Xero. Every cancel settles that credit as it commits, whatever else paid for the booking,
 * so the status answers (as `keptAppliedCreditCents`), never the money: `appliedCreditSettledByCancel` says no
 * beside captured money because the allocation engine still has the credit to allocate, and the recorded refund
 * decision is about captured money, which a group organiser's cancel does not record (ALP-1408, `INV-PAY-194`).
 */
export async function restoredCreditAtCancel(tx: Prisma.TransactionClient, bookingId: string): Promise<number | null> {
  const rows = await tx.memberCredit.findMany({ where: cancellationCreditRestoreWhere(bookingId), select: { amountCents: true } });
  if (rows.length) return rows.reduce((sum, row) => sum + row.amountCents, 0);
  const booking = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true } });
  return booking?.status === CANCELLED_BOOKING_STATUS ? 0 : null;
}

/** What the cancellation kept of the applied credit, less what an overpayment still holds of it: no note may allocate that part. */
export async function keptCreditNotesMayHoldCents(tx: Prisma.TransactionClient, bookingId: string, credit: { appliedCents: number; restoredCents: number }): Promise<number> {
  const keptCents = keptAppliedCreditCents({ bookingStatus: CANCELLED_BOOKING_STATUS, appliedCreditCents: credit.appliedCents, restoredCreditCents: credit.restoredCents });
  const { xeroAllocatedCashCreditCents } = await loadBookingClearingCoverage(tx, bookingId);
  return Math.max(0, keptCents - xeroAllocatedCashCreditCents);
}
