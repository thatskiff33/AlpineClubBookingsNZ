/**
 * A CREDIT NOTE THAT STOPPED COUNTING ON A BANK TRANSFER, AND WHAT IT LEAVES
 * RECORDED ABOVE THE BOOKING (#5561, `INV-PAY-179`).
 *
 * A kept settle counts an invoice correction as money refunded on the receipt
 * (`INV-PAY-126`). When the note is later voided in Xero, or taken off the
 * invoice, the refunded total falls and the money kept rises by the same cents.
 * What rises above the booking's own price is returned by nothing: a cancel
 * refunds no further than the price plus the change fee (#1031,
 * `cancelRefundableBaseCents`) and keeps the rest without an alert, and a
 * booking already cancelled has settled its refund. The app cannot tell whether
 * that money was ever paid (it kept the stored figure because it could not read
 * the cash), so it moves nothing and asks a person.
 *
 * Only a note the payment does not hold as its own. A void of its own refund
 * note is followed up by itself (`INV-ADDPAY-042`), so its writer never asks.
 *
 * The ask is the bank-transfer settlement alert's own durable marker (#3979,
 * `INV-PAY-125`), under a second registered reason: written in the transaction
 * that lowered the total, so it commits or rolls back with it, and sent by the
 * inbound cron's sweep (`retryCashSettlementAlerts`) - never from here. A
 * repeated decision lowers nothing, so it writes nothing.
 *
 * Reads and writes on the caller's client, under the Payment row lock the
 * caller holds; it takes no lock of its own (`INV-LOCK-001`).
 */
import { BookingEventType, BookingStatus, PaymentSource, type Prisma } from "@prisma/client";
import { isAdditionalAmountUncollected } from "@/lib/additional-payment-chase";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { openNonCancellationHandBackCents } from "@/lib/edit-refund-hand-back";
import {
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
  type IbSettlementFigureCheckEventSnapshot,
} from "@/lib/manual-settlement-reversal-event";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";
import type { XeroRefundedColumns } from "./xero-refunded-columns";

/** The payment as its writer read it, before the total it decided. */
export type UncountedNotePayment = {
  id: string;
  bookingId: string;
  source: PaymentSource;
  amountCents: number;
  refundedAmountCents: number;
  xeroInvoiceId: string | null;
  booking: { organiserSettled: boolean };
};

/** Whether a decision lowers a bank transfer's refunded total: the only one that can uncover an excess. */
export function lowersBankTransferRefundedTotal(
  payment: Pick<UncountedNotePayment, "source" | "refundedAmountCents">,
  decided: Pick<XeroRefundedColumns, "refundedAmountCents">,
): boolean {
  return payment.source === PaymentSource.INTERNET_BANKING && decided.refundedAmountCents < payment.refundedAmountCents;
}

/**
 * In the transaction that wrote `decided`, after its claim was won: the marker
 * for what the lowered total leaves above the booking, if anything.
 *
 * Nothing is recorded for a total with no proof of capture (#3911: the recount
 * decides it and alerts for itself), a group joiner the organiser paid for, or
 * a payment no row of which was captured: no money was recorded on it.
 */
export async function recordUncountedNoteExcess(
  tx: Prisma.TransactionClient,
  input: {
    payment: UncountedNotePayment;
    decided: Pick<XeroRefundedColumns, "refundedAmountCents" | "unprovenUnrefund">;
    creditNoteId: string | null;
  },
): Promise<void> {
  const { payment, decided } = input;
  if (!lowersBankTransferRefundedTotal(payment, decided)) return;
  if (decided.unprovenUnrefund || payment.booking.organiserSettled) return;
  const facts = await tx.payment.findUniqueOrThrow({
    where: { id: payment.id },
    select: {
      changeFeeCents: true,
      additionalAmountCents: true,
      additionalPaymentStatus: true,
      xeroInvoiceNumber: true,
      booking: { select: { status: true, finalPriceCents: true } },
      transactions: { select: { status: true } },
    },
  });
  // A payment from before the payment ledger has no rows and was recorded paid.
  if (facts.transactions.length > 0 && !facts.transactions.some((row) => isCapturedTransactionStatus(row.status))) return;

  // Never more than this note uncovered: what stood above the booking before it
  // (money a policy kept on an earlier edit) is not this note's to explain.
  const uncoveredCents = payment.refundedAmountCents - decided.refundedAmountCents;
  let owedCents = 0;
  let excessCents = uncoveredCents;
  if (facts.booking.status !== BookingStatus.CANCELLED) {
    owedCents = (
      await readBookingAmountOwed(
        { id: payment.bookingId, finalPriceCents: facts.booking.finalPriceCents, payment: { changeFeeCents: facts.changeFeeCents } },
        tx,
      )
    ).dueCents;
    // An additional payment still being asked for is not on this receipt, so what it asks for explains none of it.
    const askedCents = isAdditionalAmountUncollected(facts) ? facts.additionalAmountCents : 0;
    // Cash an open hand-back already promises is on its way to the member (`INV-PAY-117`).
    const keptCents = payment.amountCents - decided.refundedAmountCents - (await openNonCancellationHandBackCents(tx, payment.id));
    excessCents = Math.min(uncoveredCents, keptCents - Math.max(0, owedCents - askedCents));
  }
  if (excessCents <= 0) return;

  const snapshot: IbSettlementFigureCheckEventSnapshot = {
    kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
    invoiceId: (await decisionInvoiceIdsOf([payment], tx)).get(payment.id) ?? null,
    invoiceNumber: facts.xeroInvoiceNumber,
    refusal: null,
    recordedCents: payment.amountCents,
    cashCents: null,
    cashComplete: false,
    owedCents,
    hasSupplementaryInvoice: false,
    uncountedNote: { creditNoteId: input.creditNoteId, excessCents },
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: excessCents,
      reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
}
