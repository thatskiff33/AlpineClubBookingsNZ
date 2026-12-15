// #5310, ALP-917 (`INV-ADDPAY-041`): the pointer adoption of a writer that
// finds a refund note already recorded: the create builder's existing-note
// branch (`createXeroCreditNote`), the inbound credit-note sync
// (`reconcileXeroCreditNote`), the enqueue's already-linked repoint
// (`enqueueXeroRefundCreditNoteOperation`) and the booking repair's field
// backfill (`applyLocalRefundCreditNoteFieldRepair`). Each used to decide on a
// read taken outside the Payment row and then write
// `Payment.xeroRefundCreditNoteId` in a statement of its own. An inbound void
// could commit between the two and clear the pointer, and the write then put
// the voided note back; the link write after it releases such a pointer only
// when the Payment row is free (`SKIP LOCKED`), so behind a busy row the
// payment named a voided note until the nightly heal (#4161).
//
// Each writer also names the pointer its decision was made on
// (`expectedPointer`), re-read under the row: a note another writer recorded
// meanwhile (`recordCreatedRefundNote`) is never overwritten by an older one.
// A pointer released to null meanwhile (a void, the #4161 heal) does not stop
// the adoption: the eligibility check under the row still judges the note. A
// pointer that already names the very note answers "alreadySet": nothing to
// write, and the caller can say the payment names it.
//
// Kept apart from `xero-refund-note-adoption.ts`, which takes only the
// caller's transaction, so the writers that already hold the Payment row never
// reach for the shared client.
import type { Prisma } from "@prisma/client";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { adoptCanonicalRefundNote, type CanonicalRefundNoteAdoption } from "@/lib/xero-refund-note-adoption";

/**
 * What an existing-note adoption did: wrote the pointer ("adopted"), found the
 * row already naming the note ("alreadySet", nothing written) or wrote nothing
 * ("refused": another note recorded since, an ineligible note, or no row).
 */
export type ExistingRefundNoteAdoptionResult = "adopted" | "alreadySet" | "refused";

/**
 * Make an already-recorded note the payment's one refund note, if it still may
 * be, in the caller's transaction: the Payment row first
 * (`lockPaymentForRefundedTotal`, `FOR NO KEY UPDATE`, the strength the plain
 * update it replaces took), then a re-read of the pointer, then the shared
 * adoption, which re-asks eligibility under that row. An explicit void takes
 * the same row before its link (#4200), so it has either committed, and the
 * adoption writes nothing, or it waits and releases the pointer afterwards.
 *
 * `expectedPointer` is the pointer the caller's decision was made on. If the
 * row now names a different note, another writer has recorded it since: nothing
 * is written. A pointer released to null since is no reason to refuse. A row
 * already naming the note answers "alreadySet" and writes nothing; only
 * "adopted" wrote.
 */
export async function adoptExistingRefundNoteUnderRow(
  adoption: CanonicalRefundNoteAdoption,
  expectedPointer: string | null,
  tx: Prisma.TransactionClient,
): Promise<ExistingRefundNoteAdoptionResult> {
  await lockPaymentForRefundedTotal(tx, adoption.paymentId);
  const current = await tx.payment.findUnique({ where: { id: adoption.paymentId }, select: { xeroRefundCreditNoteId: true } });
  if (!current) return "refused";
  const pointer = current.xeroRefundCreditNoteId;
  if (pointer === adoption.creditNoteId) return "alreadySet";
  if (pointer !== null && pointer !== expectedPointer) return "refused";
  return (await adoptCanonicalRefundNote(adoption, tx)) ? "adopted" : "refused";
}

/**
 * `adoptExistingRefundNoteUnderRow` in a transaction of its own, on the row's
 * wait budget, for a writer holding nothing. It holds no link row and no
 * advisory key (`INV-LOCK-001`, `INV-LOCK-002`); the caller's link writes keep
 * their own transactions, after this one commits.
 */
export function adoptExistingRefundNote(
  adoption: CanonicalRefundNoteAdoption,
  expectedPointer: string | null,
): Promise<ExistingRefundNoteAdoptionResult> {
  return prisma.$transaction(
    (tx) => adoptExistingRefundNoteUnderRow(adoption, expectedPointer, tx),
    PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS,
  );
}
