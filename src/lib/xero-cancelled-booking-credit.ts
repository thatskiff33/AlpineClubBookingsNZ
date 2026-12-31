/**
 * ALP-1294 (`INV-PAY-194`): THE ACCOUNT CREDIT A CANCELLED BOOKING WAS PAID WITH,
 * as its Xero invoice sees it. The allocation engine plans nothing new once a
 * cancel settled such a booking (`appliedCreditSettledByCancel`, `INV-PAY-024`),
 * so credit the club kept never pays an invoice raised afterwards by itself: the
 * treasurer allocates it.
 */
import type { Prisma } from "@prisma/client";

import { cardSettleAllocatesAppliedCredit } from "@/lib/xero-primary-invoice-fee-gap";
import {
  bookingAppliedCreditWhere, bookingNetAppliedCreditCents, CANCELLED_BOOKING_STATUS, cancellationCreditRestoreWhere, isCancellationCreditRestoreRow, keptAppliedCreditCents,
} from "@/lib/member-credit-booking-rows";
import { prisma } from "@/lib/prisma";
import { appliedCreditSettledByCancel } from "@/lib/xero-applied-credit-ledger-state";

type Db = Prisma.TransactionClient | typeof prisma;

/** The credit put on a cancelled booking, net, and how much of it the cancellation did not give back. */
async function readCreditOfCancelledBooking(bookingId: string, db: Db): Promise<{ appliedCents: number; keptCents: number }> {
  const rows = await db.memberCredit.findMany({
    where: { OR: [bookingAppliedCreditWhere(bookingId), cancellationCreditRestoreWhere(bookingId)] },
    select: { type: true, amountCents: true, description: true, restoredFromBookingId: true },
  });
  const appliedCents = bookingNetAppliedCreditCents(rows);
  const restoredCreditCents = rows.filter(isCancellationCreditRestoreRow).reduce((sum, row) => sum + row.amountCents, 0);
  return { appliedCents, keptCents: keptAppliedCreditCents({ bookingStatus: CANCELLED_BOOKING_STATUS, appliedCreditCents: appliedCents, restoredCreditCents }) };
}

/** Whether credit was all that paid for the booking, and its cancellation gave every cent of it back. */
export async function cancelGaveBackAllThatPaid(bookingId: string): Promise<boolean> {
  const { appliedCents, keptCents } = await readCreditOfCancelledBooking(bookingId, prisma);
  return appliedCents > 0 && keptCents === 0 && (await appliedCreditSettledByCancel(bookingId, prisma));
}

/**
 * The credit the club kept that the app will not put on the booking's invoice
 * itself. None where the engine still allocates it: beside card money the club
 * holds, or by a captured bank transfer's own allocation operation.
 */
export async function keptCreditLeftToAllocateCents(bookingId: string, db: Db = prisma): Promise<number> {
  const { keptCents } = await readCreditOfCancelledBooking(bookingId, db);
  if (keptCents === 0 || (await appliedCreditSettledByCancel(bookingId, db))) return keptCents;
  const payment = await db.payment.findUnique({ where: { bookingId }, select: { source: true, status: true, amountCents: true, refundedAmountCents: true, creditAppliedCents: true } });
  return !payment || payment.source === "INTERNET_BANKING" || cardSettleAllocatesAppliedCredit(payment) ? 0 : keptCents;
}
