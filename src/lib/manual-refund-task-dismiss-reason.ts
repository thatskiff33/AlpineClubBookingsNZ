import "server-only";

import type { ClubFormat } from "@/lib/club-format";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { completionMessage } from "@/lib/manual-refund-task-copy";
import {
  HAND_BACK_DISMISS_NOTE_REQUIRED, HAND_BACK_DISMISS_REASON_MESSAGE, HAND_BACK_PAID_WAY_REQUIRED, memberDeclinedWords, type HandBackDismissReason, withNeverArrivedReread,
} from "@/lib/manual-refund-task-dismiss-reason-copy";
import { secondRefundCountedMessage } from "@/lib/bank-refund-held-note";
import { formatCents } from "@/lib/utils";
import { resolveManualRefundTask } from "@/lib/manual-refund-task-resolution";
import { setAsideManualRefundTask } from "@/lib/manual-refund-task-set-aside";
import { normaliseManualPaymentNote } from "@/lib/manual-subscription-payment";

/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 Nov 2026, comment 6863722255, and 15 Nov 2026, comment 6888293958, on
 * #4516): THE FOUR-WAY DISMISS of a real bank or cash hand-back, one door per answer, each recording what it is and
 * none calling Stripe:
 *
 * - "already paid another way": the existing Mark paid completion, unchanged ("recorded as a payment, like Mark
 *   paid"): bank or cash stated, the refund allocation, the hand-back's R14, the booking ledger's line and the
 *   REFUNDED event. Stripe is never called. Xero gets exactly what Mark paid queues for that task, through the outbox
 *   after the commit, and no more (review LOW 8): a cancellation's own hand-back on a booking with a Xero invoice,
 *   the payment's refund credit note (`queueCancelledBookingHandBackNoteInTransaction`); an approved appeal's bank
 *   part, its request's own note (`queueRefundRequestCreditNoteInTransaction`); an edit's refund, nothing (its edit
 *   already queued the credit note); a booking with no Xero invoice, nothing. A cancellation's note reads *Refunded in
 *   cash* when the officer says cash (#5739, `INV-PAY-116`). The officer records a payment already made.
 * - "the member declined, so the club keeps it" and "raised in error": a dismissal (`resolveManualRefundTask`),
 *   claimed on status OPEN, whose journal entry (a close-out, or the debt withdrawn exactly) posts after a won claim. An
 *   approved appeal's bank part the member declined is withdrawn with its goodwill, never closed out (#5740).
 * - "the money never arrived" (ALP-1136, `INV-PAY-188`; a late bank transfer's only): the same dismissal, which also
 *   sets the receipt the transfer was recorded on to 0 (`late-cash-never-arrived.ts`).
 * - "not now": nothing in the money records; the task stays OPEN (`setAsideManualRefundTask`).
 *
 * Every answer needs a note. Which answers a task is offered is `handBackDismissReasons`, asked again by each door
 * under its own locks, so a stale screen is refused rather than trusted.
 */
export type HandBackDismissRequest = {
  taskId: string;
  reason: HandBackDismissReason;
  note: string | null;
  /** "Already paid another way" only: true for cash, false for a bank transfer. Required there. */
  handedBackInCash: boolean | null;
  actingMemberId: string;
};

/** The door's answer: what it closed or set aside, and the officer's message. */
export async function dismissHandBackWithReason(request: HandBackDismissRequest, format: ClubFormat) {
  const note = normaliseManualPaymentNote(request.note);
  if (!note) throw new ManualBookingPaymentError(HAND_BACK_DISMISS_NOTE_REQUIRED, 400);
  const { taskId, actingMemberId } = request;
  switch (request.reason) {
    case "not-now":
      return { task: await setAsideManualRefundTask({ taskId, note, actingMemberId }), message: HAND_BACK_DISMISS_REASON_MESSAGE["not-now"] };
    case "paid-another-way": {
      if (request.handedBackInCash === null) throw new ManualBookingPaymentError(HAND_BACK_PAID_WAY_REQUIRED, 400);
      const task = await resolveManualRefundTask({ taskId, resolution: "completed", note, actingMemberId, confirmedAmountCents: null, direction: null,
        recordedNightPrices: null, handedBackInCash: request.handedBackInCash, dismissReason: "paid-another-way" }, format);
      return { task, message: completionMessage(task, format) };
    }
    default: {
      const task = await resolveManualRefundTask({ taskId, resolution: "dismissed", note, actingMemberId, recordedNightPrices: null, dismissReason: request.reason }, format);
      const message = request.reason === "club-keeps" ? memberDeclinedWords(task.refundRequestHandBack).message : HAND_BACK_DISMISS_REASON_MESSAGE[request.reason];
      const second = task.secondRefund;
      const counted = second ? ` ${secondRefundCountedMessage(second.stillOwedCents > 0 ? formatCents(second.stillOwedCents, format) : null)}` : ""; // ALP-1230
      return { task, message: withNeverArrivedReread(message, task.invoiceReread) + counted };
    }
  }
}
