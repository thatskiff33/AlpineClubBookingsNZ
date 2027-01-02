import "server-only";

/**
 * THE DAY EACH PIECE OF AN OLD BOOKING'S MONEY HAPPENED (#4521, Ledger M9). Read
 * from the record of the event itself, never from a ledger line's `postedAt`
 * (on a back-posted line, the day of the run) and never from the clock.
 *
 *   charge        the first payment or confirmation event; else the first money
 *                 taken; else when the booking was made
 *   an edit       when its own row was written
 *   a review      when it was completed
 *   cancellation  its event; none stored, no date (the caller refuses)
 *   a receipt     Stripe's stored record of the charge; else, for the payment
 *                 that settled the booking, the event that recorded it paid;
 *                 else its row's own day. Only Stripe's record, or a settle the
 *                 app itself saw happen, proves the day: a row asked for in
 *                 March can be paid in June, Xero tells the app of a bank
 *                 transfer days after it arrived, and an import records a
 *                 payment made long before. The rest are said (`proved`)
 *   its reversal  the event the officer's reversal recorded; else no date
 *
 * EXAMPLE. Booked 5 March by bank transfer, paid 20 April: the payment's row was
 * written on 5 March, so the payment event's 20 April is the receipt's day.
 */
import type { Prisma } from "@prisma/client";

import { CAPTURE_KINDS } from "@/lib/booking-ledger-capture-kinds";
import { findPaymentTakenEvent, PAID_EVENT_TYPES } from "@/lib/booking-narrative";
import { GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON } from "@/lib/cancel-card-refund-event-reason";
import { BOOKING_IMPORT_PAID_REASON, isManualSettlementReversalEvent, NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { readBridgedLineIds } from "@/lib/member-money/doors";
import { ORGANISER_EXTRA_RECEIPT_REASON } from "@/lib/organiser-extra-state";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { STRIPE_TRANSACTION_TYPES } from "@/lib/stripe-balance-classification";

type Tx = Prisma.TransactionClient;

export interface BookingChargeDates {
  charge: Date;
  /** Each `BookingModification`, by id. */
  edits: ReadonlyMap<string, Date>;
  /** Each completed task, by id. */
  reviews: ReadonlyMap<string, Date>;
  /** Null where no event says when the booking was cancelled. */
  cancellation: Date | null;
}

const OLDEST_EVENT_FIRST = [{ occurredAt: "asc" }, { id: "asc" }] satisfies Prisma.BookingEventOrderByWithRelationInput[];

/** Every event of the booking, oldest first, as the booking page's own rules read them. */
export const readBookingEvents = (tx: Tx, bookingId: string) =>
  tx.bookingEvent.findMany({ where: { bookingId }, orderBy: OLDEST_EVENT_FIRST, select: { type: true, occurredAt: true, amountCents: true, reason: true, snapshot: true } });

/** The event that first recorded the booking paid, or confirmed for nothing. */
const readConfirmingEvent = (tx: Tx, bookingId: string) =>
  tx.bookingEvent.findFirst({ where: { bookingId, type: { in: PAID_EVENT_TYPES } }, orderBy: OLDEST_EVENT_FIRST, select: { occurredAt: true } });
/**
 * The booking's cancellation: the newest, as the back-post reads what it kept from, and never a settlement marker (#5289).
 * An organiser who cancels a group they paid for leaves each joiner a REFUNDED event in its place, told by its reason.
 */
export const readCancellationEvent = (tx: Tx, bookingId: string) =>
  tx.bookingEvent.findFirst({ where: { bookingId, OR: [{ type: "CANCELLED", ...NOT_A_SETTLEMENT_MARKER_WHERE }, { type: "REFUNDED", reason: GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON }] }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { occurredAt: true } });

/** The dates of a booking's charge events. Read once its payment's missing rows are seeded, so the first money taken is there. */
export async function readBookingChargeDates(tx: Tx, bookingId: string): Promise<BookingChargeDates> {
  const booking = await tx.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: {
      createdAt: true,
      payment: { select: { id: true } },
      modifications: { orderBy: { id: "asc" }, select: { id: true, createdAt: true } },
      manualRefundTasks: { where: { completedAt: { not: null } }, orderBy: { id: "asc" }, select: { id: true, completedAt: true } },
    },
  });
  const confirmed = await readConfirmingEvent(tx, bookingId);
  const cancelled = await readCancellationEvent(tx, bookingId);
  const receipts = confirmed || !booking.payment ? [] : await readReceiptDates(tx, bookingId, booking.payment.id);
  return {
    charge: confirmed?.occurredAt ?? receipts[0]?.receivedAt ?? booking.createdAt,
    edits: new Map(booking.modifications.map((edit) => [edit.id, edit.createdAt])),
    reviews: new Map(booking.manualRefundTasks.map((task) => [task.id, task.completedAt!])),
    cancellation: cancelled?.occurredAt ?? null,
  };
}

export interface ReceiptDate {
  transactionId: string;
  amountCents: number;
  /** A group organiser's later payment for the joiner, by an invoice of its own: its receipt has its own door. */
  organiserExtra: boolean;
  receivedAt: Date;
  /** Whether a record of the money arriving gave the day, not the row it was asked for on or when Xero told the app. */
  proved: boolean;
  /** Whether the journal still lacks it. */
  toPost: boolean;
  /** When an officer took back a payment recorded by hand; null where no event says one was. */
  reversedAt: Date | null;
  /** Why no day here can be right for what is still to post; null where the day is. */
  undatable: string | null;
}

/** Nothing stored says when part of a booking's money moved, so the booking is left out rather than dated by guess. */
export class HistoryDateUnknown extends Error {}

/** A settle writes its payment's row and its event together, each with its own clock reading. */
const SAME_SETTLE_MS = 60_000;

/** When Stripe's own stored records say it took each of these card payments, by payment intent; one with none stored is not in it. */
export async function readStripeCaptureTimes(tx: Tx, intents: readonly string[]): Promise<ReadonlyMap<string, Date>> {
  const evidence = intents.length === 0 ? [] : await tx.stripeBalanceTransactionEvidence.findMany({
    where: { type: { in: [...STRIPE_TRANSACTION_TYPES.capture] }, paymentIntentId: { in: [...intents] } },
    orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }],
    select: { paymentIntentId: true, stripeCreatedAt: true },
  });
  const times = new Map<string, Date>();
  for (const { paymentIntentId, stripeCreatedAt } of evidence) if (paymentIntentId && !times.has(paymentIntentId)) times.set(paymentIntentId, stripeCreatedAt);
  return times;
}

/** Each row of money the payment took, oldest first, a tie broken by the ledger's own row order. */
export async function readReceiptDates(tx: Tx, bookingId: string, paymentId: string): Promise<ReceiptDate[]> {
  const rows = await tx.paymentTransaction.findMany({ where: { paymentId }, orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
    select: { id: true, kind: true, status: true, amountCents: true, stripePaymentIntentId: true, reason: true, createdAt: true } });
  const intents = rows.flatMap((row) => row.stripePaymentIntentId ?? []);
  const takenByStripe = await readStripeCaptureTimes(tx, intents);
  const events = await readBookingEvents(tx, bookingId);
  const { amountCents: paidCents, settledByTransactionId, manuallyMarkedPaidAt } = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { amountCents: true, settledByTransactionId: true, manuallyMarkedPaidAt: true } });
  const reversals = events.filter(isManualSettlementReversalEvent);
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT", kind: { in: [...CAPTURE_KINDS] } }, orderBy: { id: "asc" },
    select: { id: true, anchorId: true, kind: true, reversesLineId: true } });
  const bridged = await readBridgedLineIds(tx, lines.map((line) => line.id));
  const linesOf = (row: { id: string }) => lines.filter((line) => line.anchorId === row.id);
  const isReversed = (row: { id: string }) => linesOf(row).some((line) => line.reversesLineId !== null);
  // A reversed receipt's row is no longer captured, and still has its receipt to date.
  const taken = rows.filter((row) => isCapturedTransactionStatus(row.status) || isReversed(row));
  // The row the paid event is about: the one recorded as settling the booking, else the only first payment there is.
  const firstPayments = taken.filter((row) => row.kind === "PRIMARY");
  const settlerId = settledByTransactionId ?? (firstPayments.length === 1 ? firstPayments[0]!.id : null);
  /**
   * The event that recorded the settler paid, by the booking page's own rule (`findPaymentTakenEvent`), and never one
   * before its own row. A payment taken back had its event, and its hand-recorded stamp, until the reversal.
   */
  const settledOn = (row: (typeof rows)[number]) => {
    if (row.id !== settlerId) return undefined;
    const since = events.filter((event) => event.occurredAt.getTime() >= row.createdAt.getTime() - SAME_SETTLE_MS);
    if (!isReversed(row)) return findPaymentTakenEvent(since, { amountCents: paidCents, manuallyMarkedPaidAt });
    const back = since.findIndex(isManualSettlementReversalEvent);
    return findPaymentTakenEvent(back < 0 ? since : since.slice(0, back), { amountCents: paidCents, manuallyMarkedPaidAt: row.createdAt });
  };
  return taken.map((row) => {
    const own = linesOf(row);
    const takings = own.filter((line) => line.reversesLineId === null);
    const stripe = row.stripePaymentIntentId ? takenByStripe.get(row.stripePaymentIntentId) : undefined;
    const settled = settledOn(row);
    const receivedAt = stripe ?? settled?.occurredAt ?? row.createdAt;
    const reversedAt = reversals.find((event) => event.occurredAt >= receivedAt)?.occurredAt ?? null;
    const toPost = own.filter((line) => !bridged.has(line.id));
    // One row can be paid, taken back and paid again; its one date cannot be right for both.
    const undatable = takings.length > 1 && toPost.length > 0 ? `the payment on row ${row.id} was taken more than once, and nothing stored says when each time was`
      : toPost.some((line) => line.reversesLineId !== null) && !reversedAt ? `nothing stored says when the payment on row ${row.id} was taken back` : null;
    // Xero tells the app of a bank transfer after it arrived, and an import of a payment the club's old system took.
    const toldLater = takings.some((line) => line.kind === "BANK_RECEIPT") || settled?.reason === BOOKING_IMPORT_PAID_REASON;
    return { transactionId: row.id, amountCents: row.amountCents, organiserExtra: row.reason === ORGANISER_EXTRA_RECEIPT_REASON, receivedAt, proved: stripe !== undefined || (settled !== undefined && !toldLater),
      toPost: toPost.some((line) => line.reversesLineId === null), reversedAt, undatable };
  }).sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
}
