/**
 * EVERY REFUND THE APP HAS ON RECORD FOR A PAYMENT, for the officer who looks
 * for one at the bank that is not among them (ALP-1230, `INV-PAY-195`,
 * `refunds-on-record-words.ts`):
 *
 * - each hand-back marked paid (by bank transfer) or still on the refund list,
 *   an edit's, a refund request's or a cancellation's. One settled as account
 *   credit is that credit, once;
 * - each account credit given for the booking;
 * - each card refund that stood;
 * - each bank refund known only from its credit note, but never the notes being
 *   asked about, one answered as the same refund, or a failed card refund's;
 * - what the payment counts beyond all of those, with no record of its own.
 *
 * Read as things stand, never stored, so a refund marked paid since the
 * question was asked is listed as paid. Reads only.
 */
import type { Prisma } from "@prisma/client";
import { CANCELLATION_HAND_BACK_WHERE, NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import type { RefundOnRecord } from "@/lib/refunds-on-record-words";
import { ACCOUNT_CREDIT_DISPOSITION_WHERE } from "@/lib/stripe-cash-refund-evidence";
import { readRefundNotesBesideFailures } from "./note-only-beside-rows";

type Tx = Prisma.TransactionClient;

export async function readRefundsOnRecord(
  db: Tx,
  { bookingId, paymentId, aboutNoteIds, exceptTaskId }: { bookingId: string; paymentId: string; aboutNoteIds: readonly string[]; /** The refund task the question is on: it is what waits to be paid. */ exceptTaskId?: string },
): Promise<RefundOnRecord[]> {
  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { refundedAmountCents: true } });
  const tasks = await db.manualRefundTask.findMany({
    where: {
      paymentId,
      status: { in: ["OPEN", "COMPLETED"] },
      settledAsCreditId: null,
      OR: [CANCELLATION_HAND_BACK_WHERE, NON_CANCELLATION_HAND_BACK_WHERE],
      ...(exceptTaskId ? { NOT: { id: exceptTaskId } } : {}),
    },
    select: { status: true, amountCents: true, createdAt: true, completedAt: true },
  });
  const credits = await db.memberCredit.findMany({ where: { sourceBookingId: bookingId, ...ACCOUNT_CREDIT_DISPOSITION_WHERE }, select: { amountCents: true, createdAt: true } });
  const cards = await db.paymentRefund.findMany({ where: { paymentId, status: { notIn: [...EXCLUDED_LEDGER_REFUND_STATUSES] } }, select: { amountCents: true, createdAt: true, stripeCreatedAt: true } });
  const about = new Set(aboutNoteIds);
  const notes = (await readRefundNotesBesideFailures(db, { bookingId, paymentId })).filter((note) => note.linkedNoteId === null || !about.has(note.linkedNoteId));

  const listed: Array<RefundOnRecord & { sort: number }> = [];
  const add = (how: RefundOnRecord["how"], cents: number | null, at: Date | null, creditNoteNumber: string | null = null) => {
    if ((cents ?? 0) > 0) listed.push({ how, cents: cents!, at: at?.toISOString() ?? null, creditNoteNumber, sort: at?.getTime() ?? 0 });
  };
  for (const task of tasks) add(task.status === "OPEN" ? "to-pay" : "bank", task.amountCents, task.status === "OPEN" ? task.createdAt : (task.completedAt ?? task.createdAt));
  for (const credit of credits) add("credit", credit.amountCents, credit.createdAt);
  for (const card of cards) add("card", card.amountCents, card.stripeCreatedAt ?? card.createdAt);
  for (const note of notes) add("note", note.cents, note.since, note.number);
  const goneCents = listed.reduce((sum, { how, cents }) => (how === "to-pay" ? sum : sum + cents), 0);
  listed.sort((a, b) => a.sort - b.sort);
  return [
    ...listed.map(({ sort: _sort, ...refund }) => refund),
    ...(payment.refundedAmountCents > goneCents ? [{ how: "unknown" as const, cents: payment.refundedAmountCents - goneCents, at: null, creditNoteNumber: null }] : []),
  ];
}
