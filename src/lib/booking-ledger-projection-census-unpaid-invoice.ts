import type { BookingLedgerCensusRow } from "@/lib/booking-ledger-projection-census-row";

/**
 * What a credit note copied onto a payment leaves it as: REFUNDED, or
 * PARTIALLY_REFUNDED where an edit had lowered the price the note cleared (an
 * edit never lowers the payment's own amount).
 */
const REFUNDED_BY_A_NOTE: ReadonlySet<string> = new Set(["REFUNDED", "PARTIALLY_REFUNDED"]);

/**
 * #5950: a payment nobody ever made, marked refunded only because the credit
 * note that cleared its unpaid invoice was copied onto it when the booking was
 * cancelled. Its status and refunded total are then not money. The note's own
 * records have to prove it, to the cent (`unpaidInvoiceClearedCents`): an amount
 * that merely matches does not. A joiner's place the organiser paid for and a
 * payment an officer marked paid were paid another way, so neither is this. The
 * booking's other money (a captured row, a refund row, a credit row) is still
 * judged by `hasMoneyColumns`.
 */
export function onlyUnpaidInvoiceCleared(row: BookingLedgerCensusRow): boolean {
  const { booking, payment } = row;
  return (
    booking.status === "CANCELLED" &&
    !booking.organiserSettled &&
    payment !== null &&
    REFUNDED_BY_A_NOTE.has(payment.status) &&
    payment.manuallyMarkedPaidAt === null &&
    payment.refundedAmountCents > 0 &&
    row.unpaidInvoiceClearedCents === payment.refundedAmountCents
  );
}
