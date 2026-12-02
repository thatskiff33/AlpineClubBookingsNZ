/**
 * #3979 (`INV-PAY-126`): WHICH PAYMENTS AN INVOICE CORRECTION STILL COUNTS
 * AGAINST - those whose bank receipt was recorded at the stored figure
 * (`receiptCountsInvoiceCorrections`). A leaf of its own, read by the
 * refunded-total decision (`linked-refunded-total.ts`) and the note sync's
 * modification refunds (`modification-note-refunds.ts`), so neither imports
 * the other for it (#5466: the decision now reaches `modification-note-refunds`
 * through `decideXeroRefundedColumns`, which would otherwise close a cycle).
 */
import { PaymentTransactionKind, type PaymentSource, type PaymentStatus, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { receiptCountsInvoiceCorrections } from "./ib-receipt-reasons";

type Store = Prisma.TransactionClient;

/** A payment's rows as `receiptCountsInvoiceCorrections` reads them. */
export type ReceiptRow = { kind: PaymentTransactionKind; source: PaymentSource; status: PaymentStatus; reason: string | null };

/**
 * #3979 (`INV-PAY-126`): of these payments, those an invoice correction still
 * counts against (`receiptCountsInvoiceCorrections`). `rowsOverride` stands in
 * for a payment's rows as a writer is about to leave them (the kept settle's
 * receipt, captured later in its transaction).
 */
export async function paymentsCountingInvoiceCorrections(
  paymentIds: string[],
  store: Store = prisma,
  rowsOverride?: ReadonlyMap<string, readonly ReceiptRow[]>,
): Promise<Set<string>> {
  const readIds = paymentIds.filter((paymentId) => !rowsOverride?.has(paymentId));
  const rows =
    readIds.length === 0
      ? []
      : await store.paymentTransaction.findMany({
          where: { paymentId: { in: readIds }, kind: PaymentTransactionKind.PRIMARY },
          select: { paymentId: true, kind: true, source: true, status: true, reason: true },
        });
  return new Set(
    paymentIds.filter((paymentId) =>
      receiptCountsInvoiceCorrections(rowsOverride?.get(paymentId) ?? rows.filter((row) => row.paymentId === paymentId)),
    ),
  );
}
