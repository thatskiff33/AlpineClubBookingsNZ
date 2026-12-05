/**
 * #5355 (`INV-PAY-174`, owner decisions of 14 and 15 Nov 2026 on #4516): THE FOUR-WAY DISMISS of a bank or cash
 * hand-back, as the officer reads it. Dismissing one asks why, and each answer is recorded as what it is:
 *
 * - `paid-another-way`: the member already has the money, by bank transfer or in cash. Recorded as a payment, exactly
 *   as Mark paid records one (the task is COMPLETED).
 * - `club-keeps`: the member declined it, so the club keeps it. Its refund debt is closed out to booking revenue.
 * - `raised-in-error`: a duplicate, or a refund recorded elsewhere. Its refund debt is withdrawn exactly. A refund
 *   the member was never owed is refused here (Q2): the cancellation's figure is corrected instead.
 * - `not-now`: nothing is recorded in the money records and the task stays open; the reason and note are audited
 *   and shown on the queue.
 *
 * Which of them a task is offered is the server's rule (`handBackDismissReasons`); this module holds only the words,
 * so the queue's dialog and the route's refusals say the same thing (`INV-SSOT`). Client-safe: no Prisma, no server
 * import.
 */

/** The four reasons, in the order the dialog lists them. */
export const HAND_BACK_DISMISS_REASONS = ["paid-another-way", "club-keeps", "raised-in-error", "not-now"] as const;
export type HandBackDismissReason = (typeof HAND_BACK_DISMISS_REASONS)[number];
/** The two reasons that close the task as DISMISSED, each with what it records (`dismissalOutcome`). */
export type HandBackDismissalReason = Extract<HandBackDismissReason, "club-keeps" | "raised-in-error">;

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
  "not-now": {
    label: "Not now",
    description: "Nothing is recorded in the money records and the refund stays on this list as owed. Your note is kept with the task so the next person can see it was looked at.",
  },
};

/** Said when a bank or cash hand-back's dismissal arrives with no reason: an older screen, or a hand-made request. */
export const HAND_BACK_DISMISS_REASON_REQUIRED =
  "Choose why this refund is being dismissed: already paid another way, the member declined it, raised in error, or not now.";

/** Said when a reason arrives for a task that is not a bank or cash hand-back, which keeps its own Dismiss. */
export const HAND_BACK_DISMISS_REASON_NOT_THIS_TASK =
  "This item is not a bank or cash refund, so it is closed without a reason. Reload the page and try again.";

/**
 * Q3 (owner decision, 14 Nov 2026): "the club keeps it" is not offered on an edit's refund, nor on an approved
 * appeal's bank part: each was promised on a live decision, and keeping it would leave Xero's credit note and the
 * booking's later refunds disagreeing with the club's books.
 */
export const HAND_BACK_CLUB_KEEPS_NOT_OFFERED =
  "The club can't keep this refund: it was promised back by an edit or an appeal. Mark it paid once the money has gone back, or choose Not now.";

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
  "not-now": "Noted. The refund stays on the list as owed.",
};

/** The line the queue shows for a task an officer set aside. */
export function setAsideLine(input: { on: string; byName: string | null; note: string }): string {
  return `Set aside ${input.on}${input.byName ? ` by ${input.byName}` : ""}: ${input.note}`;
}

/** How the recently dismissed list names what a four-way dismissal recorded, by its outcome. */
export const DISMISSAL_OUTCOME_LABEL: Readonly<Record<"CLUB_KEEPS" | "RAISED_IN_ERROR", string>> = {
  CLUB_KEEPS: "Member declined: the club kept it",
  RAISED_IN_ERROR: "Raised in error",
};

/**
 * Q1 (owner decision, 14 Nov 2026): the member's booking page for a refund they declined and the club kept, a
 * clause of the cancellation sentence.
 */
export const declinedRefundKeptClause = (amount: string) => `you declined the ${amount} refund, so the club has kept it`;
