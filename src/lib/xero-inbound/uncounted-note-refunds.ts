/**
 * WHAT A BANK TRANSFER'S XERO NOTES SHOW REFUNDED THAT ITS STORED TOTAL DOES
 * NOT HOLD YET (ALP-1230, `INV-PAY-196`). A note's link commits before the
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
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { hasLiveNoteLink } from "./live-note-link";

type Tx = Prisma.TransactionClient;

/** What the notes show beyond the stored total (`cents`) or short of it (`overCents`), and the two figures it was measured from, so a later look at the total can tell what has moved since. */
export type UncountedNoteRefunds = { cents: number; overCents: number; storedCents: number; rowsCents: number };

const ALL_COUNTED: UncountedNoteRefunds = { cents: 0, overCents: 0, storedCents: 0, rowsCents: 0 };

/** The cents alone; 0 for a card payment. */
export const readUncountedNoteRefundCents = async (db: Tx, paymentId: string): Promise<number> => (await readUncountedNoteRefunds(db, paymentId)).cents;

/** Reads only, under the locks the caller holds. The total before the rows, so a refund recorded between the two reads as uncounted, never missed. */
export async function readUncountedNoteRefunds(db: Tx, paymentId: string): Promise<UncountedNoteRefunds> {
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { id: true, bookingId: true, source: true, status: true, amountCents: true, refundedAmountCents: true, xeroInvoiceId: true },
  });
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING || !(await hasLiveNoteLink(db, payment))) return ALL_COUNTED;
  const rows = await db.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const { readRecountedRefundedTotal } = await import("./recounted-refunded-total");
  const rowsCents = Math.max(0, rows._sum.refundedAmountCents ?? 0);
  const { refundedAmountCents } = await readRecountedRefundedTotal(db, payment, rowsCents);
  return { cents: Math.max(0, refundedAmountCents - payment.refundedAmountCents), overCents: Math.max(0, payment.refundedAmountCents - refundedAmountCents), storedCents: payment.refundedAmountCents, rowsCents };
}

/**
 * After a refund task of a live booking is DISMISSED: a note set against it is now a refund of its own, so the total is
 * decided again in the dismissal's transaction, under its `lock(1)` and then the Payment row, taken here where the
 * dismissal has not. Never on a completion: its refund is not on the rows yet, so the note would count as another. A
 * cancelled booking's notes are never set against a task nobody asked about, so nothing changes there.
 */
export async function countNotesOfDismissedHandBack(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }): Promise<void> {
  if (await isCancelled(tx, bookingId)) return;
  await lockPaymentForRefundedTotal(tx, paymentId);
  if ((await readUncountedNoteRefundCents(tx, paymentId)) === 0) return;
  const { decideBankTransferRefundedTotal } = await import("./retire-unlisted-credit-note-allocations");
  await decideBankTransferRefundedTotal(tx, { id: paymentId, invoiceId: null, creditNoteId: null }, true);
}

/**
 * After a dismissed refund task of a live booking is put back on the list: a note may be its paperwork again, so what the
 * dismissal counted comes off the total in the reopen's transaction, under its `lock(1)`, booking row and then the Payment
 * row. Left on, a cancel would take the refund and the note off as two. Answers whether the total fell to nothing with no
 * proof of capture, for a recount after the commit (`recountUnprovenPayments`).
 */
export async function setNotesAgainstReopenedHandBack(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }): Promise<boolean> {
  if (await isCancelled(tx, bookingId)) return false;
  await lockPaymentForRefundedTotal(tx, paymentId);
  const payment = await tx.payment.findUnique({ where: { id: paymentId }, select: { id: true, bookingId: true, source: true, xeroInvoiceId: true } });
  if (!payment || payment.source !== PaymentSource.INTERNET_BANKING || !(await hasLiveNoteLink(tx, payment))) return false;
  const { decideBankTransferRefundedTotal } = await import("./retire-unlisted-credit-note-allocations");
  return (await decideBankTransferRefundedTotal(tx, { id: paymentId, invoiceId: null, creditNoteId: null }, true)).leftUnproven;
}

const isCancelled = async (tx: Tx, bookingId: string): Promise<boolean> =>
  (await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } })).status === BookingStatus.CANCELLED;
