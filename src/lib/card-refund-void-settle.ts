/**
 * #6010 (`INV-ADDPAY-069`): WHAT ONE ANSWER LEAVES OF THE OTHERS. The hold
 * (`card-refund-void-hold.ts`) shares a payment's gap among its voided notes
 * afresh each time it is read, so without these an answer about one note could
 * decide another's money, or a later refund's:
 *
 * - `freezeOtherVoidShares`: with $30 and $50 refunded and the $30 since
 *   failed, both refunds' voided notes hold $50 between them. Once an officer
 *   has a new note made for the one that holds it, the other may hold only
 *   what it held then, or it would take the money the new note is for.
 * - `trimNoneNeededVoids`: "none needed" on one note can leave another, already
 *   answered so, with nothing to answer. Left at its old amount, it would
 *   swallow the next refund, and nobody would be asked.
 * - `settleNoneNeededAfterFailure`: a refund that fails after its note was
 *   answered "none needed" does the same. The gap is a payment-wide figure, so
 *   the app can tell the failed refund was one the answer was about only when
 *   every card refund on the payment was: then the answer keeps what is still
 *   refunded. With any other refund there, noted, queued or neither, it is taken
 *   back and the officer asked again. Trimmed there, it would either swallow
 *   the other refund or have a note raised for money they said needs none.
 * - `settleOutlivedNoneNeeded`: an older release, back after a rollback or still
 *   running during a deploy, raises a note for money answered "none needed", or
 *   records a failure, and does neither of the above. The nightly run settles it.
 * - `askAgainForReturnedMoney`: with $50 and $30 refunded, the $50's note voided
 *   and the $30 since failed, the $30's note covers part of the $50, so an
 *   answer was about $20. Once an officer names the reversal invoice they made
 *   for the $30, that note covers nothing, and the other $30 of the $50 was
 *   never asked about. It is asked about, whatever the answer was, and never
 *   raised by itself. The same goes for a "none needed" trimmed to a spare,
 *   which that cover may be why.
 *
 * STATED LIMIT: a cap is measured from the refunded total as it stands. Two $50
 * refunds, both notes voided, with the total $50 short (#3640): answering one
 * with a new note, or one already made, caps the other at $0, and once the
 * total is put right the app raises the other $50 with nobody asked.
 *
 * STATED LIMIT: the settled cents are what an officer answered about, not what
 * the note was sent for. A new note is trimmed to what the payment still needs
 * when it is sent, so if another refund fails while it is queued, a $30 answer
 * may make a $20 note. If that $10 comes back later, the app raises it with
 * nobody asked. The payment's total in Xero is right either way.
 *
 * All run under the caller's Payment row and take link rows last, `NOWAIT`: a
 * busy one throws, and the caller's whole transaction rolls back. All write
 * only their own keys and leave the link's `updatedAt` alone, which is when the
 * app found the note voided: the hold's order and the list's date.
 */
import { Prisma } from "@prisma/client";

import { BANK_REFUND_VOID_MARKER_KEY, CARD_REFUND_VOID_ASKED_AGAIN_KEY, CARD_REFUND_VOID_SETTLED_KEY, CARD_REFUND_VOID_SHARE_KEY, readBankRefundVoidMarker, unsettledCardRefundVoidCents, type BankRefundVoidMarker, type BankRefundVoidMarkerOutcome } from "@/lib/bank-refund-void-marker";
import { readPaymentVoids, type OutlivedNoneNeeded, type PaymentVoids } from "@/lib/card-refund-void-cover";
import { readSettledVoidedNotes, type CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { isRefundCreditNoteLinkCancelledInXero, REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";

/** Take these voided notes' link rows, in id order; a busy one throws (`isPostgresLockNotAvailable`). */
export async function lockVoidedNoteLinks(tx: Prisma.TransactionClient, notes: ReadonlyArray<Pick<CardRefundVoidedNote, "link">>): Promise<void> {
  if (notes.length === 0) return;
  const ids = notes.map(({ link }) => link.id);
  await tx.$executeRaw`SELECT 1 FROM "XeroObjectLink" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE NOWAIT`;
}

/** The unanswered voided notes that share the answered note's pool with it. */
const othersToFreeze = (notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote) =>
  notes.filter((note) => note.link.id !== answered.link.id && note.paidAnotherWayTaskId === answered.paidAnotherWayTaskId && !readBankRefundVoidMarker(note.link.metadata));

/** Whether a note holds less now than it could still come to hold. */
export const couldHoldMore = (note: CardRefundVoidedNote): boolean => note.capCents === null || note.awaitingOfficerCents < note.capCents;

/**
 * Whether `freezeOtherVoidShares` would cap a card refund's note below what it
 * could still come to hold. A close's pool never grows with the card refunds.
 */
export function freezeCutsOtherShares(notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote): boolean {
  if (answered.paidAnotherWayTaskId !== null) return false;
  return othersToFreeze(notes, answered).some(couldHoldMore);
}

/**
 * Cap every other unanswered voided note of the answered note's pool at what
 * it holds now, nothing included. `notes` is the hold as it stood before the
 * answer; the caller holds their link rows (`lockVoidedNoteLinks`).
 */
export async function freezeOtherVoidShares(tx: Prisma.TransactionClient, notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote): Promise<void> {
  for (const note of othersToFreeze(notes, answered)) {
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${CARD_REFUND_VOID_SHARE_KEY}]::text[], to_jsonb(${note.awaitingOfficerCents}::int))
       WHERE "id" = ${note.link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text IS NULL`;
  }
}

const isNoneNeeded = (metadata: unknown) => isRefundCreditNoteLinkCancelledInXero(metadata) && readBankRefundVoidMarker(metadata)?.outcome === "none-needed";

/** The payment's voids as they stand, or null where no note is answered "none needed": such a payment costs one read. */
async function readVoidsWithNoneNeeded(tx: Prisma.TransactionClient, paymentId: string) {
  const links = (await tx.xeroObjectLink.findMany({ where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId }, select: { metadata: true } })) ?? [];
  if (!links.some((link) => isNoneNeeded(link.metadata))) return null;
  const voids = await readPaymentVoids(tx, paymentId);
  return voids && { gap: voids.gap, noneNeeded: voids.notes.filter(({ link }) => isNoneNeeded(link.metadata)) };
}

/** Returns how many it trimmed. */
async function trimToHeld(tx: Prisma.TransactionClient, noneNeeded: readonly CardRefundVoidedNote[]): Promise<number> {
  const toTrim = noneNeeded.filter(({ capCents, noneNeededCents }) => capCents !== noneNeededCents);
  await lockVoidedNoteLinks(tx, toTrim);
  for (const { link, noneNeededCents } of toTrim) {
    const trimmed = JSON.stringify({ amountCents: noneNeededCents, ...(noneNeededCents === 0 ? { outcome: "spare" } : {}) });
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${BANK_REFUND_VOID_MARKER_KEY}]::text[], ("metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text) || ${trimmed}::jsonb)
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = 'none-needed'`;
  }
  return toTrim.length;
}

/**
 * Before an answer and after it: cap each "none needed" note of the answered
 * note's own pool (the card refunds, or one close) at what it still holds back,
 * and make one that holds nothing a spare, so neither ever holds back a later
 * refund. An answer says nothing about another pool's money, so it leaves that
 * alone; and before an answer about a card refund, one the officer must be asked
 * about again has refused it (`readOutlivedNoneNeeded`). Returns how many it trimmed.
 */
export async function trimNoneNeededVoids(tx: Prisma.TransactionClient, paymentId: string, answered: CardRefundVoidedNote): Promise<number> {
  const noneNeeded = (await readVoidsWithNoneNeeded(tx, paymentId))?.noneNeeded ?? [];
  return trimToHeld(tx, noneNeeded.filter((note) => note.paidAnotherWayTaskId === answered.paidAnotherWayTaskId));
}

/**
 * After card refunds of `failedCents` were seen to fail
 * (`keepFailedLaterCardRefundsOwed`, or `recordOrganiserChildRefundStatus` for
 * a joiner's): trim each "none needed" about a card refund, or take it back and
 * ask again (see the module comment). Taken back, a note may hold up to what
 * its answer was about, and its link keeps that answer, so the officer is told
 * why they are asked twice. A close's note is left alone: no card refund's
 * failure changes what the bank paid.
 */
export async function settleNoneNeededAfterFailure(tx: Prisma.TransactionClient, paymentId: string, failedCents: number): Promise<void> {
  if (failedCents <= 0) return;
  const voids = await readVoidsWithNoneNeeded(tx, paymentId);
  const noneNeeded = (voids?.noneNeeded ?? []).filter((note) => note.paidAnotherWayTaskId === null);
  if (!voids || noneNeeded.length === 0) return;
  const answeredCents = noneNeeded.reduce((sum, { link }) => sum + (readBankRefundVoidMarker(link.metadata)?.amountCents ?? 0), 0);
  if (voids.gap.coveredCents === 0 && voids.gap.cardGapCents + failedCents <= answeredCents) await trimToHeld(tx, noneNeeded);
  else await takeAnswersBack(tx, noneNeeded.map((note) => ({ note, shareCents: note.capCents })));
}

/** What the officer is told they said of a note: one marked spare here was "none needed", trimmed to nothing (`trimToHeld`). */
const answerOf = (marker: BankRefundVoidMarker): BankRefundVoidMarker => (marker.outcome === "spare" ? { ...marker, outcome: "none-needed" } : marker);

/** The answers that left their money a credit note of its own. */
const NOTED_OUTCOMES: ReadonlySet<BankRefundVoidMarkerOutcome> = new Set(["fresh-note", "recorded-in-xero"]);

/**
 * Take these notes' answers back, so the officer is asked again, about `shareCents` at most, and told what was said.
 * What an answer gave a note of its own is added to the link's settled cents (`CARD_REFUND_VOID_SETTLED_KEY`) by the
 * same write. A null on either side of `||` would null the whole metadata, the note's VOIDED status with it, so both
 * sums fall back to nothing.
 */
async function takeAnswersBack(tx: Prisma.TransactionClient, answered: ReadonlyArray<{ note: Pick<CardRefundVoidedNote, "link">; shareCents: number | null }>): Promise<void> {
  await lockVoidedNoteLinks(tx, answered.map(({ note }) => note));
  for (const { note: { link }, shareCents } of answered) {
    const marker = readBankRefundVoidMarker(link.metadata);
    if (!marker) continue;
    const askedAgain = JSON.stringify({ [CARD_REFUND_VOID_ASKED_AGAIN_KEY]: answerOf(marker), ...(shareCents === null ? {} : { [CARD_REFUND_VOID_SHARE_KEY]: shareCents }) });
    const settled = NOTED_OUTCOMES.has(marker.outcome)
      ? Prisma.sql`|| jsonb_build_object(${CARD_REFUND_VOID_SETTLED_KEY}::text,
             COALESCE(("metadata" ->> ${CARD_REFUND_VOID_SETTLED_KEY}::text)::int, 0)
             + COALESCE(("metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'amountCents')::int, 0))`
      : Prisma.empty;
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = ("metadata" - ${BANK_REFUND_VOID_MARKER_KEY}::text) || ${askedAgain}::jsonb ${settled}
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = ${marker.outcome}`;
  }
}

/**
 * The nightly run's settling of the "none needed" answers `readOutlivedNoneNeeded`
 * found overtaken: one that holds nothing, and to which nothing can come back,
 * becomes a spare; any other is taken back and the officer asked again.
 */
export async function settleOutlivedNoneNeeded(tx: Prisma.TransactionClient, outlived: readonly OutlivedNoneNeeded[]): Promise<void> {
  await takeAnswersBack(tx, outlived.filter(({ askAgain }) => askAgain));
  await trimToHeld(tx, outlived.filter(({ askAgain }) => !askAgain).map(({ note }) => note));
}

/** A voided card refund note, and how much more of its own refund it could still be asked about. */
interface NoteWithRoom {
  link: CardRefundVoidedNote["link"];
  /** What it stays asked about besides: nothing where that has a note, or was no longer owed one. */
  askedCents: number;
  roomCents: number;
}

/**
 * What a note could still be asked about beyond `takenCents`, once its settled cents are off it. An amount that cannot
 * be read leaves room for all of it: that errs towards asking, as the hold does.
 */
function roomBeyond({ link, amountCents }: Pick<CardRefundVoidedNote, "link" | "amountCents">, takenCents: number): number {
  const unsettledCents = unsettledCardRefundVoidCents(amountCents, link.metadata);
  return unsettledCents === null ? Number.POSITIVE_INFINITY : Math.max(0, unsettledCents - takenCents);
}

/** The payment's voided card refund notes, a close's left out, newest void first: an older one's refund may have had the newer note. */
async function readNotesWithRoom(tx: Prisma.TransactionClient, voids: PaymentVoids): Promise<NoteWithRoom[]> {
  const holding = voids.notes
    .filter((note) => note.paidAnotherWayTaskId === null && note.capCents !== null)
    .map((note) => ({ link: note.link, askedCents: note.capCents!, roomCents: roomBeyond(note, note.capCents!) }));
  const settled = (await readSettledVoidedNotes(tx, voids.payment.id)).map((note) => ({ link: note.link, askedCents: 0, roomCents: roomBeyond(note, note.replacedCents ?? note.amountCents ?? 0) }));
  return [...holding, ...settled]
    .filter(({ roomCents }) => roomCents > 0)
    .sort((a, b) => b.link.updatedAt.getTime() - a.link.updatedAt.getTime() || (a.link.id < b.link.id ? 1 : -1));
}

/**
 * After an officer's word took cover off the payment, so that more of its card
 * refunds could be raised than `raisableBeforeCents`: ask about the difference
 * on the voided notes it was refunded under, each up to its own amount less
 * what earlier answers settled, and
 * let none of it be raised by itself. "None needed" is taken back and asked
 * about whole; "a new note" and "already made" are taken back for the rest
 * alone, since what they were about has its note; one nobody answered, held to
 * a share, may hold that much more; and a "none needed" trimmed to a spare
 * while the cover stood is asked about too. What is left was under no voided
 * note still to be answered for, and is raised as any missing note is. The caller holds
 * `lock(1)` and the Payment row, and has written what took the cover off.
 * Returns the cents asked about.
 */
export async function askAgainForReturnedMoney(tx: Prisma.TransactionClient, paymentId: string, raisableBeforeCents: number): Promise<number> {
  const voids = await readPaymentVoids(tx, paymentId);
  const returnedCents = (voids?.gap.cardNoteRaisableCents ?? 0) - raisableBeforeCents;
  if (!voids || returnedCents <= 0) return 0;
  let left = returnedCents;
  const toAsk: Array<{ note: NoteWithRoom; shareCents: number }> = [];
  for (const note of await readNotesWithRoom(tx, voids)) {
    const cents = Math.min(note.roomCents, left);
    if (cents > 0) toAsk.push({ note, shareCents: note.askedCents + cents });
    left -= cents;
  }
  await lockVoidedNoteLinks(tx, toAsk.map(({ note }) => note));
  await takeAnswersBack(tx, toAsk);
  for (const { note: { link }, shareCents } of toAsk) {
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${CARD_REFUND_VOID_SHARE_KEY}]::text[], to_jsonb(${shareCents}::int))
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text IS NULL`;
  }
  return returnedCents - left;
}
