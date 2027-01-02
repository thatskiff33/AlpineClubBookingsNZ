/**
 * A LIVE BANK TRANSFER'S UNNAMED REFUND NOTES, READ BESIDE THE REFUNDS ITS OWN
 * ROWS RECORD (ALP-1230, `INV-PAY-196`): the one answer (`INV-SSOT-001`) for the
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
import { BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE } from "@/lib/bank-refund-void-follow-up-key";
import { handBacksKeptAfterVoid } from "@/lib/refund-request-hand-backs";
import { openNonCancellationHandBackCents } from "@/lib/open-non-cancellation-hand-backs";
import { ACCOUNT_CREDIT_DISPOSITION_WHERE } from "@/lib/stripe-cash-refund-evidence";
import { compareOrdinal } from "@/lib/ordinal-order";
import { readFailedLaterCardRefunds } from "@/lib/xero-inbound/failed-card-refund-recount";
import { type HeldRefundAnswer, readHeldRefundAnswers } from "@/lib/xero-inbound/held-refund-answers";
import { type NoteOnlyReading, readUnnamedRefundNotes } from "@/lib/xero-inbound/note-only-refunds";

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
  /** Every note that is not added to the rows, answered as the same refund or not answered yet. */
  unclear: UnclearRefundNote[];
  /** What those notes come to: taken off what the links count, so no refund counts twice. */
  unclearCents: number;
  /** The part nobody has answered. */
  heldCents: number;
  /** When the first refund a note may be the paperwork for was raised, for the officer to compare. */
  refundRaisedAt: Date | null;
};

const nothingBeside = (rowsCents: number): NoteOnlyBesideRows => ({ rowsCents, provedCents: 0, unclear: [], unclearCents: 0, heldCents: 0, refundRaisedAt: null });

export async function readNoteOnlyBesideRows(tx: Tx, paymentId: string): Promise<NoteOnlyBesideRows> {
  const rows = await tx.paymentTransaction.aggregate({ where: { paymentId }, _sum: { refundedAmountCents: true } });
  const rowsCents = Math.max(0, rows._sum.refundedAmountCents ?? 0);
  const openCents = await openNonCancellationHandBackCents(tx, paymentId);
  const onRecordCents = rowsCents + openCents;
  // With no refund made or promised there is nothing a note could repeat: what the links count is the total. A card refund
  // Stripe failed is on no row, but comes off the links, so a note may be its cents sent by bank instead.
  if (onRecordCents === 0 && (await readFailedLaterCardRefunds([paymentId], tx)).length === 0) return nothingBeside(rowsCents);
  const { unnamed, aboutEveryNote, cardNotes, fallenNotes } = await readUnnamedRefundNotes(tx, paymentId);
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
    return { rowsCents, ...summed(asked), provedCents: 0, refundRaisedAt };
  }

  const explainedCents = refunds.reduce((sum, refund) => sum + refund.cents, 0);
  const everyNoteInDoubt = aboutEveryNote !== null || onRecordCents > explainedCents;
  const unclear: UnclearRefundNote[] = [];
  const failedCard = await readFailedCardRefundNotes(tx, paymentId, notes, { cardNotes, fallenNotes }, answers);
  let provedCents = 0;
  let takenCents = 0;
  // In the order they were recorded, so each is set against the refunds that came before it, once.
  for (const note of [...notes].sort((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0))) {
    if (failedCard.isItsNote(note.creditNoteId)) continue;
    const beforeCents = refunds.reduce((sum, { raisedAt, cents }) => (note.since === null || raisedAt <= note.since ? sum + cents : sum), 0);
    const repeatableCents = Math.max(0, Math.min(onRecordCents, everyNoteInDoubt ? onRecordCents : beforeCents) - takenCents);
    const known = answers.get(note.creditNoteId);
    // With no amount of its own, an answered note is what was asked about, however much has been refunded since.
    const noteCents = note.cents ?? (known?.answer === "second" ? known.cents : Math.min(repeatableCents, known?.answer === "same" ? known.cents : Infinity));
    // "The same refund" was said of the cents asked about, so it never stretches to more of the note.
    const doubtableCents = known?.answer === "second" ? 0 : Math.min(noteCents, known?.answer === "same" ? known.cents : Infinity);
    // In doubt beside a failed card refund, it is held whole and uses up no other refund's cents: those may have a note of their own.
    const inDoubt = failedCard.inDoubt(note.creditNoteId);
    const repeatedCents = inDoubt ? 0 : Math.min(doubtableCents, repeatableCents);
    const unclearCents = inDoubt ? doubtableCents : repeatedCents + failedCard.leftFor(note.since, doubtableCents - repeatedCents);
    provedCents += Math.max(0, noteCents - unclearCents);
    if (unclearCents === 0) continue;
    takenCents += repeatedCents;
    unclear.push(unclearNote(note, unclearCents, known?.answer === "second" ? null : (known?.answer ?? null)));
  }
  return { rowsCents, ...summed(unclear), provedCents, refundRaisedAt };
}

/**
 * WHICH NOTE IS A CARD REFUND STRIPE FAILED LATER'S. Its note stays in Xero, and several writers raise one that names no
 * refund, so it reads as a refund only a note records. Nothing went back for it. A failed refund some card note answers,
 * a voided one too, has its paperwork. For any other, a note the app raised for exactly its cents since it was made is
 * that paperwork (`isItsNote`), neither counted nor asked about. Never one typed into Xero, which may be the same cents
 * sent by bank once the card refund failed. Where no note is, `leftFor` says how much of a later note may be it, which
 * is held like any other doubt. An older bank refund's note is never either: the card refund did not
 * exist yet. Nor is one an officer has called a second refund.
 *
 * WHERE MORE NOTES of its cents stand, typed ones included, nothing says what the rest are: another refund, or paperwork
 * raised twice. Each failure takes the latest the app raised, which of equal notes it is making no difference to the money,
 * and an officer is asked about every other one a failure could have had (`inDoubt`), whenever it was recorded. Counting the
 * failures instead would let a later one, too late to have had a note, settle an older note nobody was asked about.
 * Where a note that no longer stands could have been its paperwork, none is taken: what stands may be another refund.
 */
async function readFailedCardRefundNotes(
  tx: Tx,
  paymentId: string,
  notes: ReadonlyArray<{ creditNoteId: string; cents: number | null; since: Date | null; raisedByApp: boolean }>,
  { cardNotes, fallenNotes }: Pick<NoteOnlyReading, "cardNotes" | "fallenNotes">,
  answers: ReadonlyMap<string, HeldRefundAnswer>,
) {
  const spareCardNotes = cardNotes.flatMap((note) => (note.cardRefundId === null ? [note.cents] : []));
  const itsNotes = new Set<string>();
  const couldBeIts = new Set<string>();
  const answeringFor = new Set<string>();
  const withoutNote: Array<{ madeAt: Date; leftCents: number }> = [];
  const mayBe = (since: Date | null, madeAt: Date) => since === null || since >= madeAt;
  const at = (since: Date | null) => since?.getTime() ?? 0;
  const latestFirst = [...notes].sort((a, b) => at(b.since) - at(a.since) || compareOrdinal(b.creditNoteId, a.creditNoteId));
  const failures = [...(await readFailedLaterCardRefunds([paymentId], tx))].sort((a, b) => at(b.madeAt) - at(a.madeAt));
  const unanswered = failures.filter(({ stripeRefundId, amountCents }) => {
    if (cardNotes.some((note) => note.cardRefundId === stripeRefundId)) return false;
    const spare = spareCardNotes.indexOf(amountCents);
    if (spare >= 0) spareCardNotes.splice(spare, 1);
    return spare < 0;
  });
  const couldBe = ({ amountCents, madeAt }: (typeof failures)[number]) =>
    latestFirst.filter((note) => note.cents === amountCents && mayBe(note.since, madeAt) && answers.get(note.creditNoteId)?.answer !== "second");
  for (const failure of unanswered) {
    const { amountCents, madeAt } = failure;
    const candidates = couldBe(failure);
    for (const note of candidates) couldBeIts.add(note.creditNoteId);
    const mayHaveFallen = fallenNotes.some((note) => (note.cents ?? amountCents) >= amountCents && mayBe(note.since, madeAt));
    const its = mayHaveFallen ? undefined : candidates.find((note) => note.raisedByApp && !itsNotes.has(note.creditNoteId));
    // A note of its exact cents answers for it before one of another amount does, whichever came first.
    const held = its ?? candidates.find((note) => !itsNotes.has(note.creditNoteId) && !answeringFor.has(note.creditNoteId));
    if (its) itsNotes.add(its.creditNoteId);
    else if (held) answeringFor.add(held.creditNoteId);
    else withoutNote.push({ madeAt, leftCents: amountCents });
  }
  return {
    isItsNote: (creditNoteId: string): boolean => itsNotes.has(creditNoteId),
    /** Of the cents of a failed refund it could have been the paperwork for, and not the note taken for any. */
    inDoubt: (creditNoteId: string): boolean => couldBeIts.has(creditNoteId) && !itsNotes.has(creditNoteId),
    /** Up to `wantedCents` of a note recorded at `since`, each failed refund's cents used once. */
    leftFor(since: Date | null, wantedCents: number): number {
      let foundCents = 0;
      for (const refund of withoutNote) {
        if (!mayBe(since, refund.madeAt)) continue;
        const cents = Math.min(refund.leftCents, wantedCents - foundCents);
        refund.leftCents -= cents;
        foundCents += cents;
      }
      return foundCents;
    },
  };
}

/** The live notes that may record a refund of their own, each with the officer's answer about it and what that answer put on the total: not a failed card refund's, nor one an officer has called the same refund. */
export async function readRefundNotesBesideFailures(tx: Tx, { bookingId, paymentId }: { bookingId: string; paymentId: string }): Promise<Array<NoteOnlyReading["unnamed"][number] & { answer: HeldRefundAnswer["answer"] | null; countedCents: number }>> {
  const reading = await readUnnamedRefundNotes(tx, paymentId);
  if (reading.unnamed.length === 0) return [];
  const answers = await readHeldRefundAnswers(tx, bookingId);
  const linked = reading.unnamed.flatMap((note) => (note.linkedNoteId === null ? [] : [{ ...note, creditNoteId: note.linkedNoteId }]));
  const failedCard = await readFailedCardRefundNotes(tx, paymentId, linked, reading, answers);
  return reading.unnamed.flatMap((note) => {
    const known = note.linkedNoteId === null ? undefined : answers.get(note.linkedNoteId);
    const answer = known?.answer ?? null;
    return answer === "same" || (note.linkedNoteId !== null && failedCard.isItsNote(note.linkedNoteId)) ? [] : [{ ...note, answer, countedCents: known?.countedCents ?? 0 }];
  });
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
 * hand-back, marked paid or still open, and an edit's account credit. Never a request's whose note Xero voided and whose
 * money the club then kept (#4391): its hand-back stays marked paid, but no refund stands for it.
 */
async function readRefundsOnRecord(tx: Tx, { paymentId, bookingId }: { paymentId: string; bookingId: string }): Promise<Array<{ cents: number; raisedAt: Date }>> {
  const tasks = await tx.manualRefundTask.findMany({ where: { paymentId, OR: [{ status: { in: ["OPEN", "COMPLETED"] } }, BANK_REFUND_VOID_FOLLOW_UP_TASK_WHERE] }, select: { id: true, status: true, kind: true, occurrenceKey: true, amountCents: true, createdAt: true, reviewContext: true } });
  const kept = handBacksKeptAfterVoid(tasks);
  const credits = await tx.memberCredit.findMany({ where: { sourceBookingId: bookingId, ...ACCOUNT_CREDIT_DISPOSITION_WHERE }, select: { amountCents: true, createdAt: true } });
  return [...tasks.filter((task) => isEditRefundHandBackTask(task) || (isRefundRequestHandBackTask(task) && !kept.has(task.id))), ...credits]
    .map(({ amountCents, createdAt }) => ({ cents: Math.max(0, amountCents ?? 0), raisedAt: createdAt }));
}
