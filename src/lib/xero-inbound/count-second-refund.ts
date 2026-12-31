/**
 * AN OFFICER SAID A CREDIT NOTE WAS A SECOND REFUND (ALP-1230, `INV-PAY-195`):
 * its cents have gone back, so they are counted, once, whichever way it was
 * asked: a held request declined, or a task that carried the check dismissed as
 * raised in error. That task can be for more than the note, so what a second
 * refund leaves owed goes back on the refund list as a task of its own.
 *
 * Another open task can ask about the same note, and this answers it too: what
 * that task would not owe is not promised to anybody (`notOwedByOtherTasks`), so
 * the count and the rest come out the same whichever task is dismissed first.
 *
 * Only a note Xero still holds counts: one voided since gave nothing back.
 *
 * Every write is in its caller's transaction, after its claim and under its
 * `lock(1)`, booking row and Payment row, in that order (`INV-LOCK-002`).
 */
import { BookingStatus, ManualRefundTaskKind, type Prisma } from "@prisma/client";
import { editHandBackCashCeiling, refundAppealApprovalCeiling } from "@/lib/edit-refund-hand-back";
import { asBankRefundHeldSnapshot, BANK_REFUND_HELD_EVENT_KIND, type BankRefundHeldEventSnapshot } from "@/lib/manual-settlement-reversal-event";
import { isEditRefundHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { type BookingJournalContext, postHandBackObligation } from "@/lib/member-money/doors";
import { writeMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold-write";
import { bindOrganiserExtraRefundToHandBack } from "@/lib/organiser-extra-netting";
import { refundedTotalStatus } from "./modification-note-refunds";
import { restOfCheckedRefundReason } from "@/lib/bank-refund-held-note";
import { readSupersededCaptureHeldBack } from "@/lib/superseded-capture-hold-back";
import { readUnnamedRefundNotes } from "./note-only-refunds";
import { readHeldMarker, rewriteHeldMarker } from "./unproved-note-refund";

type Tx = Prisma.TransactionClient;
type About = { refundRequestId: string } | { manualRefundTaskId: string };

/**
 * A live booking's total is decided again, which now adds the note beside the rows. A cancelled one's rows carry the
 * whole total, so the cents are folded onto them, never past what is still refundable (`refundAppealApprovalCeiling`), so
 * a hand-back still open can be paid. A note two questions named is counted once between them (`countedCents`).
 */
export async function countSecondRefund(tx: Tx, { bookingId, ...about }: { bookingId: string } & About): Promise<void> {
  const read = () => readHeldMarker(tx, bookingId, about);
  const marker = await read();
  if (!marker) throw new Error(`Held refund has no marker (ALP-1230): ${JSON.stringify(about)}`);
  const { paymentId, notes } = marker.snapshot;
  const { booking, ...payment } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { id: true, bookingId: true, status: true, amountCents: true, refundedAmountCents: true, booking: { select: { status: true, organiserSettled: true } } },
  });
  const { unnamed } = await readUnnamedRefundNotes(tx, payment.id);
  const standing = new Map(unnamed.map((note) => [note.linkedNoteId, note]));
  const already = await countedByOtherAnswers(tx, bookingId, marker.id);
  const live = booking.status !== BookingStatus.CANCELLED;
  let leftToCount = live ? Infinity : (await refundAppealApprovalCeiling(tx, { id: payment.id, bookingId }, { countingNotes: true, notOwedCents: await notOwedByOtherTasks(tx, bookingId, marker) })).ceilingCents;
  const counted = new Map<string, number>();
  for (const { creditNoteId, cents } of notes) {
    const note = standing.get(creditNoteId);
    // On a live booking the whole note is added beside the rows; on a cancelled one, the part that was in doubt.
    const secondCents = note ? (live ? (note.cents ?? cents) : Math.min(note.cents ?? cents, cents)) : 0;
    const countedCents = Math.min(leftToCount, Math.max(0, secondCents - (already.get(creditNoteId) ?? 0)));
    leftToCount -= countedCents;
    counted.set(creditNoteId, countedCents);
  }
  const countedAt = new Date().toISOString();
  await rewriteHeldMarker(tx, read, (seen) => ({ ...seen, secondRefundCountedAt: countedAt, notes: seen.notes.map((note) => ({ ...note, countedCents: counted.get(note.creditNoteId) ?? 0 })) }));
  if (live) {
    // Loaded here: it reaches the dismissal this file is called from, through the notes several payments share.
    const { decideBankTransferRefundedTotal } = await import("./retire-unlisted-credit-note-allocations");
    await decideBankTransferRefundedTotal(tx, { id: payment.id, invoiceId: null, creditNoteId: null }, true);
    return;
  }
  const countedCents = [...counted.values()].reduce((sum, cents) => sum + cents, 0);
  if (countedCents <= 0) return;
  const heldBack = await readSupersededCaptureHeldBack(tx, payment.id);
  const refundedAmountCents = payment.refundedAmountCents + countedCents;
  const status = (await refundedTotalStatus({ ...payment, booking }, refundedAmountCents, tx)).status ?? payment.status;
  await tx.payment.update({ where: { id: payment.id }, data: { refundedAmountCents, status } });
  await writeMirrorRefundIntoLedger(tx, { id: payment.id, status, refundedAmountCents }, heldBack.byTransaction, { acceptFullyRefunded: true });
}

/** What other "second refund" answers on this booking have counted of each note. */
async function countedByOtherAnswers(tx: Tx, bookingId: string, markerId: string): Promise<Map<string, number>> {
  const markers = await tx.bookingEvent.findMany({ where: { bookingId, id: { not: markerId }, snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND } }, select: { snapshot: true } });
  const counted = new Map<string, number>();
  for (const { snapshot } of markers) {
    for (const { creditNoteId, countedCents = 0 } of asBankRefundHeldSnapshot(snapshot)?.notes ?? []) counted.set(creditNoteId, (counted.get(creditNoteId) ?? 0) + countedCents);
  }
  return counted;
}

/**
 * What other open tasks about these notes would not owe now one of them is a second refund. Each of those tasks still
 * has its own answer to give, and can't be paid past what is left on the payment meanwhile.
 */
async function notOwedByOtherTasks(tx: Tx, bookingId: string, answered: { id: string; snapshot: BankRefundHeldEventSnapshot }): Promise<number> {
  const about = new Set(answered.snapshot.notes.map(({ creditNoteId }) => creditNoteId));
  const markers = await tx.bookingEvent.findMany({ where: { bookingId, id: { not: answered.id }, snapshot: { path: ["kind"], equals: BANK_REFUND_HELD_EVENT_KIND } }, select: { snapshot: true } });
  const asked = new Map(markers.flatMap(({ snapshot }) => {
    const other = asBankRefundHeldSnapshot(snapshot);
    const sharedCents = other?.notes.reduce((sum, note) => (about.has(note.creditNoteId) ? sum + note.cents : sum), 0) ?? 0;
    return other?.manualRefundTaskId && sharedCents > 0 ? [[other.manualRefundTaskId, { sharedCents, owedIfSecondCents: other.owedIfSecondCents ?? 0 }] as const] : [];
  }));
  if (asked.size === 0) return 0;
  const open = await tx.manualRefundTask.findMany({ where: { id: { in: [...asked.keys()] }, status: "OPEN" }, select: { id: true, amountCents: true, raisedAmountCents: true } });
  return open.reduce((sum, { id, amountCents, raisedAmountCents }) => {
    const { sharedCents, owedIfSecondCents } = asked.get(id)!;
    const owedCents = amountCents ?? 0;
    // Measured from what it was raised for, as a lost dispute may have lowered it since; never more than the notes in common.
    return sum + Math.min(owedCents, sharedCents, Math.max(0, (raisedAmountCents ?? owedCents) - owedIfSecondCents));
  }, 0);
}

/**
 * A task that carried the check was dismissed as raised in error: the note was a second refund. Counts it, and raises
 * what is still owed as a task of its own. Answers that amount, or null where the task carried no check.
 */
export async function answerCheckedTaskAsSecondRefund(tx: Tx, journal: BookingJournalContext, { task: { id, bookingId, paymentId }, lossTakenCents, actingMemberId }: {
  task: { id: string; bookingId: string; paymentId: string | null };
  /** What a lost dispute took off the task since it was raised: the cardholder has that part already. */
  lossTakenCents: number;
  actingMemberId: string;
}): Promise<{ stillOwedCents: number } | null> {
  const marker = await readHeldMarker(tx, bookingId, { manualRefundTaskId: id });
  if (!marker || !paymentId) return null;
  // A task put back on the list after this answer keeps its count.
  if (marker.snapshot.secondRefundCountedAt) return null;
  await countSecondRefund(tx, { bookingId, manualRefundTaskId: id });
  const task = await tx.manualRefundTask.findUniqueOrThrow({ where: { id }, select: { kind: true, occurrenceKey: true, reviewContext: true, booking: { select: { status: true } } } });
  const notOwedCents = await notOwedByOtherTasks(tx, bookingId, marker);
  const { ceilingCents } = task.booking.status === BookingStatus.CANCELLED
    ? await refundAppealApprovalCeiling(tx, { id: paymentId, bookingId }, { notOwedCents })
    : await editHandBackCashCeiling(tx, paymentId, { notOwedCents });
  const stillOwedCents = Math.min(Math.max(0, (marker.snapshot.owedIfSecondCents ?? 0) - lossTakenCents), ceilingCents);
  if (stillOwedCents <= 0) return { stillOwedCents: 0 };
  const rest = await tx.manualRefundTask.create({
    data: {
      bookingId, paymentId, amountCents: stillOwedCents, raisedAmountCents: stillOwedCents,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      // An edit's stays an edit's; a cancellation's own has no key.
      occurrenceKey: isEditRefundHandBackTask(task) ? `${task.occurrenceKey}:rest` : null,
      ...(task.reviewContext === null ? {} : { reviewContext: task.reviewContext as Prisma.InputJsonValue }),
      reason: restOfCheckedRefundReason(bookingId),
    },
    select: { id: true },
  });
  await bindOrganiserExtraRefundToHandBack(tx, { bookingId, handBackTaskId: rest.id, fromTaskId: id });
  await postHandBackObligation(tx, journal, { bookingId, taskId: rest.id, amountCents: stillOwedCents, origin: "OFFICER", actorMemberId: actingMemberId, debtorRead: "booking-row" });
  return { stillOwedCents };
}
