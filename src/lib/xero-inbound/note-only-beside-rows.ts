/**
 * A LIVE BANK TRANSFER'S UNNAMED REFUND NOTES, READ BESIDE THE REFUNDS ITS OWN
 * ROWS RECORD (ALP-1230, `INV-PAY-195`): the one answer (`INV-SSOT-001`) for the
 * refunded total and for the money held while an officer checks.
 *
 * A refund typed straight into Xero is known only from its credit note, and the
 * rows know nothing of it. An edit's refund is on the rows, and its own note may
 * not be in Xero yet. Taking the larger of the two loses the smaller one, so a
 * cancel gave back $440 of $400. They are added together, where the note is
 * certainly another refund.
 *
 * PROVED: a note recorded before any refund the rows hold was raised. It cannot
 * be the paperwork for one that did not exist yet.
 *
 * UNCLEAR: a note recorded since. It may be the paperwork for that refund, even
 * where the app made that refund's own note (owner decision, 31 Dec 2026), or a
 * second refund. It can be the same money only up to what those refunds came to,
 * so anything above that is proved. Where nothing says which refund a note is
 * about (`aboutEveryNote`), or the rows hold money no refund on record explains,
 * every note is unclear up to all the rows hold. A note with no readable amount
 * is taken as the refunds it may be the paperwork for.
 *
 * AN EDIT'S OR AN APPROVED REQUEST'S REFUND STILL ON THE REFUND LIST counts as
 * one too: an officer can send it and type its note before marking it paid. The
 * rows do not hold it yet, and every refund sized meanwhile is net of it
 * (`INV-PAY-117`), so the note's cents are not added until it is known.
 *
 * THE ANSWER, PER NOTE, is the officer's (`held-refund-answers.ts`). The same
 * refund: its cents are never counted beside the rows. A second refund: counted
 * beside them.
 *
 * ON A CANCELLED BOOKING the rows carry everything counted
 * (`ROWS_CARRY_THE_CORRECTION`), so nothing is added beside them and no new note
 * is doubted. Only a note already asked about is kept off what the links count,
 * until it is answered as a second refund.
 *
 * LIMIT: a note an officer resolved by hand with no live link counts nowhere
 * here, as no writer of the total counts it.
 *
 * Reads only, on the caller's client, under the locks the caller holds.
 */
import { BookingStatus, type Prisma } from "@prisma/client";
import { isEditRefundHandBackTask, isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { openNonCancellationHandBackCents } from "@/lib/open-non-cancellation-hand-backs";
import { ACCOUNT_CREDIT_DISPOSITION_WHERE } from "@/lib/stripe-cash-refund-evidence";
import { type HeldRefundAnswer, readHeldRefundAnswers } from "@/lib/xero-inbound/held-refund-answers";
import { type NoteOnlyReading, readUnnamedRefundNotes } from "@/lib/xero-inbound/note-only-refunds";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";

type Tx = Prisma.TransactionClient;

/** A note that may be the paperwork for a refund the rows already hold. */
export type UnclearRefundNote = {
  creditNoteId: string;
  creditNoteNumber: string | null;
  /** The cents that may be that same refund. */
  cents: number;
  recordedAt: Date | null;
  /** Null: nobody has been asked about it. */
  answer: Exclude<HeldRefundAnswer["answer"], "second"> | null;
};

export type NoteOnlyBesideRows = {
  /** What the payment's rows record refunded. */
  rowsCents: number;
  /** Refunds no row holds, to add to the rows. */
  provedCents: number;
  /** The most of `provedCents` that may be notes of card refunds Stripe failed later, whose money is back with the club (`failedCardNoteCents`). */
  failedCardNoteCents: number;
  /** Every note that is not added to the rows, answered as the same refund or not answered yet. */
  unclear: UnclearRefundNote[];
  /** What those notes come to: taken off what the links count, so no refund counts twice. */
  unclearCents: number;
  /** The part nobody has answered. */
  heldCents: number;
  /** When the first refund a note may be the paperwork for was raised, for the officer to compare. */
  refundRaisedAt: Date | null;
};

const nothingBeside = (rowsCents: number): NoteOnlyBesideRows => ({ rowsCents, provedCents: 0, failedCardNoteCents: 0, unclear: [], unclearCents: 0, heldCents: 0, refundRaisedAt: null });

export async function readNoteOnlyBesideRows(tx: Tx, paymentId: string): Promise<NoteOnlyBesideRows> {
  const rows = await tx.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const rowsCents = Math.max(0, rows._sum.refundedAmountCents ?? 0);
  const openCents = await openNonCancellationHandBackCents(tx, paymentId);
  const onRecordCents = rowsCents + openCents;
  // With no refund made or promised there is nothing a note could repeat: what the links count is the total.
  if (onRecordCents === 0) return nothingBeside(rowsCents);
  const { unnamed, aboutEveryNote, cardNotes } = await readUnnamedRefundNotes(tx, paymentId);
  const notes = unnamed.flatMap((note) => (note.linkedNoteId === null ? [] : [{ ...note, creditNoteId: note.linkedNoteId }]));
  if (notes.length === 0) return nothingBeside(rowsCents);

  const { bookingId, booking } = await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { bookingId: true, booking: { select: { status: true } } } });
  const answers = await readHeldRefundAnswers(tx, bookingId);
  const refunds = await readRefundsOnRecord(tx, { paymentId, bookingId });
  const refundRaisedAt = refunds.reduce<Date | null>((first, { raisedAt }) => (first === null || raisedAt < first ? raisedAt : first), null);

  if (booking.status === BookingStatus.CANCELLED) {
    const asked = notes.flatMap((note): UnclearRefundNote[] => {
      const known = answers.get(note.creditNoteId);
      if (!known || known.answer === "second") return [];
      return [unclearNote(note, Math.min(note.cents ?? known.cents, known.cents), known.answer)];
    });
    return { rowsCents, ...summed(asked), provedCents: 0, failedCardNoteCents: 0, refundRaisedAt };
  }

  const explainedCents = refunds.reduce((sum, refund) => sum + refund.cents, 0);
  const everyNoteInDoubt = aboutEveryNote !== null || onRecordCents > explainedCents;
  const unclear: UnclearRefundNote[] = [];
  const proved: Array<{ cents: number; since: Date | null }> = [];
  let takenCents = 0;
  // In the order they were recorded, so each is set against the refunds that came before it, once.
  for (const note of [...notes].sort((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0))) {
    const beforeCents = refunds.reduce((sum, { raisedAt, cents }) => (note.since === null || raisedAt <= note.since ? sum + cents : sum), 0);
    const repeatableCents = Math.max(0, Math.min(onRecordCents, everyNoteInDoubt ? onRecordCents : beforeCents) - takenCents);
    const known = answers.get(note.creditNoteId);
    // With no amount of its own, an answered note is what was asked about, however much has been refunded since.
    const noteCents = note.cents ?? (known?.answer === "second" ? known.cents : Math.min(repeatableCents, known?.answer === "same" ? known.cents : Infinity));
    // "The same refund" was said of the cents asked about, so it never stretches to more of the note.
    const unclearCents = known?.answer === "second" ? 0 : Math.min(noteCents, repeatableCents, known?.answer === "same" ? known.cents : Infinity);
    if (noteCents > unclearCents) proved.push({ cents: noteCents - unclearCents, since: note.since });
    if (unclearCents === 0) continue;
    takenCents += unclearCents;
    unclear.push(unclearNote(note, unclearCents, known?.answer === "second" ? null : (known?.answer ?? null)));
  }
  const provedCents = proved.reduce((sum, { cents }) => sum + cents, 0);
  return { rowsCents, ...summed(unclear), provedCents, failedCardNoteCents: await failedCardNoteCents(tx, paymentId, proved, cardNotes), refundRaisedAt };
}

/**
 * How much of the proved notes may be the paperwork of a card refund Stripe failed later. Its note stays in Xero, and
 * several writers raise one that names no refund, so it reads as a refund only a note records. Nothing went back for it.
 * Only a failed refund no card note answers, and only a note recorded since it was made: an older bank refund's note can
 * never be a card refund that did not exist yet. The writer takes off no more than its own reading of the failures
 * (`LinkedRefundedTotal.failedCardRefundCents`).
 */
async function failedCardNoteCents(tx: Tx, paymentId: string, proved: ReadonlyArray<{ cents: number; since: Date | null }>, cardNotes: NoteOnlyReading["cardNotes"]): Promise<number> {
  if (proved.length === 0) return 0;
  const failed = await tx.paymentRefund.findMany({
    where: { paymentId, status: { in: [...EXCLUDED_LEDGER_REFUND_STATUSES] }, stripeRefundId: { notIn: cardNotes.flatMap(({ cardRefundId }) => cardRefundId ?? []) } },
    select: { amountCents: true, createdAt: true, stripeCreatedAt: true },
  });
  if (failed.length === 0) return 0;
  const firstMadeAt = Math.min(...failed.map(({ createdAt, stripeCreatedAt }) => Math.min(createdAt.getTime(), stripeCreatedAt?.getTime() ?? Infinity)));
  const answeredCents = cardNotes.reduce((sum, note) => (note.cardRefundId === null ? sum + note.cents : sum), 0);
  const unansweredCents = Math.max(0, failed.reduce((sum, { amountCents }) => sum + Math.max(0, amountCents), 0) - answeredCents);
  const sinceCents = proved.reduce((sum, { cents, since }) => (since === null || since.getTime() >= firstMadeAt ? sum + cents : sum), 0);
  return Math.min(unansweredCents, sinceCents);
}

const unclearNote = (note: { creditNoteId: string; number: string | null; since: Date | null }, cents: number, answer: UnclearRefundNote["answer"]): UnclearRefundNote => ({
  creditNoteId: note.creditNoteId,
  creditNoteNumber: note.number,
  cents,
  recordedAt: note.since,
  answer,
});

function summed(unclear: UnclearRefundNote[]): Pick<NoteOnlyBesideRows, "unclear" | "unclearCents" | "heldCents"> {
  const total = (of: UnclearRefundNote[]) => of.reduce((sum, note) => sum + note.cents, 0);
  return { unclear, unclearCents: total(unclear), heldCents: total(unclear.filter((note) => note.answer !== "same")) };
}

/**
 * The refunds a live payment has on record, each with when it was raised: an edit's or an approved refund request's
 * hand-back, marked paid or still open, and an edit's account credit.
 */
async function readRefundsOnRecord(tx: Tx, { paymentId, bookingId }: { paymentId: string; bookingId: string }): Promise<Array<{ cents: number; raisedAt: Date }>> {
  const tasks = await tx.manualRefundTask.findMany({ where: { paymentId, status: { in: ["OPEN", "COMPLETED"] } }, select: { kind: true, occurrenceKey: true, amountCents: true, createdAt: true } });
  const credits = await tx.memberCredit.findMany({ where: { sourceBookingId: bookingId, ...ACCOUNT_CREDIT_DISPOSITION_WHERE }, select: { amountCents: true, createdAt: true } });
  return [...tasks.filter((task) => isEditRefundHandBackTask(task) || isRefundRequestHandBackTask(task)), ...credits]
    .map(({ amountCents, createdAt }) => ({ cents: Math.max(0, amountCents ?? 0), raisedAt: createdAt }));
}
