/**
 * EVERY REFUND THE APP HAS ON RECORD FOR A PAYMENT, for the officer who looks
 * for one at the bank that is not among them (ALP-1230, `INV-PAY-195`,
 * `refunds-on-record-words.ts`):
 *
 * - each hand-back marked paid, by bank transfer or in cash as the member money
 *   journal says, or still on the refund list: an edit's, a refund request's or
 *   a cancellation's. One settled as account credit is that credit, once; one
 *   back on the list because its note was voided is listed there, not twice;
 * - each account credit given for the booking;
 * - each card refund that stood;
 * - each bank refund known only from its credit note, where the note counts: an
 *   officer called it a second refund, or it is older than every other refund
 *   here. Never one asked about, nor a later one nobody has asked about, which
 *   may be the paperwork for a refund already listed: listed too, one refund at
 *   the bank would stand for two here, and hide a second;
 * - what the payment counts beyond all of those, with no record of its own. An
 *   invoice correction is counted there but gave no money back
 *   (`INV-PAY-126`), so it is taken off.
 *
 * Read as things stand, never stored, so a refund marked paid since the
 * question was asked is listed as paid. Reads only.
 */
import type { Prisma } from "@prisma/client";
import { CANCELLATION_HAND_BACK_WHERE, NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import type { RefundOnRecord } from "@/lib/refunds-on-record-words";
import { readBankRefundVoidFollowUpContext } from "@/lib/bank-refund-void-follow-up-copy";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { ACCOUNT_CREDIT_DISPOSITION_WHERE } from "@/lib/stripe-cash-refund-evidence";
import { readRefundNotesBesideFailures } from "./note-only-beside-rows";

type Tx = Prisma.TransactionClient;

export async function readRefundsOnRecord(
  db: Tx,
  { bookingId, paymentId, aboutNoteIds, exceptTaskId }: { bookingId: string; paymentId: string; aboutNoteIds: readonly string[]; /** The refund task the question is on: it is what waits to be paid. */ exceptTaskId?: string },
): Promise<RefundOnRecord[]> {
  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { id: true, bookingId: true, source: true, status: true, amountCents: true, refundedAmountCents: true, xeroInvoiceId: true } });
  const everyTask = await db.manualRefundTask.findMany({
    where: {
      paymentId,
      settledAsCreditId: null,
      OR: [CANCELLATION_HAND_BACK_WHERE, NON_CANCELLATION_HAND_BACK_WHERE],
      ...(exceptTaskId ? { NOT: { id: exceptTaskId } } : {}),
    },
    select: { id: true, status: true, amountCents: true, createdAt: true, completedAt: true, reviewContext: true },
  });
  // A voided note's refund is asked about again on a task of its own, while the first one stays completed. That task says
  // whether the money went, dismissed ones too: then it did not.
  const askedAgain = new Set(everyTask.flatMap((task) => readBankRefundVoidFollowUpContext(task.reviewContext)?.originalTaskId ?? []));
  const tasks = everyTask.filter((task) => task.status !== "DISMISSED" && !askedAgain.has(task.id));
  const paidAs = await readPaidAs(db, tasks.flatMap((task) => (task.status === "COMPLETED" ? [task.id] : [])));
  const credits = await db.memberCredit.findMany({ where: { sourceBookingId: bookingId, ...ACCOUNT_CREDIT_DISPOSITION_WHERE }, select: { amountCents: true, createdAt: true } });
  const cards = await db.paymentRefund.findMany({ where: { paymentId, status: { notIn: [...EXCLUDED_LEDGER_REFUND_STATUSES] } }, select: { amountCents: true, createdAt: true, stripeCreatedAt: true } });
  const about = new Set(aboutNoteIds);
  const listed: Array<RefundOnRecord & { sort: number }> = [];
  const add = (how: RefundOnRecord["how"], cents: number | null, at: Date | null, creditNoteNumber: string | null = null) => {
    if ((cents ?? 0) > 0) listed.push({ how, cents: cents!, at: at?.toISOString() ?? null, creditNoteNumber, sort: at?.getTime() ?? 0 });
  };
  for (const task of tasks) add(task.status === "OPEN" ? "to-pay" : (paidAs.get(task.id) ?? "by-hand"), task.amountCents, task.status === "OPEN" ? task.createdAt : (task.completedAt ?? task.createdAt));
  for (const credit of credits) add("credit", credit.amountCents, credit.createdAt);
  for (const card of cards) add("card", card.amountCents, card.stripeCreatedAt ?? card.createdAt);
  const raisedAt = [...tasks, ...credits, ...cards.map((card) => ({ createdAt: card.stripeCreatedAt ?? card.createdAt }))].map(({ createdAt }) => createdAt.getTime());
  const firstRaisedAt = Math.min(Infinity, ...raisedAt);
  for (const note of await readRefundNotesBesideFailures(db, { bookingId, paymentId })) {
    const counts = note.answer === "second" || (note.since !== null && note.since.getTime() < firstRaisedAt);
    if (counts && (note.linkedNoteId === null || !about.has(note.linkedNoteId))) add("note", note.cents, note.since, note.number);
  }
  const goneCents = listed.reduce((sum, { how, cents }) => (how === "to-pay" ? sum : sum + cents), 0);
  const { readRecountedRefundedTotal } = await import("./recounted-refunded-total");
  const { correctionCents } = await readRecountedRefundedTotal(db, payment, payment.refundedAmountCents);
  const unknownCents = payment.refundedAmountCents - goneCents - correctionCents;
  listed.sort((a, b) => a.sort - b.sort);
  return [
    ...listed.map(({ sort: _sort, ...refund }) => refund),
    ...(unknownCents > 0 ? [{ how: "unknown" as const, cents: unknownCents, at: null, creditNoteNumber: null }] : []),
  ];
}

/** How each completed hand-back was paid, from its payment in the member money journal. Absent where the journal has none. */
async function readPaidAs(db: Tx, taskIds: readonly string[]): Promise<Map<string, "bank" | "cash">> {
  const taskOf = new Map(taskIds.map((id) => [memberMoneyEventKeys.handBackPaid(id) as string, id]));
  if (taskOf.size === 0) return new Map();
  const lines = await db.memberMoneyLine.findMany({
    where: { account: { in: ["BANK", "CASH"] }, side: "CREDIT", journal: { event: { eventKey: { in: [...taskOf.keys()] } } } },
    select: { account: true, journal: { select: { event: { select: { eventKey: true } } } } },
  });
  return new Map(lines.map(({ account, journal }) => [taskOf.get(journal.event.eventKey)!, account === "CASH" ? "cash" : "bank"] as const));
}
