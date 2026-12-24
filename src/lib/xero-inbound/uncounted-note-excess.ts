/**
 * A CREDIT NOTE THAT STOPPED COUNTING ON A BANK TRANSFER, AND WHAT IT LEAVES
 * RECORDED ABOVE THE BOOKING (#5561, `INV-PAY-180`).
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
 * A sync of the payment's own refund or account-credit note never asks: a void
 * of that one is followed up by itself (`INV-ADDPAY-042`).
 *
 * The ask is the bank-transfer settlement alert's own durable marker (#3979,
 * `INV-PAY-125`), under a second registered reason: written in the transaction
 * that lowered the total, so it commits or rolls back with it, and sent by the
 * inbound cron's sweep (`retryCashSettlementAlerts`) - never from here. A
 * repeated decision lowers nothing, so it writes nothing.
 * A note counted again before that sweep is still asked about: a total that
 * rose back may be a refund on a price since lowered, not the note, and an
 * unneeded email costs less than money kept in silence.
 *
 * Reads and writes on the caller's client, under the Payment row lock the
 * caller holds; it takes no lock of its own (`INV-LOCK-001`).
 */
import { BookingEventType, BookingStatus, PaymentSource, PaymentTransactionKind, type Prisma } from "@prisma/client";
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
import { supplementaryBilledCents } from "./supplementary-billed";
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
      transactions: { select: { kind: true, status: true, bookingModificationId: true } },
    },
  });
  // A payment from before the payment ledger has no rows and was recorded paid.
  if (facts.transactions.length > 0 && !facts.transactions.some((row) => isCapturedTransactionStatus(row.status))) return;

  // Never more than this note uncovered: what stood above the booking before it
  // (money a policy kept on an earlier edit) is not this note's to explain.
  const uncoveredCents = payment.refundedAmountCents - decided.refundedAmountCents;
  let owedCents = 0;
  let supplementaryCents = 0;
  let excessCents = uncoveredCents;
  if (facts.booking.status !== BookingStatus.CANCELLED) {
    owedCents = (
      await readBookingAmountOwed(
        { id: payment.bookingId, finalPriceCents: facts.booking.finalPriceCents, payment: { changeFeeCents: facts.changeFeeCents } },
        tx,
      )
    ).dueCents;
    // Neither an additional payment still being asked for nor what a supplementary invoice bills, paid or not, is on this
    // receipt (`INV-PAY-125`), so neither explains any of it. An edit with an additional payment of its own is counted by
    // that payment alone: still asked for just below, or collected and so in the recorded amount.
    const askedCents = isAdditionalAmountUncollected(facts) ? facts.additionalAmountCents : 0;
    supplementaryCents = await supplementaryBilledCents(tx, payment.bookingId, {
      exceptModificationIds: facts.transactions.flatMap((row) =>
        row.kind === PaymentTransactionKind.ADDITIONAL && row.bookingModificationId ? [row.bookingModificationId] : [],
      ),
      notYetLinked: true,
    });
    // Cash an open hand-back already promises is on its way to the member (`INV-PAY-117`).
    const keptCents = payment.amountCents - decided.refundedAmountCents - (await openNonCancellationHandBackCents(tx, payment.id));
    excessCents = Math.min(uncoveredCents, keptCents - Math.max(0, owedCents - askedCents - supplementaryCents));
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
    hasSupplementaryInvoice: supplementaryCents > 0,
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
