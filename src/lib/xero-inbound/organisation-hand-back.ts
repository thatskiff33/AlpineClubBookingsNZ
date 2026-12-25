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
 * the whole receipt; a counted invoice correction is inside that figure and in
 * Xero already, so it is taken off, and closing the task cannot send it back
 * twice. The task then says nobody has read the figure and what to check first.
 */
import { ManualRefundTaskKind, type Prisma } from "@prisma/client";
import { storedShortBookingId } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { hasInvoiceClearingNote, retirePendingClearingNote } from "@/lib/invoice-clearing-note-evidence";
import logger from "@/lib/logger";
import { NOT_NON_CANCELLATION_HAND_BACK_WHERE } from "@/lib/manual-refund-task-settlement-rules";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { postHandBackObligation, type resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import type { PartPaymentReviewRouting } from "@/lib/part-payment-review-cover";
import { formatCents } from "@/lib/utils";
import { foldCorrectionBesideHandBack, refundedCentsNoRowShows } from "@/lib/xero-inbound/organisation-hand-back-fold";

/** Which settle owes the money back: cash after the cancel, or cash that finds no beds left and cancels. */
export type OrganisationHandBackArm = "alreadyCancelled" | "noBedsLeft";

export type OrganisationHandBack =
  /** Nothing is owed on this delivery: a replay, or old money. Silent. */
  | { outcome: "notOwed" }
  /** A part-payment review names the payment, so the treasurer decides the cash (#3643). */
  | { outcome: "review"; cents: number; reopened: boolean; noted: boolean }
  /** `task`: a hand-back task carries `cents`. `nothing`: no cents were left to hand back, which the officers are told. */
  | {
      outcome: "task" | "nothing";
      cents: number;
      /** `read`: Xero's figure. `atLeast`: part of it could not be read. `assumed`: none of it could. */
      figure: "read" | "atLeast" | "assumed";
      aggregateCapped: boolean;
      clearingNoteAlreadyIssued: boolean;
    };

/** A cancellation's hand-back, never an edit's or a refund request's on the same payment (#3827, `INV-PAY-117`). */
const CANCELLATION_HAND_BACK_WHERE = {
  kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
  ...NOT_NON_CANCELLATION_HAND_BACK_WHERE,
} satisfies Prisma.ManualRefundTaskWhereInput;

function taskReason(arm: OrganisationHandBackArm, bookingId: string, assumed: boolean): string {
  const what =
    arm === "alreadyCancelled"
      ? "was cancelled and an Internet Banking payment arrived for it"
      : "was cancelled because its Internet Banking payment arrived when the lodge had no beds left";
  const check = assumed
    ? " Xero did not say how much arrived, so the amount here is the invoice's, less credit already in Xero. Check the bank statement before paying or closing this; if a different amount arrived, dismiss it with a note."
    : "";
  return `Booking ${storedShortBookingId(bookingId)} ${what}.${check} The booking belongs to an organisation, which has no member account for the money to be held as credit, so it must be returned to the organisation by hand (#3369).`.slice(
    0,
    MANUAL_REFUND_TASK_REASON_MAX,
  );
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
    invoiceId: string;
    /** This delivery brought the cash: a replay, or a payment settled before its cancel, owes nothing. */
    owed: boolean;
    mint: { mintableCents: number; cashUnverified: boolean; cashUnread: boolean; aggregateCapped: boolean };
    review: PartPaymentReviewRouting;
  },
): Promise<OrganisationHandBack> {
  const { arm, payment, owed, mint, review } = input;
  if (!owed) return { outcome: "notOwed" };

  const cents = mint.cashUnread ? Math.max(0, mint.mintableCents - (await refundedCentsNoRowShows(tx, payment.id))) : mint.mintableCents;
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
        reason: taskReason(arm, payment.bookingId, mint.cashUnread),
      },
      select: { id: true },
    });
    // #4516 (M4d): the organisation's late cash is a hand-back debt. This delivery holds lock(1) and, by now, the
    // Payment row, so the owner is read plainly (no Payment -> booking edge, INV-LOCK-002): this runs only for an
    // organisation's booking, whose owner no member merge moves.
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
      invoiceId: input.invoiceId,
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
    outcome: owesTask ? "task" : "nothing",
    cents,
    figure: mint.cashUnread ? "assumed" : mint.cashUnverified ? "atLeast" : "read",
    aggregateCapped: mint.aggregateCapped,
    // #3535: either note shape, not only the old refund note's field.
    clearingNoteAlreadyIssued: await hasInvoiceClearingNote(tx, payment),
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
  const clearingNote = handBack.clearingNoteAlreadyIssued
    ? " An invoice-clearing credit note was ALREADY issued for this invoice, so also check Xero for duplicate settlement artifacts."
    : "";
  if (handBack.outcome === "nothing") {
    const why = handBack.aggregateCapped
      ? "this invoice's cash is already owed back or credited for other booking(s) on the same invoice"
      : handBack.figure === "assumed"
        ? "Xero did not say how much arrived, and credit already in Xero covers the invoice's whole figure"
        : "Xero's own figures for the invoice's cash come to zero";
    return {
      amountCents: paymentCents,
      errorMessage: `${cancelledHere}Xero reports the invoice of a cancelled booking that belongs to an ORGANISATION as paid. No refund task was raised, because ${why}. Nothing is held as account credit. Check the invoice in Xero and the bank statement, and refund the organisation directly if cash arrived for this booking.${clearingNote}`,
    };
  }
  const amount = formatCents(handBack.cents, format);
  const unread =
    handBack.figure === "assumed"
      ? ` Xero did not say how much arrived: ${amount} is the invoice's figure less credit already in Xero, and nobody has read it. Check the bank statement before paying or closing the task; if a different amount arrived, dismiss the task with a note and settle it in Xero.`
      : handBack.figure === "atLeast"
        ? " Cash amounts could not be fully verified from the Xero payload — confirm the figures against the invoice in Xero."
        : "";
  return {
    amountCents: handBack.cents,
    errorMessage: `${cancelledHere}Internet Banking cash of ${amount} arrived for ${arm === "noBedsLeft" ? "this booking, which" : "an already-cancelled booking that"} belongs to an ORGANISATION. An organisation has no member account, so the money is NOT held as account credit — a manual refund task has been raised on the payments board for that amount and stays open until somebody returns the money and closes it. Verify the invoice in Xero, then refund the organisation directly.${handBack.aggregateCapped ? " Part of this invoice's cash is already owed back or credited for other booking(s) on the same invoice, so the task is for what was left." : ""}${clearingNote}${unread}`,
  };
}

/**
 * The refund line of the organisation's cancellation email: never a credit, and
 * a figure stated as its refund only when Xero's cash was read. Otherwise the
 * club "will be in touch", as for a card refund's part still to check.
 */
export function organisationHandBackEmailRefund(
  handBack: OrganisationHandBack,
  expectedCents: number,
): { cents: number; method: "manual" | "card"; shortfall: { bankCents: number; checkCents: number } } {
  if (handBack.outcome === "task" && handBack.figure === "read") {
    return { cents: handBack.cents, method: "manual", shortfall: { bankCents: 0, checkCents: 0 } };
  }
  const cents = handBack.outcome === "task" ? handBack.cents : expectedCents;
  return { cents, method: "card", shortfall: { bankCents: 0, checkCents: cents } };
}
