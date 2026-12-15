// #4279, #5310: `adoptCanonicalRefundNote` makes a refund note the payment's
// one canonical refund note (`Payment.xeroRefundCreditNoteId`) under the
// Payment row, in the transaction that asks whether it still may.
// Two writers already hold that row for a claim of their own: the create's
// record (`recordCreatedRefundNote`) and a refund-note repair's completion
// (`completeXeroSyncOperation` carrying `canonicalRefundNote`, in the
// Payment-first transaction `completeUnderPaymentRows`). The two that find a
// note already recorded and hold nothing (the create builder's existing-note
// branch, the inbound credit-note sync) take the row through
// `adoptExistingRefundNote` (`xero-existing-refund-note.ts`). Not yet all
// writers: the enqueue's already-linked repoint (`xero-operation-outbox.ts`)
// and the booking repair's local field repair
// (`applyLocalRefundCreditNoteFieldRepair`, `xero-booking-repair-passes.ts`)
// still write the pointer outside this; queued as Sekreton ALP-917.
// The eligibility rule itself stays in `xero-refund-note-status.ts`.
import type { Prisma } from "@prisma/client";
import { mayRecordAsCanonicalRefundNote } from "@/lib/xero-refund-note-status";

/**
 * #4279: a completion's request that its note become the payment's one
 * canonical refund note (`Payment.xeroRefundCreditNoteId`), carried on the
 * completion (`XeroSyncOperationCompletion.canonicalRefundNote`) so the write
 * commits with the claim it depends on, or not at all.
 */
export interface CanonicalRefundNoteAdoption {
  paymentId: string;
  creditNoteId: string;
}

/**
 * #4279: write the note into the payment's pointer when it may be the
 * canonical note (`mayRecordAsCanonicalRefundNote`, asked on the caller's
 * transaction). The caller holds the Payment row, so a void naming the note
 * has committed before the check or waits until after this commit, where its
 * own pointer release runs. Answers whether it wrote. The one
 * pointer-adoption rule: the create's record and a repair's completion call
 * it under the row they already hold, and a writer holding nothing enters
 * through `adoptExistingRefundNote`.
 */
export async function adoptCanonicalRefundNote(
  adoption: CanonicalRefundNoteAdoption,
  db: Prisma.TransactionClient,
): Promise<boolean> {
  if (!(await mayRecordAsCanonicalRefundNote(adoption.paymentId, adoption.creditNoteId, db))) return false;
  await db.payment.update({ where: { id: adoption.paymentId }, data: { xeroRefundCreditNoteId: adoption.creditNoteId } });
  return true;
}
