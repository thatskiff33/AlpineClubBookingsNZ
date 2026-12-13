import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { adoptCanonicalRefundNote, type CanonicalRefundNoteAdoption } from "@/lib/xero-refund-note-adoption";

export function adoptExistingRefundNote(adoption: CanonicalRefundNoteAdoption): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    await lockPaymentForRefundedTotal(tx, adoption.paymentId);
    return adoptCanonicalRefundNote(adoption, tx);
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}
