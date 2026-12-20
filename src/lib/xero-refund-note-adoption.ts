// #4279, #5310: `adoptCanonicalRefundNote` makes a refund note the payment's
// one canonical refund note (`Payment.xeroRefundCreditNoteId`) under the
// Payment row, in the transaction that asks whether it still may.
// Three writers already hold that row for a claim of their own: the create's
// record (`recordCreatedRefundNote`), a refund-note repair's completion
// (`completeXeroSyncOperation` carrying `canonicalRefundNote`, in the
// Payment-first transaction `completeUnderPaymentRows`), and the #2901 Stripe
// link repair's repoint off a note it deactivated (ALP-923). The four that find a
// note already recorded (the create builder's existing-note branch, the
// inbound credit-note sync, the enqueue's already-linked repoint and the
// booking repair's field backfill) take the row through
// `adoptExistingRefundNote` (`xero-existing-refund-note.ts`), which also
// re-reads the pointer they decided on (ALP-917). A census in
// `advisory-lock-guard.test.ts` pins the other literal writes of the pointer.
// The eligibility rule itself stays in `xero-refund-note-status.ts`.
import type { Prisma } from "@prisma/client";
import {
  mayRecordAsCanonicalRefundNote,
  neverCanonicalRefundNoteIds,
  REFUND_CREDIT_NOTE_LINK_WHERE,
} from "@/lib/xero-refund-note-status";
import { compareOrdinal } from "@/lib/ordinal-order";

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
 * it under the row they already hold, and a writer finding a note already
 * recorded enters through `adoptExistingRefundNote` (or, inside a transaction
 * the writer was handed, `adoptExistingRefundNoteUnderRow`).
 */
export async function adoptCanonicalRefundNote(
  adoption: CanonicalRefundNoteAdoption,
  db: Prisma.TransactionClient,
): Promise<boolean> {
  if (!(await mayRecordAsCanonicalRefundNote(adoption.paymentId, adoption.creditNoteId, db))) return false;
  await db.payment.update({ where: { id: adoption.paymentId }, data: { xeroRefundCreditNoteId: adoption.creditNoteId } });
  return true;
}

/**
 * #4046, ALP-923: where a payment's pointer goes when the note it names stops
 * being live - the newest other active refund note that may be its one note
 * (never a per-refund note, #3880, nor a voided one, `INV-ADDPAY-041`), or
 * null. The one choice for the funnel's release after a void and the #2901
 * link repair's repoint, read on the caller's transaction under its Payment row.
 * Which notes may never be it is `neverCanonicalRefundNoteIds`, the same set
 * `mayRecordAsCanonicalRefundNote` asks, judged per note across all its links
 * (INV-SSOT), so the choice never offers a note the adoption would refuse.
 */
export async function newestLiveCanonicalRefundNoteId(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  excludingCreditNoteId?: string,
): Promise<string | null> {
  const links = await db.xeroObjectLink.findMany({
    where: {
      ...REFUND_CREDIT_NOTE_LINK_WHERE,
      localId: paymentId,
      active: true,
      ...(excludingCreditNoteId !== undefined ? { xeroObjectId: { not: excludingCreditNoteId } } : {}),
    },
    select: { id: true, xeroObjectId: true, createdAt: true },
  });
  const neverCanonical = await neverCanonicalRefundNoteIds(paymentId, db);
  const newest = [...links]
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || compareOrdinal(right.id, left.id))
    .find((link) => !neverCanonical.has(link.xeroObjectId));
  return newest?.xeroObjectId ?? null;
}
