/**
 * An organisation's bank transfer that arrives when its booking cannot be kept
 * (#3369, ALP-1111, `INV-PAY-117`, `INV-PAY-126`). An organisation has no member
 * account to hold the money as credit, but the CASH IS REAL: the club holds
 * money it owes back. So a `ManualRefundTask` carries it - the durable record of
 * money the app cannot move itself - beside the journal's refund debt, and
 * closing that task is what raises the one Xero note for it.
 *
 * Two settles end here: cash for a booking ALREADY CANCELLED, and cash that
 * arrives once the lodge has NO BEDS LEFT, which cancels the booking itself.
 * Both call this one rule (`INV-SSOT`), so neither can owe the money back
 * differently, or say it does. Neither queues an account-credit note: that note
 * would mark the payment refunded, and nobody would be paid.
 *
 * WHAT THE TASK IS FOR. The cents that arrived, as the member arms credit them.
 * When Xero says a payment arrived but no amount can be read, the settle assumes
 * the whole receipt; an invoice correction is inside that figure and in Xero
 * already, so it is taken off, and closing the task cannot send it back twice.
 * The app may know of a correction from the invoice, which lists it, or from its
 * own stored total, which counts it once the note's sync has run. Those are
 * usually two readings of the same notes, so the larger is taken off, never
 * both. A refund only its Xero note records comes off as well (ALP-1245). The task then says nobody has read the figure and what to check first,
 * as it does when only part of the cash could be read.
 */
import { ManualRefundTaskKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { BookingCancelledRefundMethod } from "@/lib/booking-modified-email-copy";
import type { ClubFormat } from "@/lib/club-format";
import { hasInvoiceClearingNote, retirePendingClearingNote } from "@/lib/invoice-clearing-note-evidence";
import { ORGANISATION_LATE_CASH_MARK } from "@/lib/late-cash-task-marks";
import logger from "@/lib/logger";
import { type LateCashNoteRefundDoubt, noteRefundDoubtSentence } from "@/lib/late-cash-after-cancel-note";
import { HAND_BACK_DISMISS_REASON_COPY } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { postHandBackObligation, type resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import type { PartPaymentReviewRouting } from "@/lib/part-payment-review-cover";
import { formatCents } from "@/lib/utils";
import { foldCorrectionBesideHandBack, refundedCentsNoRowShows } from "@/lib/xero-inbound/organisation-hand-back-fold";
import { readNoteOnlyRefunds } from "@/lib/xero-inbound/note-only-refunds";
import type { AppliedCreditNote, InvoiceCash } from "@/lib/xero-inbound/settle-from-cash";

/** Which settle owes the money back: cash after the cancel, or cash that finds no beds left and cancels. */
export type OrganisationHandBackArm = "alreadyCancelled" | "noBedsLeft";

/** `read`: Xero's figure. `partlyRead`: part of it could not be read. `assumed`: none of it could. */
type FigureRead = "read" | "partlyRead" | "assumed";

export type OrganisationHandBack =
  /** Nothing is owed on this delivery: a replay, or old money. Silent. */
  | { outcome: "notOwed" }
  /** A part-payment review names the payment, so the treasurer decides the cash (#3643). */
  | { outcome: "review"; cents: number; reopened: boolean; noted: boolean }
  /**
   * `task`: this delivery raised a hand-back task for `cents`. `earlierTask`: the payment had one already, open or
   * closed, so no other is raised. `nothing`: no cents were left to hand back. The officers are told each.
   */
  | {
      outcome: "task" | "earlierTask" | "nothing";
      cents: number;
      noteRefund: LateCashDue["noteRefund"];
      doubt: LateCashDue["doubt"];
      figure: FigureRead;
      /** The delivery wrote more than one receipt, so the task names none and can't be closed as never arrived. */
      severalReceipts: boolean;
      aggregateCapped: boolean;
      clearingNoteAlreadyIssued: boolean;
    };

const { "never-arrived": NEVER_ARRIVED, "raised-in-error": RAISED_IN_ERROR, "not-now": NOT_NOW } = HAND_BACK_DISMISS_REASON_COPY;

const FIGURE_DOUBT: Readonly<Record<Exclude<FigureRead, "read">, string>> = {
  partlyRead: "Xero did not say in full how much arrived, so nobody has confirmed the amount.",
  assumed: "Xero did not say how much arrived: the amount is the payment's, less any corrections the app could match to this payment.",
};

/**
 * What an officer checks before trusting a figure Xero did not give in full: the task and the alert say it alike. Where
 * the delivery wrote several receipts the close as never arrived is refused, so that goes to the treasurer instead.
 */
function figureCaution(figure: FigureRead, severalReceipts: boolean): string {
  if (figure === "read") return "";
  const nothingArrived = severalReceipts
    ? `choose "${NOT_NOW.label}" and ask the treasurer`
    : `dismiss this as "${NEVER_ARRIVED.label}"`;
  return ` ${FIGURE_DOUBT[figure]} Check the bank statement first. If nothing arrived, ${nothingArrived}. If another amount did, dismiss it as "${RAISED_IN_ERROR.label}", return that and raise its Xero credit note by hand.`;
}

function taskReason(arm: OrganisationHandBackArm, bookingId: string, figure: FigureRead, severalReceipts: boolean): string {
  const what = arm === "alreadyCancelled" ? "was cancelled before its bank transfer arrived" : "was cancelled: its bank transfer arrived when the lodge had no beds left";
  return `Booking ${storedShortBookingId(bookingId)} ${what}. An organisation has no account to hold credit, so return the money ${ORGANISATION_LATE_CASH_MARK}.${figureCaution(figure, severalReceipts)}`.slice(
    0,
    MANUAL_REFUND_TASK_REASON_MAX,
  );
}

/**
 * The cents that arrived for a booking that cannot be kept: what a member is
 * credited and an organisation is owed. Xero's figure when it gave one. When no
 * amount could be read the mint assumes the whole receipt, so the invoice
 * corrections inside it are taken off: the larger of the two readings of them
 * (the invoice's own list, and what the stored total counts that no row shows),
 * never both. One rule for every arm (`INV-SSOT`, ALP-1117).
 *
 * Less, too, what was given back before the money came and only a Xero refund
 * note records (ALP-1245, `INV-PAY-191`), as far as it is proved. The stored
 * total usually counts that refund as well as the corrections, so where no amount
 * was read the larger comes off: that total, or the two added up.
 */
export async function lateCashCents(
  tx: Prisma.TransactionClient,
  paymentId: string,
  mint: { mintableCents: number; cashUnread: boolean },
  listed: readonly AppliedCreditNote[],
  invoiceCashCents: number,
): Promise<LateCashDue> {
  const { mintableCents, cashUnread } = mint;
  if (mintableCents === 0) return { cents: 0, noteRefund: null, doubt: null };
  const { cents: noteOnlyCents, doubt } = await readNoteOnlyRefunds(tx, paymentId);
  const offCents = cashUnread
    ? Math.max(await refundedCentsNoRowShows(tx, paymentId), noteOnlyCents + listed.reduce((sum, note) => sum + note.appliedCents, 0))
    : noteOnlyCents;
  const cash = cashUnread ? { cashCents: null, uncountedCents: 0 } : { cashCents: mintableCents, uncountedCents: Math.max(0, invoiceCashCents - mintableCents) };
  return { cents: Math.max(0, mintableCents - offCents), doubt, noteRefund: noteOnlyCents > 0 ? { ...cash, refundCents: noteOnlyCents } : null };
}

/** What is due of a late transfer, and the refund only a Xero note records that lowered it, where one did. */
export type LateCashDue = {
  cents: number;
  /**
   * `cashCents`: what this payment was counted for, or null when Xero gave no amount. `uncountedCents`: the invoice's cash
   * beyond it, above the payment's own amount or spoken for by other bookings.
   */
  noteRefund: { cashCents: number | null; uncountedCents: number; refundCents: number } | null;
  /** Why some such refund is not proved, so that nothing came off for it, or null. */
  doubt: LateCashNoteRefundDoubt | null;
};

/**
 * Whether an invoice-clearing note was issued too (#3535: either shape). The payment's refund-note field is one of the
 * two, but where a note there is proved to record a refund it cleared nothing, and officers must not be told to void it.
 */
export function clearingNoteBeside(tx: Prisma.TransactionClient, payment: { bookingId: string; xeroRefundCreditNoteId: string | null }, { noteRefund }: LateCashDue): Promise<boolean> {
  return hasInvoiceClearingNote(tx, { bookingId: payment.bookingId, xeroRefundCreditNoteId: noteRefund ? null : payment.xeroRefundCreditNoteId });
}

/**
 * The officers' alert says what a refund known only from its Xero note took off the money, so a small or missing figure
 * is explained, and which such refund is not proved, so nobody returns the money unaware.
 */
export function noteRefundSentence(due: LateCashDue, format: ClubFormat): string {
  return `${provedNoteRefundSentence(due, format)}${noteRefundDoubtSentence(due.doubt)}`;
}

function provedNoteRefundSentence({ cents, noteRefund }: LateCashDue, format: ClubFormat): string {
  if (!noteRefund) return "";
  const { cashCents, uncountedCents } = noteRefund;
  const refund = `${formatCents(noteRefund.refundCents, format)} already refunded on this payment, which the app knows only from its Xero credit notes`;
  const left = cents > 0 ? `${formatCents(cents, format)} is left to give back` : "nothing is left to give back";
  const received = uncountedCents > 0 && cashCents !== null
    ? `Xero shows ${formatCents(cashCents + uncountedCents, format)} received on this invoice, and ${formatCents(cashCents, format)} of it was counted for this payment.`
    : `Xero shows ${formatCents(cashCents ?? 0, format)} received.`;
  const sum = cashCents === null
    ? `Xero did not say how much arrived, so the payment's own amount was used, less any invoice corrections and the ${refund}: ${left}.`
    : `${received} Less the ${refund}, ${left}.${uncountedCents > 0 ? ` The other ${formatCents(uncountedCents, format)} is not in that sum: check what it is for.` : ""}`;
  return ` ${sum} Check that refund on the bank statement: if it was not sent, more is owed.`;
}

/**
 * Owe an organisation's late cash back. Runs in the settle's transaction, which
 * holds `lock(1)`, the lodge key and the Payment row, and has written the
 * receipt and the payment's columns; it takes no lock of its own.
 */
export async function handBackOrganisationLateCash(
  tx: Prisma.TransactionClient,
  input: {
    arm: OrganisationHandBackArm;
    payment: { id: string; bookingId: string; xeroRefundCreditNoteId: string | null; booking: { organisationId: string | null } };
    journal: Awaited<ReturnType<typeof resolveBookingMoneyPostingContext>> | null;
    /** The invoice Xero reported, its cash, and the receipts this delivery captured. */
    delivery: { invoiceId: string; cash: InvoiceCash; newReceiptIds: readonly string[] };
    /** This delivery brought the cash: a replay, or a payment settled before its cancel, owes nothing. */
    owed: boolean;
    /** What is due of what arrived, as `lateCashCents` decided it. */
    due: LateCashDue;
    mint: { cashUnverified: boolean; cashUnread: boolean; aggregateCapped: boolean };
    review: PartPaymentReviewRouting;
  },
): Promise<OrganisationHandBack> {
  const { arm, payment, delivery, owed, due, mint, review } = input;
  const { cents } = due;
  if (!owed) return { outcome: "notOwed" };
  const severalReceipts = delivery.newReceiptIds.length > 1;

  const figure: FigureRead = mint.cashUnread ? "assumed" : mint.cashUnverified ? "partlyRead" : "read";
  const owesTask = !review.routed && cents > 0;
  // Idempotent on the (booking, payment, kind) triple rather than on status, so a delivery after an officer has
  // CLOSED the task does not raise a second one: a webhook may be delivered any number of times, and this is money.
  const alreadyRaised = owesTask
    ? await tx.manualRefundTask.findFirst({
        where: { bookingId: payment.bookingId, paymentId: payment.id, ...CANCELLATION_HAND_BACK_WHERE },
        select: { id: true },
      })
    : null;
  if (owesTask) {
    // #3535: cash arrived, so the pending clearing note is retired - left to run, the worker would refuse it (the
    // invoice owes less than the note), and the alert would claim a note "was ALREADY issued" when none will be.
    await retirePendingClearingNote(tx, payment.bookingId);
  }
  if (owesTask && !alreadyRaised) {
    const task = await tx.manualRefundTask.create({
      data: {
        bookingId: payment.bookingId,
        paymentId: payment.id,
        amountCents: cents,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        // Fixed at creation, like every other hand-back: not amendable at completion.
        raisedAmountCents: cents,
        reason: taskReason(arm, payment.bookingId, figure, severalReceipts),
        // Only a full reading's list says which payments this task is for (`late-cash-closed-tasks.ts`).
        // Neither is kept when the delivery captured several receipts: no one of them is this money's, so closing the
        // task as never arrived is refused (`findNeverArrivedReceipt`) rather than leaving the others counted.
        lateCashXeroPaymentIds: delivery.cash.complete && !severalReceipts ? [...(delivery.cash.listedIds ?? [])] : [],
        lateCashReceiptId: severalReceipts ? null : (delivery.newReceiptIds[0] ?? null),
      },
      select: { id: true },
    });
    // #4516 (M4d): the organisation's late cash is a hand-back debt. This delivery holds lock(1) and, by now, the
    // Payment row, so the owner is read plainly (no Payment -> booking edge, INV-LOCK-002). A merge tries the owner's
    // credit key before it moves a booking. The settle either holds that key first, or waited for it and reads the
    // owner after the merge committed. An organisation's booking is never moved by a merge.
    if (input.journal) {
      await postHandBackObligation(tx, input.journal, { bookingId: payment.bookingId, taskId: task.id, amountCents: cents, origin: "XERO", debtorRead: "plain" });
    }
  }
  // Once per receipt (ALP-1068): the settle that cancels has no cancel of its own to fold the correction, whoever
  // decides the cash; after a cancel, a review or an earlier task leaves it as it stands.
  if (arm === "noBedsLeft" || (!review.routed && !alreadyRaised)) {
    await foldCorrectionBesideHandBack(tx, { paymentId: payment.id, handBackCents: cents });
  }
  logger.warn(
    {
      arm,
      invoiceId: delivery.invoiceId,
      paymentId: payment.id,
      bookingId: payment.bookingId,
      organisationId: payment.booking.organisationId,
      handBackCents: owesTask ? cents : 0,
      taskRaised: owesTask && !alreadyRaised,
      partPaymentReviewRouted: review.routed,
    },
    "Internet Banking payment on an organisation-owned booking that is cancelled: no member account to credit, so a manual hand-back task carries the money instead (#3369)."
  );
  if (review.routed) return { outcome: "review", cents, reopened: review.reopened, noted: review.noted };
  return {
    outcome: !owesTask ? "nothing" : alreadyRaised ? "earlierTask" : "task",
    cents,
    noteRefund: due.noteRefund,
    doubt: due.doubt,
    figure,
    severalReceipts,
    aggregateCapped: mint.aggregateCapped,
    clearingNoteAlreadyIssued: await clearingNoteBeside(tx, payment, due),
  };
}

/** The officers' alert when a part-payment review holds the cash, for a member's booking or an organisation's (#3643). */
export function partPaymentReviewAlertMessage(reopened: boolean): string {
  return `Xero reports the invoice of a cancelled booking as paid. When the booking was cancelled, a payment was already recorded against that invoice and a review was raised in the hand-back queue for the treasurer to settle it in Xero. While that review exists the app never credits or hands back cash for the invoice by itself, so nothing has been credited or handed back; the review now records that Xero reported the invoice paid, and with how much cash. ${reopened ? "The review had been closed, so it has been put back on the queue." : "The review is still open on the queue."} Check the invoice in Xero, settle any cash beyond what the review already covered, then close the review with a note saying what you did.`;
}

/** What the officers are told, and the figure beside it. `null`: this delivery has nothing to say. */
export function organisationHandBackAlert(
  arm: OrganisationHandBackArm,
  handBack: OrganisationHandBack,
  paymentCents: number,
  format: ClubFormat,
): { amountCents: number; errorMessage: string } | null {
  if (handBack.outcome === "notOwed") return null;
  const cancelledHere = arm === "noBedsLeft" ? "Internet Banking payment reconciled, but the lodge no longer had capacity, so the booking was cancelled. " : "";
  if (handBack.outcome === "review") {
    // After a cancel, only the delivery that wrote the review's note speaks; one that cancels a booking always does.
    return handBack.noted || arm === "noBedsLeft"
      ? { amountCents: paymentCents, errorMessage: `${cancelledHere}${partPaymentReviewAlertMessage(handBack.reopened)}` }
      : null;
  }
  // With nothing owed no waiting clearing note was retired, so it may not be in Xero yet.
  const clearingNote = !handBack.clearingNoteAlreadyIssued ? "" : handBack.outcome === "nothing"
    ? " An invoice-clearing credit note is also recorded for this invoice, sent or waiting to be sent, so look for it in Xero."
    : " An invoice-clearing credit note was ALREADY issued for this invoice, so also check Xero for duplicate settlement artifacts.";
  const refunded = noteRefundSentence(handBack, format);
  if (handBack.outcome === "nothing" && handBack.noteRefund) {
    return {
      amountCents: handBack.noteRefund.cashCents ?? paymentCents,
      errorMessage: `${cancelledHere}Xero reports the invoice of a cancelled booking that belongs to an ORGANISATION as paid. No refund task was raised.${refunded} Nothing is held as account credit.${clearingNote}`,
    };
  }
  if (handBack.outcome === "nothing") {
    const why = handBack.aggregateCapped
      ? "this invoice's cash is already credited or refunded for other booking(s) on the same invoice"
      : handBack.figure === "assumed"
        ? "Xero did not say how much arrived, and the corrections the app could match to this payment cover all of it"
        : "Xero's own figures for the invoice's cash come to zero";
    return {
      amountCents: paymentCents,
      errorMessage: `${cancelledHere}Xero reports the invoice of a cancelled booking that belongs to an ORGANISATION as paid. No refund task was raised, because ${why}. Nothing is held as account credit. Check the invoice in Xero and the bank statement, and refund the organisation directly if cash arrived for this booking.${refunded}${clearingNote}`,
    };
  }
  if (handBack.outcome === "earlierTask") {
    return {
      amountCents: paymentCents,
      errorMessage: `${cancelledHere}Internet Banking cash arrived for a cancelled booking that belongs to an ORGANISATION. A refund task had already been raised for this payment, so no other was, and nothing is held as account credit. That task may be closed: check it, the invoice in Xero and the bank statement, and refund the organisation directly if more is owed.${clearingNote}`,
    };
  }
  const amount = formatCents(handBack.cents, format);
  return {
    amountCents: handBack.cents,
    errorMessage: `${cancelledHere}${handBack.noteRefund ? `${amount} of Internet Banking cash is owed back` : `Internet Banking cash of ${amount} arrived`} for ${arm === "noBedsLeft" ? "this booking, which" : "an already-cancelled booking that"} belongs to an ORGANISATION. An organisation has no member account, so the money is NOT held as account credit — a manual refund task has been raised on the payments board for that amount and stays open until somebody returns the money and closes it. Verify the invoice in Xero, then refund the organisation directly.${handBack.aggregateCapped ? " Part of this invoice's cash is already credited or refunded for other booking(s) on the same invoice, so the task is for what was left." : ""}${refunded}${clearingNote}${figureCaution(handBack.figure, handBack.severalReceipts)}`,
  };
}

/**
 * The refund line of the organisation's cancellation email: never a credit, and
 * a figure only when a task was raised for cash Xero read in full. Otherwise it
 * names none: the club checks, and may owe nothing.
 */
export function organisationHandBackEmailRefund(
  handBack: OrganisationHandBack,
  expectedCents: number,
): { cents: number; method: Extract<BookingCancelledRefundMethod, "manual" | "club_to_check"> } {
  return handBack.outcome === "task" && handBack.figure === "read"
    ? { cents: handBack.cents, method: "manual" }
    : { cents: expectedCents, method: "club_to_check" };
}
