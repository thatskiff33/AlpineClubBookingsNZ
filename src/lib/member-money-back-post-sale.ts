import "server-only";

/**
 * WHETHER A BOOKING WITH NO CHARGE TO POST WAS SOLD ALL THE SAME (#4521, Ledger M9). The old ledger confirms a cancelled
 * booking only from its cancellation's stored figures, so one that has none reads as never confirmed: every booking
 * cancelled before the app kept events (14 June 2026), and one refunded in full before it was cancelled. Called "not a
 * sale", its money would be in no total. Anything that says it was sold leaves it out instead, for a person:
 *
 * - an event that recorded it paid, and that no reversal of a payment recorded by mistake took back. One for $0.00 on a
 *   $0.00 booking with no money and no credit on it says only that it was free. The app writes the same event for a
 *   booking account credit paid whole, and that one was sold;
 * - money received on it, unless that landed after the cancellation, which settled nothing;
 * - account credit spent on a booking since cancelled, where the cancellation did not give all of it back, or where
 *   nothing says when that was.
 *
 * EXAMPLE. $200.00 by card in March, cancelled in April with no event: the $200.00 says it was a sale, and the day of
 * the cancellation is what is missing.
 */
import type { Prisma } from "@prisma/client";

import { standingPaymentEvents } from "@/lib/booking-narrative";
import { bookingAppliedCreditWhere, CANCELLED_BOOKING_STATUS, cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";
import { readBookingEvents, readCancellationEvent } from "@/lib/member-money-back-post-dates";
import type { TrialRefusal } from "@/lib/member-money-back-post-report";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { findLateCaptureIntentsOnPayment } from "@/lib/refund-note-eligible-cash";

type Tx = Prisma.TransactionClient;

/** Cancelled or bumped: nobody will pay for it any more. */
export const isBookingOver = (status: string): boolean => status === CANCELLED_BOOKING_STATUS || status === "BUMPED";

/** Money the booking itself took: every captured row but a card payment that landed after the booking was cancelled. */
async function tookMoney(tx: Tx, paymentId: string): Promise<boolean> {
  const rows = await tx.paymentTransaction.findMany({ where: { paymentId, amountCents: { gt: 0 } }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST], select: { status: true, stripePaymentIntentId: true } });
  const taken = rows.filter((row) => isCapturedTransactionStatus(row.status));
  const late = await findLateCaptureIntentsOnPayment(paymentId, taken.flatMap((row) => row.stripePaymentIntentId ?? []), tx);
  return taken.some((row) => row.stripePaymentIntentId === null || !late.has(row.stripePaymentIntentId));
}

const sum = (rows: ReadonlyArray<{ amountCents: number }>) => rows.reduce((total, row) => total + row.amountCents, 0);

/** Why a booking with no charge in the journal is left out as a sale, or null where nothing says it was one. */
export async function readSaleWithoutCharge(tx: Tx, bookingId: string, paymentId: string | null): Promise<{ reason: TrialRefusal; detail: string } | null> {
  const { status, finalPriceCents, payment } = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true, finalPriceCents: true, payment: { select: { amountCents: true, manuallyMarkedPaidAt: true } } } });
  const cancelled = status === CANCELLED_BOOKING_STATUS;
  const undated = cancelled && (await readCancellationEvent(tx, bookingId)) === null;
  const spentCents = -sum(await tx.memberCredit.findMany({ where: bookingAppliedCreditWhere(bookingId), select: { amountCents: true } }));
  const restoredCents = sum(await tx.memberCredit.findMany({ where: cancellationCreditRestoreWhere(bookingId), select: { amountCents: true } }));
  const money = paymentId !== null && (await tookMoney(tx, paymentId));
  const free = finalPriceCents === 0 && !money && spentCents === 0;
  const paid = standingPaymentEvents(await readBookingEvents(tx, bookingId), payment ?? { amountCents: 0, manuallyMarkedPaidAt: null })
    .some((event) => !(free && event.amountCents === 0));
  const says = [
    ...(paid ? ["an event recorded it paid"] : []),
    ...(money ? ["money was received on it"] : []),
    ...(cancelled && spentCents > 0 && (undated || spentCents !== restoredCents) ? ["account credit was spent on it"] : []),
  ];
  if (says.length === 0) return null;
  const sold = `this was a sale (${says.join(", and ")})`;
  return undated ? { reason: "DATE_UNKNOWN", detail: `${sold}, and nothing stored says when it was cancelled` }
    : { reason: "SALE_WITHOUT_CHARGE", detail: `${sold}, and nothing stored says what the club charged or kept for it` };
}
