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
 *   a receipt     Stripe's stored record of the charge, else the row's own day
 *   its reversal  the event the officer's reversal recorded; else no date
 */
import type { Prisma } from "@prisma/client";

import { MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON, NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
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
  const confirmed = await tx.bookingEvent.findFirst({ where: { bookingId, type: { in: ["MEMBER_PAID", "NON_MEMBER_CONFIRMED"] } }, orderBy: OLDEST_EVENT_FIRST, select: { occurredAt: true } });
  // The newest, as the back-post reads what the cancellation kept from: never a settlement marker (#5289).
  const cancelled = await tx.bookingEvent.findFirst({ where: { bookingId, type: "CANCELLED", ...NOT_A_SETTLEMENT_MARKER_WHERE }, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { occurredAt: true } });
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
  receivedAt: Date;
  /** Whether the old ledger reversed it. */
  reversed: boolean;
  /** When an officer took back a payment recorded by hand; null where no event says one was. */
  reversedAt: Date | null;
}

/** Nothing stored says when part of a booking's money moved, so the booking is left out rather than dated by guess. */
export class HistoryDateUnknown extends Error {}

/** Each row of money the payment took, oldest first, a tie broken by the order the rows were written. */
export async function readReceiptDates(tx: Tx, bookingId: string, paymentId: string): Promise<ReceiptDate[]> {
  const rows = await tx.paymentTransaction.findMany({ where: { paymentId }, orderBy: { insertionSeq: "asc" },
    select: { id: true, status: true, stripePaymentIntentId: true, createdAt: true } });
  const intents = rows.flatMap((row) => row.stripePaymentIntentId ?? []);
  const evidence = intents.length === 0 ? [] : await tx.stripeBalanceTransactionEvidence.findMany({
    where: { type: { in: [...STRIPE_TRANSACTION_TYPES.capture] }, paymentIntentId: { in: intents } },
    orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }],
    select: { paymentIntentId: true, stripeCreatedAt: true },
  });
  const reversals = await tx.bookingEvent.findMany({ where: { bookingId, type: "CANCELLED", reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON },
    orderBy: OLDEST_EVENT_FIRST, select: { occurredAt: true } });
  // A reversed receipt's row is no longer captured, and still has its receipt to date.
  const reversedLines = new Set((await tx.bookingLedgerLine.findMany({ where: { bookingId, anchorKind: "PAYMENT_TRANSACTION", reversesLineId: { not: null } }, select: { anchorId: true } }))
    .map((line) => line.anchorId));
  return rows.filter((row) => isCapturedTransactionStatus(row.status) || reversedLines.has(row.id))
    .map((row) => {
      const receivedAt = evidence.find((entry) => entry.paymentIntentId !== null && entry.paymentIntentId === row.stripePaymentIntentId)?.stripeCreatedAt ?? row.createdAt;
      return { transactionId: row.id, receivedAt, reversed: reversedLines.has(row.id), reversedAt: reversals.find((event) => event.occurredAt >= receivedAt)?.occurredAt ?? null };
    })
    .sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
}
