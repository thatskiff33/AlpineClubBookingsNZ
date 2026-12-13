// #5310 (`INV-ADDPAY-041`): the pointer adoption of a writer that finds a
// refund note already recorded and holds no lock of its own: the create
// builder's existing-note branch (`createXeroCreditNote`) and the inbound
// credit-note sync (`reconcileXeroCreditNote`). Each used to ask
// `mayRecordAsCanonicalRefundNote` on the shared client and then write
// `Payment.xeroRefundCreditNoteId` in a statement of its own. An inbound void
// could commit between the two and clear the pointer, and the write then put
// the voided note back; the link write after it releases such a pointer only
// when the Payment row is free (`SKIP LOCKED`), so behind a busy row the
// payment named a voided note until the nightly heal (#4161).
//
// Kept apart from `xero-refund-note-adoption.ts`, which takes only the
// caller's transaction, so the writers that already hold the Payment row never
// reach for the shared client.
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { adoptCanonicalRefundNote, type CanonicalRefundNoteAdoption } from "@/lib/xero-refund-note-adoption";

/**
 * Make an already-recorded note the payment's one refund note, if it still may
 * be, in a transaction of its own: the Payment row first
 * (`lockPaymentForRefundedTotal`, on the row's wait budget), then the shared
 * adoption, which re-asks eligibility under that row. An explicit void takes
 * the same row before its link (#4200), so it has either committed, and the
 * adoption writes nothing, or it waits and releases the pointer afterwards.
 * Answers whether it wrote. It holds no link row and no advisory key
 * (`INV-LOCK-001`, `INV-LOCK-002`); the caller's link writes keep their own
 * transactions, after this one commits.
 */
export function adoptExistingRefundNote(adoption: CanonicalRefundNoteAdoption): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, adoption.paymentId);
    return adoptCanonicalRefundNote(adoption, tx);
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}
