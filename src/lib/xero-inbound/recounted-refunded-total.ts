/**
 * THE REFUNDED TOTAL A RECOUNT OF THE ROWS KEEPS (ALP-1068, `INV-PAY-126`):
 * an invoice correction counted on a bank transfer kept at the stored figure is
 * on no `PaymentTransaction` row, so the sum of the rows alone
 * (`reconcilePaymentAggregates`) dropped it. For a bank transfer that is paid,
 * the total is the rows' refunds plus the corrections its links count, decided
 * by the two steps every writer from Xero takes (`decideLinkedRefundedTotalCents`,
 * `decideXeroRefundedColumns`), so the total never depends on which writer ran
 * last. This file adds no rule of its own but what it hands them as the stored
 * total.
 *
 * Reads only, on the caller's transaction, which holds the `Payment` row. The
 * syncs that change what a correction counts write under that row too, so
 * whichever commits second decides on what the first left. Two writes do not,
 * and the recount is then decided on the links as they stood:
 * - the Xero booking repair backfills a missing note link with no Payment row
 *   and no recount (`xero-booking-repair-passes.ts`). The next sync of that note
 *   counts it, and so does the next recount of this payment's rows;
 * - an edit's note applied to ANOTHER booking's invoice: its status write takes
 *   the rows of the payments its allocations name, not this one
 *   (`modification-note-status-write.ts`). The same sync recounts this payment
 *   after it, under this row.
 *
 * No lock and no provider call. The floor's alert is dropped and its log line
 * not written (a refund just recorded often has no note in Xero yet), and no
 * officer marker is written: the note's own sync does all three.
 *
 * Callers ask `live-note-link.ts` first: most bank transfers have no link that
 * could count, and this file's imports and reads are many.
 */
import { BookingStatus, type PaymentSource, type PaymentStatus, type Prisma } from "@prisma/client";
import { decideLinkedRefundedTotalCents } from "./linked-refunded-total";
import { decideXeroRefundedColumns } from "./xero-refunded-columns";

/** The payment as the recount leaves it. */
type RecountedPayment = {
  id: string;
  bookingId: string;
  source: PaymentSource;
  status: PaymentStatus;
  amountCents: number;
  xeroInvoiceId: string | null;
};

/**
 * Whether the rows already carry a counted correction, by booking status. Only
 * CANCELLED: from then on nothing is added beside the rows, because a fold
 * (`foldMirrorRefundIntoLedger`) has put on them what was only on
 * `Payment.refundedAmountCents`, and adding it again would count it twice.
 * Five writers fold, each in the transaction that leaves, or finds, the booking
 * CANCELLED, from which nothing returns:
 * - the paid cancel, before it refunds;
 * - the group cancel's child refund, likewise;
 * - the cancel of a bank transfer already refunded in full, which the paid
 *   cancel refuses (`cancelUncapturedPaidBooking`);
 * - cash settled for an organisation's booking already cancelled, beside the
 *   hand-back task it raises (`foldCorrectionBesideHandBack`);
 * - cash settled for an organisation's booking whose beds are gone, which that
 *   settle cancels (the same function).
 *
 * CANCELLED does not PROVE a fold. No fold runs for a correction first counted
 * after the cancel, nor when cash settled for a member's booking counts one, the
 * booking cancelled already or by that settle for want of beds (that cash
 * becomes account credit and writes no row), nor when cash settled for a
 * cancelled organisation's booking goes to the payment's part-payment review,
 * open or closed (no hand-back task is raised), nor for one an older release
 * cancelled refunded in full. What the links count in all is still the least the
 * total can be. So a refund on a row, written before or after the correction was
 * counted, leaves the total low by at most the correction until that refund's
 * own note is in Xero, which raises it to what it should be.
 *
 * No other status has a fold, so there, however the booking got there, the
 * correction is still beside the rows:
 * - COMPLETED, an ending: the nightly job moves a PAID stay here and touches no
 *   money. A later cancel, void or ask still has the correction to count.
 * - BUMPED, an ending: written on a PENDING hold that lost its beds, by a
 *   writer that refunds nothing.
 * - PAID, CONFIRMED, PAYMENT_PENDING: live, before or after an edit re-prices it.
 * - AWAITING_REVIEW, PENDING, DRAFT, WAITLISTED, WAITLIST_OFFERED: not settled
 *   yet, so rarely paid; one that is still has only its rows and its links.
 *
 * A total `Record`, so a new status does not compile until it is decided here.
 */
export const ROWS_CARRY_THE_CORRECTION: Readonly<Record<BookingStatus, boolean>> = {
  [BookingStatus.DRAFT]: false,
  [BookingStatus.PENDING]: false,
  [BookingStatus.PAYMENT_PENDING]: false,
  [BookingStatus.CONFIRMED]: false,
  [BookingStatus.PAID]: false,
  [BookingStatus.BUMPED]: false,
  [BookingStatus.CANCELLED]: true,
  [BookingStatus.COMPLETED]: false,
  [BookingStatus.WAITLISTED]: false,
  [BookingStatus.WAITLIST_OFFERED]: false,
  [BookingStatus.AWAITING_REVIEW]: false,
};

/**
 * A paid bank transfer's refunded total, from the refunds its rows carry and
 * the corrections its links count (`correctionCents`), and whether its booking's
 * status means the rows carry those too. The recount stores the total; the
 * refunded-total audit compares it with the stored one.
 */
export async function readRecountedRefundedTotal(
  store: Prisma.TransactionClient,
  payment: RecountedPayment,
  rowsRefundedCents: number,
): Promise<{ refundedAmountCents: number; correctionCents: number; rowsCarryTheCorrection: boolean }> {
  const booking = await store.booking.findUniqueOrThrow({ where: { id: payment.bookingId }, select: { status: true, organiserSettled: true } });
  const links = await decideLinkedRefundedTotalCents(store, [{ ...payment, refundedAmountCents: rowsRefundedCents }]);
  const { cents, correctionCents, failedCardRefundCents = 0 } = links.get(payment.id) ?? { cents: 0, correctionCents: 0 };
  const rowsCarryTheCorrection = ROWS_CARRY_THE_CORRECTION[booking.status];
  const besideRowsCents = rowsCarryTheCorrection ? 0 : correctionCents;
  const storedCents = Math.max(rowsRefundedCents, Math.min(payment.amountCents, rowsRefundedCents + besideRowsCents));
  const { refundedAmountCents } = await decideXeroRefundedColumns(store, {
    payment: { ...payment, refundedAmountCents: storedCents, booking },
    decidedCents: cents,
    correctionCents,
    failedCardRefundCents,
    creditNoteId: null,
    quiet: true,
  });
  return { refundedAmountCents, correctionCents, rowsCarryTheCorrection };
}
