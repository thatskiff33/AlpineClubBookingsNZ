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
 *   records a failure, and does neither of the above. The nightly run does it.
 *
 * All run under the caller's Payment row and take link rows last, `NOWAIT`: a
 * busy one throws, and the caller's whole transaction rolls back. All write
 * only their own keys and leave the link's `updatedAt` alone, which is when the
 * app found the note voided: the hold's order and the list's date.
 */
import { Prisma } from "@prisma/client";

import { BANK_REFUND_VOID_MARKER_KEY, CARD_REFUND_VOID_ASKED_AGAIN_KEY, CARD_REFUND_VOID_SHARE_KEY, heldCentsOrNull, readBankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import type { CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { readPaymentVoids } from "@/lib/card-refund-void-scan";
import { EXCLUDED_LEDGER_REFUND_STATUSES } from "@/lib/payment-transaction-status";
import { isRefundCreditNoteLinkCancelledInXero, REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";

/** Take these voided notes' link rows, in id order; a busy one throws (`isPostgresLockNotAvailable`). */
export async function lockVoidedNoteLinks(tx: Prisma.TransactionClient, notes: readonly CardRefundVoidedNote[]): Promise<void> {
  if (notes.length === 0) return;
  const ids = notes.map(({ link }) => link.id);
  await tx.$executeRaw`SELECT 1 FROM "XeroObjectLink" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE NOWAIT`;
}

/** The unanswered voided notes that share the answered note's pool with it. */
const othersToFreeze = (notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote) =>
  notes.filter((note) => note.link.id !== answered.link.id && note.paidAnotherWayTaskId === answered.paidAnotherWayTaskId && !readBankRefundVoidMarker(note.link.metadata));

/**
 * Whether `freezeOtherVoidShares` would cap a card refund's note below what it
 * could still come to hold. A close's pool never grows with the card refunds.
 */
export function freezeCutsOtherShares(notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote): boolean {
  if (answered.paidAnotherWayTaskId !== null) return false;
  return othersToFreeze(notes, answered).some((note) => note.capCents === null || note.awaitingOfficerCents < note.capCents);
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

async function trimToHeld(tx: Prisma.TransactionClient, noneNeeded: readonly CardRefundVoidedNote[]): Promise<void> {
  const toTrim = noneNeeded.filter(({ link, noneNeededCents }) => readBankRefundVoidMarker(link.metadata)?.amountCents !== noneNeededCents);
  await lockVoidedNoteLinks(tx, toTrim);
  for (const { link, noneNeededCents } of toTrim) {
    const trimmed = JSON.stringify({ amountCents: noneNeededCents, ...(noneNeededCents === 0 ? { outcome: "spare" } : {}) });
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${BANK_REFUND_VOID_MARKER_KEY}]::text[], ("metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text) || ${trimmed}::jsonb)
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = 'none-needed'`;
  }
}

/**
 * Before an answer and after it: cap each "none needed" note on the payment at what it still
 * holds back, and make one that holds nothing a spare, so neither ever holds
 * back a later refund.
 */
export async function trimNoneNeededVoids(tx: Prisma.TransactionClient, paymentId: string): Promise<void> {
  await trimToHeld(tx, (await readVoidsWithNoneNeeded(tx, paymentId))?.noneNeeded ?? []);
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
  if (voids.gap.coveredCents === 0 && voids.gap.cardGapCents + failedCents <= answeredCents) return trimToHeld(tx, noneNeeded);
  await takeAnswersBack(tx, noneNeeded);
}

/** Take these notes' "none needed" back, so the officer is asked again and told what was said. */
async function takeAnswersBack(tx: Prisma.TransactionClient, noneNeeded: readonly CardRefundVoidedNote[]): Promise<void> {
  await lockVoidedNoteLinks(tx, noneNeeded);
  for (const { link } of noneNeeded) {
    const marker = readBankRefundVoidMarker(link.metadata);
    const shareCents = heldCentsOrNull(marker?.amountCents);
    const askedAgain = JSON.stringify({ [CARD_REFUND_VOID_ASKED_AGAIN_KEY]: marker, ...(shareCents === null ? {} : { [CARD_REFUND_VOID_SHARE_KEY]: shareCents }) });
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = ("metadata" - ${BANK_REFUND_VOID_MARKER_KEY}::text) || ${askedAgain}::jsonb
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = 'none-needed'`;
  }
}

/**
 * The nightly run's settling of `outlived`: the card refunds' "none needed"
 * notes whose answer was about more than they now hold (`readTidyWork`,
 * `card-refund-void-scan.ts`). Where only another note's cover can explain that,
 * the answer is trimmed to what is left. Where a card refund on the payment has
 * ever failed, or (`cashMayReturn`) one is left out only for want of a receipt
 * in Xero, the money may come back, or the cover may be another refund's.
 * Trimmed there, a note would be raised for money the officer said needs none,
 * so the answer is taken back and they are asked: the safer error.
 */
export async function settleOutlivedNoneNeeded(tx: Prisma.TransactionClient, paymentId: string, outlived: readonly CardRefundVoidedNote[], cashMayReturn: boolean): Promise<void> {
  if (outlived.length === 0) return;
  if (cashMayReturn || (await tx.paymentRefund.count({ where: { paymentId, status: { in: EXCLUDED_LEDGER_REFUND_STATUSES } } })) > 0) return takeAnswersBack(tx, outlived);
  await trimToHeld(tx, outlived);
}
