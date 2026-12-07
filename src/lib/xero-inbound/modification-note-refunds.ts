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

/** #3911: why a refunded total falling to nothing proves no capture, so no status can be named for the payment from its own records. */
export type UnprovenUnrefund = "organiser-settled-child" | "no-payment-records";

/** The status a refunded total gives a payment, or the reason none can be named (`refundedTotalStatus`). */
export type RefundedTotalStatus = { status: PaymentStatus | null; unprovenUnrefund: UnprovenUnrefund | null };

/**
 * #3979, #3911 (`INV-PAY-126`): THE ONE CAPTURE RULE for a refunded payment
 * whose refunded total falls to nothing. Its own rows decide it: a captured
 * row, SUCCEEDED (a refund given back); none captured and a PRIMARY row, that
 * row's latest status (an older fold of an invoice correction undone, never a
 * refund given back). Two payments carry no such proof: a group joiner the
 * organiser paid for, whose own payment was written SUCCEEDED with no receipt
 * of its own (its rows are not read), and a payment with no captured row and
 * no PRIMARY row. Neither is marked paid by guess (the outcome is the owner's
 * decision of 11 Nov 2026); returning the reason with no status, for the
 * recount to decide under lock(1) (`unproven-unrefund.ts`, re-asking this rule
 * there), is this build's design.
 */
export async function unrefundedStatus(
  payment: { id: string; booking: { organiserSettled: boolean } },
  db: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<RefundedTotalStatus> {
  if (payment.booking.organiserSettled) return { status: null, unprovenUnrefund: "organiser-settled-child" };
  const rows = await db.paymentTransaction.findMany({
    where: { paymentId: payment.id },
    select: { kind: true, status: true, createdAt: true, insertionSeq: true },
  });
  if (rows.some((row) => isCapturedTransactionStatus(row.status))) return { status: PaymentStatus.SUCCEEDED, unprovenUnrefund: null };
  const uncaptured = latestTransactionOfKind(rows, PaymentTransactionKind.PRIMARY)?.status;
  return uncaptured ? { status: uncaptured, unprovenUnrefund: null } : { status: null, unprovenUnrefund: "no-payment-records" };
}

/**
 * #3979 (`INV-PAY-126`): the status a payment's new refunded total gives it
 * (`getNextRefundedPaymentStatus`), except that a total falling to nothing on
 * a refunded payment is decided by what was captured on it
 * (`unrefundedStatus`): never SUCCEEDED without proof of capture. The
 * refunded-total recount and (#4449) the allocation write both decide by it.
 */
export async function refundedTotalStatus(
  payment: { id: string; status: PaymentStatus; amountCents: number; booking: { organiserSettled: boolean } },
  refundedAmountCents: number,
  db: Pick<Prisma.TransactionClient, "paymentTransaction"> = prisma,
): Promise<RefundedTotalStatus> {
  const next = getNextRefundedPaymentStatus(payment.status, payment.amountCents, refundedAmountCents);
  const unrefunds =
    next === PaymentStatus.SUCCEEDED &&
    (payment.status === PaymentStatus.REFUNDED || payment.status === PaymentStatus.PARTIALLY_REFUNDED);
  return unrefunds ? unrefundedStatus(payment, db) : { status: next, unprovenUnrefund: null };
}
