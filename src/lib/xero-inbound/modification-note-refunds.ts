/**
 * What the inbound credit-note sync counts as refunded for a modification
 * credit note, and the payment-side facts the refunded-total repair reads
 * (#3979, `INV-PAY-126`). Split out of `credit-note-repairs.ts` by size; that
 * module's `repairRefundedPaymentBusinessState` is the one consumer of the
 * payment-side helpers here, and `credit-note.ts` calls the note-side one.
 */
import { PaymentStatus, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { isCapturedTransactionStatus, latestTransactionOfKind } from "@/lib/payment-transaction-status";
import { type AccountCreditAllocationTarget } from "./types";
import { getNextRefundedPaymentStatus } from "./amounts";
import { invoiceCorrectionNoteIds, noCashModificationNoteIds } from "./account-credit-modification-notes";
import { paymentsCountingInvoiceCorrections } from "./invoice-correction-payments";
import { paymentsOfInvoices } from "./bank-transfer-payment-of-invoice";

/**
 * What a modification credit note being synced adds to each matched payment's
 * refunded total: its allocations, by the payment each allocated invoice names
 * (`paymentsOfInvoices`, decision invoice only, #5688), as the recount reads the
 * stored links. Nothing for a note that moved no cash
 * (`noCashModificationNoteIds`: #3809's give-back, #3954's billed offset, and
 * #3979's invoice correction, `INV-PAY-126`), except that an invoice correction
 * still counts against a payment whose bank receipt was recorded at the stored
 * figure (`paymentsCountingInvoiceCorrections`). The current note's half of what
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
  const paymentIdsByInvoiceId = await paymentsOfInvoices(
    input.allocationTargets.map((target) => target.invoiceId),
    prisma,
    { decisionInvoiceOnly: true },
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
