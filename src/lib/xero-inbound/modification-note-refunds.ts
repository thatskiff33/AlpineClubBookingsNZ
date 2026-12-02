/**
 * What the inbound credit-note sync counts as refunded for a modification
 * credit note, and the payment-side facts the refunded-total repair reads
 * (#3979, `INV-PAY-126`). Split out of `credit-note-repairs.ts` by size; that
 * module's `repairRefundedPaymentBusinessState` is the one consumer of the
 * payment-side helpers here, and `credit-note.ts` calls the note-side one.
 */
import { PaymentSource, PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { isCapturedTransactionStatus, latestTransactionOfKind } from "@/lib/payment-transaction-status";
import { type AccountCreditAllocationTarget } from "./types";
import { getNextRefundedPaymentStatus } from "./amounts";
import { invoiceCorrectionNoteIds, noCashModificationNoteIds } from "./account-credit-modification-notes";
import { paymentsCountingInvoiceCorrections } from "./invoice-correction-payments";
import { NOT_CARD_REFUND_REVERSAL_INVOICE_LINK } from "@/lib/xero-card-refund-reversal-outbox";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";

async function resolvePaymentIdsByInvoiceTargets(
  creditNoteId: string,
  allocationTargets: AccountCreditAllocationTarget[]
) {
  const uniqueInvoiceIds = Array.from(
    new Set(
      allocationTargets
        .map((target) => target.invoiceId)
        .filter((invoiceId): invoiceId is string => Boolean(invoiceId))
    )
  );
  if (uniqueInvoiceIds.length === 0) {
    return new Map<string, string>();
  }

  const paymentIdsByInvoiceId = new Map<string, Set<string>>();
  const directMatches = await prisma.payment.findMany({
    where: {
      xeroInvoiceId: {
        in: uniqueInvoiceIds,
      },
    },
    select: {
      id: true,
      xeroInvoiceId: true,
    },
  });

  for (const payment of directMatches) {
    if (!payment.xeroInvoiceId) {
      continue;
    }

    const ids = paymentIdsByInvoiceId.get(payment.xeroInvoiceId) ?? new Set<string>();
    ids.add(payment.id);
    paymentIdsByInvoiceId.set(payment.xeroInvoiceId, ids);
  }

  const unresolvedInvoiceIds = uniqueInvoiceIds.filter(
    (invoiceId) => (paymentIdsByInvoiceId.get(invoiceId)?.size ?? 0) !== 1
  );
  if (unresolvedInvoiceIds.length > 0) {
    const linkedMatches = await prisma.xeroObjectLink.findMany({
      where: {
        localModel: "Payment",
        xeroObjectType: "INVOICE",
        xeroObjectId: {
          in: unresolvedInvoiceIds,
        },
        active: true,
        ...NOT_CARD_REFUND_REVERSAL_INVOICE_LINK,
      },
      select: {
        localId: true,
        xeroObjectId: true,
      },
    });

    // #5289 C: a bank-transfer payment found by its link counts the note only on its one invoice
    // (`decisionInvoiceIdsOf`), as `decideLinkedRefundedTotalCents` counts its earlier notes, never
    // on an older invoice it is still linked to, and nowhere while it has no one invoice (two primary
    // invoice links, say), since the decision would count nothing for it. One found by its own invoice
    // id already is. A card payment found only by its link keeps the earlier rule: any linked invoice.
    const linkedPayments = linkedMatches.length === 0 ? [] : await prisma.payment.findMany({
      where: { id: { in: [...new Set(linkedMatches.map((link) => link.localId))] } },
      select: { id: true, source: true, xeroInvoiceId: true },
    });
    const decisionInvoiceIds = await decisionInvoiceIdsOf(linkedPayments);
    const linkOnlyNonBankPayments = new Set(linkedPayments
      .filter((payment) => payment.source !== PaymentSource.INTERNET_BANKING && !payment.xeroInvoiceId)
      .map((payment) => payment.id));
    for (const link of linkedMatches) {
      if (decisionInvoiceIds.get(link.localId) !== link.xeroObjectId && !linkOnlyNonBankPayments.has(link.localId)) continue;
      const ids = paymentIdsByInvoiceId.get(link.xeroObjectId) ?? new Set<string>();
      ids.add(link.localId);
      paymentIdsByInvoiceId.set(link.xeroObjectId, ids);
    }
  }

  const resolvedPaymentIds = new Map<string, string>();
  for (const invoiceId of uniqueInvoiceIds) {
    const paymentIds = paymentIdsByInvoiceId.get(invoiceId);
    // "Exactly one payment" said as a first with no rest, so the id the
    // resolution stores is a value this branch already holds (#2800).
    const [onlyPaymentId, ...extraPaymentIds] = paymentIds ?? [];
    if (onlyPaymentId !== undefined && extraPaymentIds.length === 0) {
      resolvedPaymentIds.set(invoiceId, onlyPaymentId);
      continue;
    }

    if ((paymentIds?.size ?? 0) > 1) {
      logger.warn(
        {
          creditNoteId,
          invoiceId,
          matchedPayments: paymentIds?.size ?? 0,
        },
        "Skipping refunded-payment repair because the allocated invoice resolved to multiple local payments"
      );
    }
  }

  return resolvedPaymentIds;
}

/**
 * What a modification credit note being synced adds to each matched payment's
 * refunded total: its allocations, by the payment each allocated invoice
 * resolves to. Nothing for a note that moved no cash (`noCashModificationNoteIds`:
 * #3809's give-back, #3954's billed offset, and #3979's invoice correction,
 * `INV-PAY-126`), except that an invoice correction still counts against a
 * payment whose bank receipt was recorded at the stored figure
 * (`paymentsCountingInvoiceCorrections`). The current note's half of what
 * `repairRefundedPaymentBusinessState` counts; the notes already on the payment
 * are filtered by the same rule there.
 */
export async function resolveModificationRefundAmountsByPaymentId(input: {
  creditNoteId: string;
  isModificationNote: boolean;
  allocationTargets: AccountCreditAllocationTarget[];
}): Promise<Map<string, number>> {
  const amounts = new Map<string, number>();
  if (!input.isModificationNote) return amounts;
  const [noCash, corrections] = await Promise.all([
    noCashModificationNoteIds([input.creditNoteId]),
    invoiceCorrectionNoteIds([input.creditNoteId]),
  ]);
  const isCorrection = corrections.has(input.creditNoteId);
  const excludesCash = noCash.has(input.creditNoteId) && !isCorrection;
  const paymentIdsByInvoiceId = await resolvePaymentIdsByInvoiceTargets(
    input.creditNoteId,
    input.allocationTargets
  );
  const counting = isCorrection
    ? await paymentsCountingInvoiceCorrections([...paymentIdsByInvoiceId.values()])
    : null;
  for (const target of input.allocationTargets) {
    const paymentId = paymentIdsByInvoiceId.get(target.invoiceId);
    if (!paymentId || (counting && !counting.has(paymentId))) continue;
    // #4315: retain the affected payment even when this note contributes zero.
    // A resync must remove an early refund counted before this fix; an empty
    // map skips that payment's repair entirely. The shared classifier owns
    // which notes moved no cash (including OPEN and DISMISSED edit hand-backs).
    amounts.set(paymentId, (amounts.get(paymentId) ?? 0) + (excludesCash ? 0 : target.amountCents));
  }
  return amounts;
}

/**
 * A payment's latest PRIMARY row status when it has PRIMARY rows and none of
 * its rows was ever captured; null otherwise - when something was captured, or
 * when there are no rows at all (a legacy payment, or an organiser-settled
 * child, whose mirror keeps today's answer).
 */
async function uncapturedPrimaryStatus(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<PaymentStatus | null> {
  const rows = await db.paymentTransaction.findMany({
    where: { paymentId },
    select: { kind: true, status: true, createdAt: true, insertionSeq: true },
  });
  if (rows.some((row) => isCapturedTransactionStatus(row.status))) return null;
  return latestTransactionOfKind(rows, PaymentTransactionKind.PRIMARY)?.status ?? null;
}

/**
 * #3979 (`INV-PAY-126`): the status a payment's new refunded total gives it
 * (`getNextRefundedPaymentStatus`), except that a total falling to nothing on
 * a payment nothing was ever captured on undoes an older fold (an invoice
 * correction counted as a refund), never a refund given back: the payment
 * returns to its uncaptured state, never to SUCCEEDED. An organiser-settled
 * child is the #3653 mirror's, and a payment with no rows keeps today's
 * answer. The refunded-total recount and (#4449) the allocation write both
 * decide by it.
 */
export async function refundedTotalStatus(
  payment: { id: string; status: PaymentStatus; amountCents: number; booking: { organiserSettled: boolean } },
  refundedAmountCents: number,
  db: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<PaymentStatus | null> {
  const next = getNextRefundedPaymentStatus(payment.status, payment.amountCents, refundedAmountCents);
  const unrefunds =
    next === PaymentStatus.SUCCEEDED &&
    (payment.status === PaymentStatus.REFUNDED || payment.status === PaymentStatus.PARTIALLY_REFUNDED);
  if (!unrefunds || payment.booking.organiserSettled) return next;
  return (await uncapturedPrimaryStatus(payment.id, db)) ?? next;
}
