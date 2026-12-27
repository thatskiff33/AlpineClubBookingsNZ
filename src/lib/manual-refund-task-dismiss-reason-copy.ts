/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 and 15 Nov 2026 on #4516): THE FOUR-WAY DISMISS of a bank or cash
 * hand-back, as the officer reads it, and the fifth answer a late bank transfer's has (ALP-1136). Dismissing one asks
 * why, and each answer is recorded as what it is:
 *
 * - `paid-another-way`: the member already has the money, by bank transfer or in cash. Recorded as a payment, exactly
 *   as Mark paid records one (the task is COMPLETED).
 * - `club-keeps`: the member declined it, so the club keeps it. Its refund debt is closed out to booking revenue. An
 *   approved appeal's bank part declined (#5740, owner decision, 26 Dec 2026) is cancelled instead: its goodwill and its
 *   debt are reversed together, as if it had not been agreed (`memberDeclinedWords`).
 * - `raised-in-error`: a duplicate, or a refund recorded elsewhere. Its refund debt is withdrawn exactly. A refund
 *   the member was never owed is refused here (Q2): the cancellation's figure is corrected instead.
 * - `never-arrived` (`INV-PAY-188`, a late bank transfer's hand-back only): Xero showed a payment that was a mistake.
 *   Its refund debt is withdrawn exactly and its receipt is set to 0 (`late-cash-never-arrived.ts`).
 * - `not-now`: nothing is recorded in the money records and the task stays open; the reason and note are audited
 *   and shown on the queue.
 *
 * Which of them a task is offered is the server's rule (`handBackDismissReasons`); this module holds only the words,
 * so the queue's dialog and the route's refusals say the same thing (`INV-SSOT`). Client-safe: no Prisma, no server
 * import.
 */

import type { HandBackDismissalOutcome } from "@/lib/manual-refund-task-four-way-state";

/** The reasons, in the order the dialog lists them. */
export const HAND_BACK_DISMISS_REASONS = ["paid-another-way", "club-keeps", "raised-in-error", "never-arrived", "not-now"] as const;
export type HandBackDismissReason = (typeof HAND_BACK_DISMISS_REASONS)[number];
/** The reasons that close the task as DISMISSED, each with what it records (`dismissalOutcome`). */
export type HandBackDismissalReason = Extract<HandBackDismissReason, "club-keeps" | "raised-in-error" | "never-arrived">;

/** Each reason's choice in the dialog: its label and what choosing it records. */
export const HAND_BACK_DISMISS_REASON_COPY: Readonly<Record<HandBackDismissReason, { label: string; description: string }>> = {
  "paid-another-way": {
    label: "Already paid another way",
    description: "The member already has the money, by bank transfer or in cash. It is recorded as paid back, exactly as Mark paid back records it, so say which way it went.",
  },
  "club-keeps": {
    label: "The member declined it, so the club keeps it",
    description: "The refund is closed out and the club keeps the money as booking income. The member's booking page says they declined the refund.",
  },
  "raised-in-error": {
    label: "Raised in error",
    description: "A duplicate, or a refund already recorded elsewhere: the refund owed is cancelled exactly. If the member was never owed it, don't use this: correct the cancellation instead.",
  },
  "never-arrived": {
    label: "The money never arrived",
    description: "Xero showed a payment that was a mistake, so the club never received this money. The refund owed is cancelled, and any payment recorded with this refund is taken out of this booking's records. Fix the mistake in Xero as well. If the money did arrive and you have already given it back as account credit, choose Raised in error instead.",
  },
  "not-now": {
    label: "Not now",
    description: "Nothing is recorded in the money records and the refund stays on this list as owed. Your note is kept with the task so the next person can see it was looked at.",
  },
};

/** Said when a bank or cash hand-back's dismissal arrives with no reason: an older screen, or a hand-made request. */
export const HAND_BACK_DISMISS_REASON_REQUIRED =
  "Choose why this refund is being dismissed: already paid another way, the member declined it, raised in error, the money never arrived (late bank transfers only), or not now.";

/** Said when a reason arrives for a task that is not a bank or cash hand-back, which keeps its own Dismiss. */
export const HAND_BACK_DISMISS_REASON_NOT_THIS_TASK =
  "This item is not a bank or cash refund, so it is closed without a reason. Reload the page and try again.";

/** ALP-1136 (`INV-PAY-188`): why a refund can't be closed as money that never arrived, one message for each reason. */
export const HAND_BACK_NEVER_ARRIVED_NOT_LATE_CASH =
  "This refund is not for a late bank transfer, so it can't be closed as money that never arrived. Reload the page and choose another reason.";
export const HAND_BACK_NEVER_ARRIVED_PAID_BACK =
  "Some of this transfer is already recorded as paid back, so it can't be closed as money that never arrived. Check the booking's payments, or choose Not now.";
export const HAND_BACK_NEVER_ARRIVED_RECEIPT_UNKNOWN =
  "The app can't tell which recorded payment this refund is for. Ask the treasurer to check the booking's payments, or choose Not now.";
/** ...and why one can't be put back on the queue: its money may be the newer task's. */
export const REOPEN_NEWER_LATE_CASH_TASK_MESSAGE =
  "A newer refund on this booking may be for the same bank transfer, so this one can't be put back. Work from the newer one. If the bank statement shows more money than the newer one is for, ask the treasurer to work out what is still owed.";
/** ...and why a newer one can't be marked paid, or given as account credit: an older server put the task before it back and marked the same amount paid (`refuseIfOlderServerSettledSameMoney`). */
export const MARK_PAID_OLDER_LATE_CASH_TASK_PAID_MESSAGE =
  "Another refund on this booking for the same amount, closed earlier because its money never arrived, was put back and marked paid while the app was being updated. It may be for the same bank transfer as this one, so this one can't be paid as well. Check the bank statement. If only one bank transfer on it can be what these two refunds are for, close this refund as Raised in error. Otherwise choose Not now and ask the treasurer to check the booking's payments.";
/** ...or it settled that task another way, for another amount, or before a third was raised: only the treasurer can say what is still owed. */
export const MARK_PAID_OLDER_LATE_CASH_TASK_UNSURE_MESSAGE =
  "Another refund on this booking, closed earlier because its money never arrived, was put back and then paid or closed another way while the app was being updated. It may cover some of the same money as this one, so this one can't be paid from here. Choose Not now and ask the treasurer to check the bank statement, any account credit given by hand and the booking's payments.";
/** ...or the app closed it so itself beside a newer task (`recloseReplacedLateCash`), or the officer who did is no longer on record. */
export const REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE =
  "This refund was closed because the money never arrived, and no officer is on record as closing it, so it can't be put back. If the money did arrive, look for a newer refund task on this booking. If there is none, return the money and raise its Xero credit note by hand.";

/**
 * Why "the club keeps it" is not offered on a task (`clubKeepsExclusion`), one message each, so no refusal names a
 * reason that is not the task's (review LOW 4):
 * - `edit`: an edit's refund. Owner decision, 14 Nov 2026, Q3 on #4516: the edit promised it back on a live booking.
 * - `other-refund`: any other refund that is not a cancellation's own (a card refund paid another way, a bank refund's
 *   follow-up): its money was promised by the refund it follows. Defensive only: neither is offered the four-way
 *   Dismiss today, so no officer sees this sentence unless the rule's population is widened.
 * - `no-amount`: nothing recorded to keep.
 */
export type ClubKeepsExclusion = "edit" | "other-refund" | "no-amount";

export const HAND_BACK_CLUB_KEEPS_NOT_OFFERED: Readonly<Record<ClubKeepsExclusion, string>> = {
  edit: "The club can't keep this refund: a change to the booking promised it back. Mark it paid once the money has gone back, or choose Not now.",
  "other-refund": "The club can't keep this refund: it follows another refund that promised it back. Mark it paid once the money has gone back, or choose Not now.",
  "no-amount": "This refund has no amount recorded, so there is nothing for the club to keep. Check the booking's payments, or choose Not now.",
};

/** The refund owed in the club's books no longer matches the task's amount, so neither figure is kept (a census drift). */
export const HAND_BACK_CLUB_KEEPS_DEBT_DIFFERS =
  "The refund owed in the club's books doesn't match this task's amount, so the club can't keep it from here. Ask the treasurer to check the booking's money records, or choose Not now.";

/** A disputed card payment's hand-back with no amount recorded: the dispute rules have nothing to set the loss against. */
export const HAND_BACK_DISMISS_NO_AMOUNT =
  "This refund has no amount recorded, so it can't be dismissed. Check the booking's payments before closing it.";

/** Said when "paid another way" arrives without saying how it went back. */
export const HAND_BACK_PAID_WAY_REQUIRED = "Say whether the money went back by bank transfer or in cash.";

/** Said when a note is missing: every reason needs one. */
export const HAND_BACK_DISMISS_NOTE_REQUIRED = "Say why — a note is required.";

/** The toast after each reason. */
export const HAND_BACK_DISMISS_REASON_MESSAGE: Readonly<Record<HandBackDismissalReason | "not-now", string>> = {
  "club-keeps": "Refund closed: the member declined it, so the club keeps it.",
  "raised-in-error": "Refund cancelled as raised in error.",
  "never-arrived": "Refund cancelled: the money never arrived.",
  "not-now": "Noted. The refund stays on the list as owed.",
};

/**
 * ALP-1136: what became of the reading of the invoice after a close as never arrived: done in full, still to be done by
 * the app itself, or not one the app can make, or could make only in part (ALP-1202, `late-cash-reread.ts`).
 */
export type NeverArrivedReread = "read" | "retrying" | "not-read";

/** Added to "The money never arrived" when the app cannot read the invoice again by itself, or Xero's answer was incomplete. */
export const HAND_BACK_NEVER_ARRIVED_NOT_READ =
  "The app has not checked the invoice for another payment. Once the mistake is out of Xero, open the booking and choose Sync from Xero now.";
/** ...and when it has not finished reading it. */
export const HAND_BACK_NEVER_ARRIVED_RETRYING =
  "The app has not finished checking the invoice for another payment. It will try again by itself, and raise a new refund task if it finds one.";

const NEVER_ARRIVED_REREAD_NOTE: Readonly<Record<NeverArrivedReread, string | null>> = { read: null, retrying: HAND_BACK_NEVER_ARRIVED_RETRYING, "not-read": HAND_BACK_NEVER_ARRIVED_NOT_READ };

/** The officer's message, with what is still to be known of the invoice. `reread` is null when no reading was due. */
export function withNeverArrivedReread(message: string, reread: NeverArrivedReread | null): string {
  const note = reread && NEVER_ARRIVED_REREAD_NOTE[reread];
  return note ? `${message} ${note}` : message;
}

/** The line the queue shows for a task an officer set aside. */
export function setAsideLine(input: { on: string; byName: string | null; note: string }): string {
  return `Set aside ${input.on}${input.byName ? ` by ${input.byName}` : ""}: ${input.note}`;
}

/**
 * #5355, #5740 (`INV-PAY-175`): a hand-back the member declined. THE one definition. It says
 * the member declined, not that the club kept anything: an approved appeal's (`isRefundRequestHandBackTask`) was
 * cancelled with its goodwill, so a reader of money kept must ask that too.
 */
export function isDeclinedHandBackTask(task: { status: string; dismissalOutcome?: string | null }): boolean {
  return task.status === "DISMISSED" && task.dismissalOutcome === "CLUB_KEEPS";
}

/** Everything the screens and the audit say when the member declined a refund. */
type MemberDeclinedWords = { label: string; description: string; confirm: string; message: string; auditSummary: string; outcomeLabel: string };

const DECLINED_AND_KEPT: MemberDeclinedWords = {
  ...HAND_BACK_DISMISS_REASON_COPY["club-keeps"],
  confirm: "The club keeps it",
  message: HAND_BACK_DISMISS_REASON_MESSAGE["club-keeps"],
  auditSummary: "Bank or cash refund closed: the member declined it, so the club keeps it",
  outcomeLabel: "Member declined: the club kept it",
};

const DECLINED_APPEAL: MemberDeclinedWords = {
  label: "The member declined it",
  description: "The approved refund is cancelled in the club's books, as if it had not been agreed. It is not recorded as booking income. The member's booking page says it was declined.",
  confirm: "Record as declined",
  message: "Refund cancelled: the member declined it.",
  auditSummary: "Approved refund cancelled: the member declined it",
  outcomeLabel: "Member declined: the approved refund was cancelled",
};

/**
 * #5740 (owner decision, 26 Dec 2026): what "the member declined it" is called. An approved appeal's bank part is a
 * concession, posted against goodwill, so the club keeps nothing by it: declining cancels it, and it is said so. The
 * choice, its button, the toast, the audit entry and the dismissed list all ask here (`INV-SSOT`).
 */
export const memberDeclinedWords = (isAppealHandBack: boolean): MemberDeclinedWords => (isAppealHandBack ? DECLINED_APPEAL : DECLINED_AND_KEPT);

/**
 * How the recently dismissed list names what a dismissal's reason recorded, or null when it asked for none: a declined
 * appeal's in its own words, and money that never arrived (ALP-1136) told apart from a task raised in error.
 */
export function dismissalOutcomeLabel(task: { dismissalOutcome: HandBackDismissalOutcome | null; refundRequestHandBack: boolean; neverArrived: boolean }): string | null {
  if (task.neverArrived) return HAND_BACK_DISMISS_REASON_COPY["never-arrived"].label;
  const labels: Record<HandBackDismissalOutcome, string> = {
    CLUB_KEEPS: memberDeclinedWords(task.refundRequestHandBack).outcomeLabel,
    RAISED_IN_ERROR: HAND_BACK_DISMISS_REASON_COPY["raised-in-error"].label,
  };
  return task.dismissalOutcome && labels[task.dismissalOutcome];
}

/**
 * #5740: the journal refused to cancel a declined appeal's debt whole, as it does one already paid in part. No door
 * leaves one on an open task today, so this answers a journal that disagrees with the task.
 */
export const APPEAL_DECLINED_DEBT_DIFFERS =
  "The club's books don't show this refund as still owed in full, so it can't be cancelled from here. Ask the treasurer to check the booking's money records, or choose Not now.";

/**
 * Q1 (owner decision, 14 Nov 2026): the member's booking page for a refund they declined and the club kept, a
 * clause of the cancellation sentence.
 */
export const declinedRefundKeptClause = (amount: string) => `you declined the ${amount} refund, so the club has kept it`;

/**
 * #5355 (review LOW 5): the member's booking page for a refund dismissed as raised in error (a duplicate, or a refund
 * recorded elsewhere): checked and closed, never "being refunded", which would promise money no task still owes.
 */
export const raisedInErrorClosedClause = (amount: string) => `the club checked the ${amount} refund and closed it, as it was raised in error`;
