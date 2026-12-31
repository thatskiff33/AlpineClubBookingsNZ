/**
 * WHAT A BANK TRANSFER'S XERO NOTES SHOW REFUNDED THAT ITS STORED TOTAL DOES
 * NOT HOLD YET (ALP-1230, `INV-PAY-194`). A note's link commits before the
 * recount that counts it, and closing the refund a note was set against makes
 * that note a refund of its own with no sync to say so. Until the total is
 * decided again, a refund sized on it would give that money back a second time.
 *
 * One figure, off the recount's own reading (`readRecountedRefundedTotal`,
 * `INV-SSOT-001`), corrections included, so what is left alone is exactly what
 * the next recount would store. The recount is loaded only when a live link
 * could count: it closes an import cycle and pulls in hundreds of modules, as
 * `reconcilePaymentAggregates` says.
 */
import { BookingStatus, PaymentSource, type Prisma } from "@prisma/client";
import { hasLiveNoteLink } from "./live-note-link";

type Tx = Prisma.TransactionClient;

/** The cents the notes show beyond the stored total; 0 for a card payment. Reads only, under the locks the caller holds. */
export async function readUncountedNoteRefundCents(db: Tx, paymentId: string): Promise<number> {
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, bookingId: true, source: true, status: true, amountCents: true, refundedAmountCents: true, xeroInvoiceId: true },
  });
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING || !(await hasLiveNoteLink(db, payment))) return 0;
  const rows = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const { readRecountedRefundedTotal } = await import("./recounted-refunded-total");
  const { refundedAmountCents } = await readRecountedRefundedTotal(db, payment, Math.max(0, rows._sum.refundedAmountCents ?? 0));
  return Math.max(0, refundedAmountCents - payment.refundedAmountCents);
}

/**
 * After a refund task of a live booking closes unpaid: a note set against it is now a refund of its own, so the total is
 * decided again in the close's transaction, which holds `lock(1)`, the booking row and the Payment row. A cancelled
 * booking's notes are never set against a task nobody asked about, so nothing changes there.
 */
export async function countNotesOfClosedHandBack(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }): Promise<void> {
  const booking = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } });
  if (booking.status === BookingStatus.CANCELLED || (await readUncountedNoteRefundCents(tx, paymentId)) === 0) return;
  const { decideBankTransferRefundedTotal } = await import("./retire-unlisted-credit-note-allocations");
  await decideBankTransferRefundedTotal(tx, { id: paymentId, invoiceId: null, creditNoteId: null }, true);
}
