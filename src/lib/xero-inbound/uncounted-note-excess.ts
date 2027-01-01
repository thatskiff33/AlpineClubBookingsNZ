/**
 * A CREDIT NOTE THAT STOPPED COUNTING ON A BANK TRANSFER, AND WHAT IT LEAVES
 * RECORDED ABOVE THE BOOKING (#5561, `INV-PAY-180`).
 *
 * A kept settle counts an invoice correction as money refunded on the receipt
 * (`INV-PAY-126`). When the note is later voided in Xero, taken off the invoice,
 * or has its amount on the invoice cut, the refunded total falls and the money
 * kept rises by the same cents. The app cannot tell whether what then stands
 * above the booking was ever paid (it kept the stored figure because it could
 * not read the cash), or has gone back since, so it moves nothing and asks a
 * person.
 *
 * NOBODY ELSE ASKS, AND A CANCEL MAY RETURN PART OF IT. A cancel refunds no
 * further than the price plus the change fee (#1031, `cancelRefundableBaseCents`)
 * and says nothing about the rest. That cap takes nothing off for an extra
 * payment still asked for, a supplementary invoice or applied credit, none of
 * which is on this receipt, so where the booking has one a later cancel can
 * give back some or all of the money asked about here. An officer who has
 * already given it back must therefore record that on the payment first; the
 * alert says so.
 *
 * NEVER THE PAYMENT'S OWN NOTE. A note the payment counts directly, by its
 * refund-note or account-credit row, can record money an officer really sent, so
 * asking whether to refund it invites paying it twice; its void is followed up
 * by itself (`INV-ADDPAY-042`). `recordUncountedNoteExcess` decides that, for
 * every writer.
 *
 * The ask is the bank-transfer settlement alert's own durable marker (#3979,
 * `INV-PAY-125`), under a second registered reason: written in the transaction
 * that lowered the total, so it commits or rolls back with it, and sent by the
 * inbound cron's sweep (`retryCashSettlementAlerts`) - never from here. A
 * repeated decision lowers nothing, so it writes nothing. The sweep rechecks the
 * figure at the send (`recheckUncountedNoteExcess`), so an ask the books have
 * answered since is closed, not sent. A cancel records what no void reported
 * (`uncounted-note-cancel.ts`).
 *
 * `recordUncountedNoteExcess` reads and writes on the caller's client, under the
 * Payment row lock the caller holds; `recheckUncountedNoteExcess` takes that row
 * lock itself, first and alone (`INV-LOCK-001`).
 */
import { BookingEventType, BookingStatus, PaymentSource, PaymentTransactionKind, type Prisma } from "@prisma/client";
import { isAdditionalAmountUncollected } from "@/lib/additional-payment-chase";
import { readBookingAmountOwed } from "@/lib/booking-amount-owed";
import { openNonCancellationHandBackCents } from "@/lib/open-non-cancellation-hand-backs";
import {
  IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
  IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON,
  IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
  type IbUncountedNoteSnapshot,
} from "@/lib/manual-settlement-reversal-event";
import { isCapturedTransactionStatus } from "@/lib/payment-transaction-status";
import { lockPaymentForRefundedTotal, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { readCountedNoteRows } from "@/lib/xero-account-credit-note-reading";
import { decisionInvoiceIdsOf } from "./bank-transfer-payment-of-invoice";
import { readStoppedNoteCapCents } from "./stopped-note-cents";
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

/** The payment's own figures, as they stand on the caller's client. */
async function readPaymentFacts(tx: Prisma.TransactionClient, paymentId: string) {
  return tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: {
      id: true,
      bookingId: true,
      source: true,
      amountCents: true,
      refundedAmountCents: true,
      changeFeeCents: true,
      additionalAmountCents: true,
      additionalPaymentStatus: true,
      xeroInvoiceId: true,
      xeroInvoiceNumber: true,
      booking: { select: { status: true, finalPriceCents: true } },
      transactions: { select: { kind: true, status: true, bookingModificationId: true } },
    },
  });
}
type PaymentFacts = Awaited<ReturnType<typeof readPaymentFacts>>;

/**
 * What the payment holds above its booking now, before any cap at what one note
 * uncovered. A cancelled booking owes nothing more, so all of it stands above.
 */
async function readAboveBooking(tx: Prisma.TransactionClient, facts: PaymentFacts) {
  // Cash an open hand-back already promises is on its way to the member (`INV-PAY-117`).
  const keptCents = facts.amountCents - facts.refundedAmountCents - (await openNonCancellationHandBackCents(tx, facts.id));
  if (facts.booking.status === BookingStatus.CANCELLED) return { aboveCents: keptCents, owedCents: 0, hasSupplementaryInvoice: false };
  const { dueCents: owedCents } = await readBookingAmountOwed(
    { id: facts.bookingId, finalPriceCents: facts.booking.finalPriceCents, payment: { changeFeeCents: facts.changeFeeCents } },
    tx,
  );
  // Neither an additional payment still being asked for nor what a supplementary invoice bills, paid or not, is on this
  // receipt (`INV-PAY-125`), so neither explains any of it. An edit with an additional payment of its own is counted by
  // that payment alone: still asked for just below, or collected and so in the recorded amount.
  const askedCents = isAdditionalAmountUncollected(facts) ? facts.additionalAmountCents : 0;
  const supplementaryCents = await supplementaryBilledCents(tx, facts.bookingId, {
    exceptModificationIds: facts.transactions.flatMap((row) =>
      row.kind === PaymentTransactionKind.ADDITIONAL && row.bookingModificationId ? [row.bookingModificationId] : [],
    ),
    notYetLinked: true,
  });
  return {
    aboveCents: keptCents - Math.max(0, owedCents - askedCents - supplementaryCents),
    owedCents,
    hasSupplementaryInvoice: supplementaryCents > 0,
  };
}

/**
 * In the transaction that wrote `decided`, after its claim was won: the marker
 * for what the lowered total leaves above the booking, if anything.
 *
 * Nothing is recorded for a total with no proof of capture (#3911: the recount
 * decides it and alerts for itself), a group joiner the organiser paid for, the
 * payment's own note, or a payment no row of which was captured: no money was
 * recorded on it.
 */
export async function recordUncountedNoteExcess(
  tx: Prisma.TransactionClient,
  input: {
    payment: UncountedNotePayment;
    decided: Pick<XeroRefundedColumns, "refundedAmountCents" | "unprovenUnrefund">;
    creditNoteId: string | null;
  },
): Promise<void> {
  const { payment, decided, creditNoteId } = input;
  if (!lowersBankTransferRefundedTotal(payment, decided)) return;
  if (decided.unprovenUnrefund || payment.booking.organiserSettled) return;
  if (creditNoteId !== null && (await readCountedNoteRows(creditNoteId, [payment.id], tx)).has(payment.id)) return;
  const facts = await readPaymentFacts(tx, payment.id);
  // A payment from before the payment ledger has no rows and was recorded paid.
  if (facts.transactions.length > 0 && !facts.transactions.some((row) => isCapturedTransactionStatus(row.status))) return;

  const above = await readAboveBooking(tx, facts);
  // Never more than this note uncovered: what stood above the booking before it
  // (money a policy kept on an earlier edit) is not this note's to explain.
  const stoppedCents = payment.refundedAmountCents - decided.refundedAmountCents;
  const excessCents = Math.min(stoppedCents, above.aboveCents);
  if (excessCents <= 0) return;
  await writeUncountedNoteMarker(tx, {
    payment,
    xeroInvoiceNumber: facts.xeroInvoiceNumber,
    owedCents: above.owedCents,
    hasSupplementaryInvoice: above.hasSupplementaryInvoice,
    uncountedNote: { creditNoteId, stoppedCents, excessCents, withEarlierAlertsCents: null },
  });
}

/** The marker both writers leave: the void's, above, and the cancel's (`uncounted-note-cancel.ts`). */
export async function writeUncountedNoteMarker(
  tx: Prisma.TransactionClient,
  input: {
    payment: Pick<UncountedNotePayment, "id" | "bookingId" | "source" | "amountCents" | "xeroInvoiceId">;
    xeroInvoiceNumber: string | null;
    owedCents: number;
    hasSupplementaryInvoice: boolean;
    uncountedNote: IbUncountedNoteSnapshot["uncountedNote"];
  },
): Promise<void> {
  const { payment, uncountedNote } = input;
  const snapshot: IbUncountedNoteSnapshot = {
    kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND,
    invoiceId: (await decisionInvoiceIdsOf([payment], tx)).get(payment.id) ?? null,
    invoiceNumber: input.xeroInvoiceNumber,
    refusal: null,
    recordedCents: payment.amountCents,
    cashCents: null,
    cashComplete: false,
    owedCents: input.owedCents,
    hasSupplementaryInvoice: input.hasSupplementaryInvoice,
    uncountedNote,
    alertSentAt: null,
  };
  await tx.bookingEvent.create({
    data: {
      bookingId: payment.bookingId,
      type: BookingEventType.CANCELLED,
      actorMemberId: null,
      amountCents: uncountedNote.excessCents,
      reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON,
      snapshot: snapshot as unknown as Prisma.InputJsonValue,
    },
  });
}

/**
 * At the send, under the Payment row lock: the marker's figures as they stand
 * now, or null when nothing it asked about is left above the booking and the
 * marker has been closed. Its excess can only shrink: money another change left
 * above the booking is that change's to report. So an ask that names its note is
 * capped at what that note still leaves (`readStoppedNoteCapCents`): with the
 * note back on the invoice, money a policy kept is not asked about in its place.
 * A note it can read nothing about caps nothing, nor does one split over another
 * invoice: the ask then stands at its own excess and what is above the booking.
 *
 * On a cancelled booking the price says nothing, so all that is still kept
 * stands above it. The cancel itself cut the ask to what it kept above the price
 * (`uncounted-note-cancel.ts`), so money its policy kept is not asked about.
 *
 * Its transaction holds the Payment row alone, reads, and writes only the
 * marker, so it composes with no other tier. A note voided again after a close
 * lowers the total again and records a marker of its own.
 */
export async function recheckUncountedNoteExcess(marker: {
  id: string;
  bookingId: string;
  snapshot: IbUncountedNoteSnapshot;
}): Promise<IbUncountedNoteSnapshot | null> {
  const { snapshot } = marker;
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { bookingId: marker.bookingId }, select: { id: true } });
    if (!payment) return snapshot;
    await lockPaymentForRefundedTotal(tx, payment.id);
    const facts = await readPaymentFacts(tx, payment.id);
    const above = await readAboveBooking(tx, facts);
    const { creditNoteId, excessCents, keptAboveCents } = snapshot.uncountedNote;
    const noteCents = (creditNoteId === null ? null : await readStoppedNoteCapCents(tx, facts, creditNoteId)) ?? excessCents;
    const leftCents = Math.min(excessCents, noteCents, above.aboveCents);
    if (leftCents <= 0) {
      await tx.bookingEvent.updateMany({
        where: { id: marker.id, reason: IB_UNCOUNTED_NOTE_EXCESS_EVENT_REASON, snapshot: { equals: snapshot as unknown as Prisma.InputJsonValue } },
        data: { reason: IB_UNCOUNTED_NOTE_EXCESS_CLOSED_EVENT_REASON, amountCents: null },
      });
      return null;
    }
    return {
      ...snapshot,
      recordedCents: facts.amountCents,
      owedCents: above.owedCents,
      hasSupplementaryInvoice: above.hasSupplementaryInvoice,
      uncountedNote: {
        ...snapshot.uncountedNote,
        excessCents: leftCents,
        // Money given back since the cancel is off its total too.
        ...(keptAboveCents === undefined ? {} : { keptAboveCents: Math.min(keptAboveCents, above.aboveCents) }),
      },
    };
  }, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS);
}
