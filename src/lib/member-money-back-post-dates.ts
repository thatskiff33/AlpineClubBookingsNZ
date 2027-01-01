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
 *                 March can be paid in June, and Xero tells the app of a bank
 *                 transfer days after it arrived. The rest are said (`proved`)
 *   its reversal  the event the officer's reversal recorded; else no date
 *
 * EXAMPLE. Booked 5 March by bank transfer, paid 20 April: the payment's row was
 * written on 5 March, so the payment event's 20 April is the receipt's day.
 */
import type { Prisma } from "@prisma/client";

import { CAPTURE_KINDS } from "@/lib/booking-ledger-capture-kinds";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON, NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { bookingAppliedCreditWhere } from "@/lib/member-credit-booking-rows";
import { readBridgedLineIds } from "@/lib/member-money/doors";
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

/** Each event that recorded the booking paid, or confirmed: a guest's booking records its payment as the second (`payment-reconciliation.ts`). */
const readConfirmingEvents = (tx: Tx, bookingId: string) =>
  tx.bookingEvent.findMany({ where: { bookingId, type: { in: ["MEMBER_PAID", "NON_MEMBER_CONFIRMED"] } }, orderBy: OLDEST_EVENT_FIRST, select: { occurredAt: true } });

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
  const [confirmed] = await readConfirmingEvents(tx, bookingId);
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
  amountCents: number;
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

/** Whether account credit covered the whole booking, so its paid event is about the credit and no payment row's. */
async function paidByCreditAlone(tx: Tx, bookingId: string): Promise<boolean> {
  const { finalPriceCents } = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { finalPriceCents: true } });
  const spent = await tx.memberCredit.findMany({ where: bookingAppliedCreditWhere(bookingId), select: { amountCents: true } });
  return spent.length > 0 && spent.reduce((sum, row) => sum - row.amountCents, 0) >= finalPriceCents;
}

/** A settle writes its payment's row and its event together, each with its own clock reading. */
const SAME_SETTLE_MS = 60_000;

/** Each row of money the payment took, oldest first, a tie broken by the order the rows were written. */
export async function readReceiptDates(tx: Tx, bookingId: string, paymentId: string): Promise<ReceiptDate[]> {
  const rows = await tx.paymentTransaction.findMany({ where: { paymentId }, orderBy: { insertionSeq: "asc" },
    select: { id: true, kind: true, status: true, amountCents: true, stripePaymentIntentId: true, createdAt: true } });
  const intents = rows.flatMap((row) => row.stripePaymentIntentId ?? []);
  const evidence = intents.length === 0 ? [] : await tx.stripeBalanceTransactionEvidence.findMany({
    where: { type: { in: [...STRIPE_TRANSACTION_TYPES.capture] }, paymentIntentId: { in: intents } },
    orderBy: [{ stripeCreatedAt: "asc" }, { id: "asc" }],
    select: { paymentIntentId: true, stripeCreatedAt: true },
  });
  const paid = await readConfirmingEvents(tx, bookingId);
  const { settledByTransactionId } = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { settledByTransactionId: true } });
  const reversals = await tx.bookingEvent.findMany({ where: { bookingId, type: "CANCELLED", reason: MANUAL_SETTLEMENT_REVERSAL_EVENT_REASON },
    orderBy: OLDEST_EVENT_FIRST, select: { occurredAt: true } });
  const lines = await tx.bookingLedgerLine.findMany({ where: { bookingId, side: "SETTLEMENT", kind: { in: [...CAPTURE_KINDS] } }, orderBy: { id: "asc" },
    select: { id: true, anchorId: true, kind: true, reversesLineId: true } });
  const bridged = await readBridgedLineIds(tx, lines.map((line) => line.id));
  const linesOf = (row: { id: string }) => lines.filter((line) => line.anchorId === row.id);
  const isReversed = (row: { id: string }) => linesOf(row).some((line) => line.reversesLineId !== null);
  // A reversed receipt's row is no longer captured, and still has its receipt to date.
  const taken = rows.filter((row) => isCapturedTransactionStatus(row.status) || isReversed(row));
  // The row the paid event is about: the one recorded as settling the booking, else the only first payment there is.
  const firstPayments = taken.filter((row) => row.kind === "PRIMARY");
  const settlerId = settledByTransactionId ?? (firstPayments.length === 1 && !(await paidByCreditAlone(tx, bookingId)) ? firstPayments[0]!.id : null);
  const lastReversal = reversals.at(-1)?.occurredAt;
  /** When the settler was recorded paid: after any payment taken back before it, and never before its own row. */
  const settledOn = (row: (typeof rows)[number]) => (row.id !== settlerId ? undefined
    : paid.find((event) => event.occurredAt.getTime() >= row.createdAt.getTime() - SAME_SETTLE_MS && (isReversed(row) || !lastReversal || event.occurredAt > lastReversal))?.occurredAt);
  return taken.map((row) => {
    const own = linesOf(row);
    const takings = own.filter((line) => line.reversesLineId === null);
    const stripe = evidence.find((entry) => entry.paymentIntentId !== null && entry.paymentIntentId === row.stripePaymentIntentId)?.stripeCreatedAt;
    const settled = settledOn(row);
    const receivedAt = stripe ?? settled ?? row.createdAt;
    const reversedAt = reversals.find((event) => event.occurredAt >= receivedAt)?.occurredAt ?? null;
    const toPost = own.filter((line) => !bridged.has(line.id));
    // One row can be paid, taken back and paid again; its one date cannot be right for both.
    const undatable = takings.length > 1 && toPost.length > 0 ? `the payment on row ${row.id} was taken more than once, and nothing stored says when each time was`
      : toPost.some((line) => line.reversesLineId !== null) && !reversedAt ? `nothing stored says when the payment on row ${row.id} was taken back` : null;
    const toldByXero = takings.some((line) => line.kind === "BANK_RECEIPT");
    return { transactionId: row.id, amountCents: row.amountCents, receivedAt, proved: stripe !== undefined || (settled !== undefined && !toldByXero),
      toPost: toPost.some((line) => line.reversesLineId === null), reversedAt, undatable };
  }).sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
}
