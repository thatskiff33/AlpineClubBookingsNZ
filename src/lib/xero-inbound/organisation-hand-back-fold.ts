import { PaymentStatus, type Prisma } from "@prisma/client";
import { readHandBackAllocationHeldBack } from "@/lib/card-plan-held-back";
import { writeMirrorRefundIntoLedger } from "@/lib/mirror-refund-fold-write";
import { CAPTURED_TRANSACTION_STATUS_LIST } from "@/lib/payment-transaction-status";

/** A payment's captured rows, what they show refunded, and what the stored total counts that no row shows. */
async function readRefundedFigures(tx: Prisma.TransactionClient, paymentId: string) {
  const { refundedAmountCents, transactions } = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      refundedAmountCents: true,
      transactions: { where: { status: { in: [...CAPTURED_TRANSACTION_STATUS_LIST] } }, select: { id: true, amountCents: true, refundedAmountCents: true } },
    },
  });
  const rowsRefundedCents = transactions.reduce((sum, row) => sum + row.refundedAmountCents, 0);
  return { transactions, rowsRefundedCents, unshownCents: Math.max(0, refundedAmountCents - rowsRefundedCents) };
}

/**
 * The refunded cents no captured row shows: a counted invoice correction, which
 * Xero holds already. A hand-back sized at a figure nobody has read leaves them
 * out (`organisation-hand-back.ts`), and the fold below writes the same cents.
 */
export async function refundedCentsNoRowShows(tx: Prisma.TransactionClient, paymentId: string): Promise<number> {
  return (await readRefundedFigures(tx, paymentId)).unshownCents;
}

/**
 * ALP-1068 (`INV-PAY-126`): an organisation's cash is handed back by hand, and
 * recording that writes it to the rows, where a recount of a CANCELLED booking
 * takes a counted invoice correction to be already. Two settles leave or find
 * such a booking CANCELLED with no cancel to fold the correction: cash that
 * arrives after the cancel, and cash that arrives when the beds are gone. So it
 * is folded here, as a cancel folds it.
 *
 * What is folded is the smaller of what no row shows (the stored total less the
 * rows' refunds) and the room left on the captured rows once `handBackCents`
 * and the cash already held for something else are kept free. That is the room
 * the hand-back's own close asks for, read the same way
 * (`readHandBackAllocationHeldBack`, then every captured row together), so the
 * close never fails because of the fold. Handed back in full, nothing is left
 * to fold and the rows' own total is the payment.
 *
 * Decided on those figures, not on the payment's status: a transfer cancelled
 * unpaid can reach here with its correction stored already. The caller must not
 * call it twice for one receipt, as the hand-back may have been closed between.
 *
 * Runs in the settle's transaction, which holds `lock(1)` (asserted by that
 * read) and the Payment row and has written the receipts and the payment's
 * columns; no lock of its own.
 */
export async function foldCorrectionBesideHandBack(
  tx: Prisma.TransactionClient,
  { paymentId, handBackCents }: { paymentId: string; handBackCents: number },
): Promise<void> {
  const { transactions, rowsRefundedCents, unshownCents } = await readRefundedFigures(tx, paymentId);
  if (unshownCents === 0) return;
  const { byTransaction } = await readHandBackAllocationHeldBack(tx, paymentId, true);
  const roomCents = transactions.reduce((sum, row) => sum + Math.max(0, row.amountCents - row.refundedAmountCents - (byTransaction.get(row.id) ?? 0)), 0);
  const foldCents = Math.min(unshownCents, roomCents - handBackCents);
  if (foldCents <= 0) return;
  // The shared walk, asked for exactly these cents: what it is handed is a payment partly refunded by the rows and
  // the fold, so its own rule of which payments fold stays as the paid and group cancels rely on it.
  await writeMirrorRefundIntoLedger(
    tx,
    { id: paymentId, status: PaymentStatus.PARTIALLY_REFUNDED, refundedAmountCents: rowsRefundedCents + foldCents },
    byTransaction,
  );
}
