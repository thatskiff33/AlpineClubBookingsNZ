/**
 * #6010 (`INV-ADDPAY-069`): WHAT ONE ANSWER LEAVES OF THE OTHERS. The hold
 * (`card-refund-void-hold.ts`) shares a payment's gap among its voided notes
 * afresh each time it is read, so without these two an answer about one note
 * could decide another's money, or a later refund's:
 *
 * - `freezeOtherVoidShares`: with $30 and $50 refunded and the $30 since
 *   failed, both refunds' voided notes hold $50 between them. Once an officer
 *   has a new note made for the one that holds it, the other may hold only
 *   what it held then, or it would take the money the new note is for.
 * - `trimNoneNeededVoids`: a $50 note answered "none needed" whose refund then
 *   fails has nothing left to answer. Left at $50, it would swallow the next
 *   $50 refund, and nobody would be asked.
 *
 * STATED LIMIT: the gap is a payment-wide figure, so when some other refund on
 * the payment fails, the app cannot tell which one "none needed" was about. It
 * trims to what is still owed.
 *
 * Both run under the caller's Payment row and take link rows last, `NOWAIT`: a
 * busy one throws, and the caller's whole transaction rolls back. Both write
 * only their own key and leave the link's `updatedAt` alone, which is when the
 * app found the note voided: the hold's order and the list's date.
 */
import { Prisma } from "@prisma/client";

import { BANK_REFUND_VOID_MARKER_KEY, CARD_REFUND_VOID_SHARE_KEY, readBankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import type { CardRefundVoidedNote } from "@/lib/card-refund-void-hold";
import { readPaymentVoids } from "@/lib/card-refund-void-scan";
import { isRefundCreditNoteLinkCancelledInXero, REFUND_CREDIT_NOTE_LINK_WHERE } from "@/lib/xero-refund-note-status";

/** Take these voided notes' link rows, in id order; a busy one throws (`isPostgresLockNotAvailable`). */
export async function lockVoidedNoteLinks(tx: Prisma.TransactionClient, notes: readonly CardRefundVoidedNote[]): Promise<void> {
  if (notes.length === 0) return;
  const ids = notes.map(({ link }) => link.id);
  await tx.$queryRaw`SELECT "id" FROM "XeroObjectLink" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE NOWAIT`;
}

/**
 * Cap every other unanswered voided note of the answered note's pool at what
 * it holds now, nothing included. `notes` is the hold as it stood before the
 * answer; the caller holds their link rows (`lockVoidedNoteLinks`).
 */
export async function freezeOtherVoidShares(tx: Prisma.TransactionClient, notes: readonly CardRefundVoidedNote[], answered: CardRefundVoidedNote): Promise<void> {
  for (const note of notes) {
    if (note.link.id === answered.link.id || note.paidAnotherWayTaskId !== answered.paidAnotherWayTaskId) continue;
    if (readBankRefundVoidMarker(note.link.metadata)) continue;
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${CARD_REFUND_VOID_SHARE_KEY}]::text[], to_jsonb(${note.awaitingOfficerCents}::int))
       WHERE "id" = ${note.link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text IS NULL`;
  }
}

/**
 * Cap each "none needed" note on the payment at what it still holds back, and
 * make one that holds nothing a spare, so neither ever holds back a later
 * refund. For the answer itself, and for a card refund seen to have failed
 * (`keepFailedLaterCardRefundsOwed`); a payment with no such note costs one
 * read.
 */
export async function trimNoneNeededVoids(tx: Prisma.TransactionClient, paymentId: string): Promise<void> {
  const links = (await tx.xeroObjectLink.findMany({ where: { ...REFUND_CREDIT_NOTE_LINK_WHERE, localId: paymentId }, select: { metadata: true } })) ?? [];
  const noneNeeded = (metadata: unknown) => isRefundCreditNoteLinkCancelledInXero(metadata) && readBankRefundVoidMarker(metadata)?.outcome === "none-needed";
  if (!links.some((link) => noneNeeded(link.metadata))) return;
  const voids = await readPaymentVoids(tx, paymentId);
  const toTrim = (voids?.notes ?? []).filter(
    ({ link, noneNeededCents }) => noneNeeded(link.metadata) && readBankRefundVoidMarker(link.metadata)?.amountCents !== noneNeededCents,
  );
  await lockVoidedNoteLinks(tx, toTrim);
  for (const { link, noneNeededCents } of toTrim) {
    const trimmed = JSON.stringify({ amountCents: noneNeededCents, ...(noneNeededCents === 0 ? { outcome: "spare" } : {}) });
    await tx.$executeRaw`
      UPDATE "XeroObjectLink"
         SET "metadata" = jsonb_set("metadata", ARRAY[${BANK_REFUND_VOID_MARKER_KEY}]::text[], ("metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text) || ${trimmed}::jsonb)
       WHERE "id" = ${link.id} AND "metadata" -> ${BANK_REFUND_VOID_MARKER_KEY}::text ->> 'outcome' = 'none-needed'`;
  }
}
