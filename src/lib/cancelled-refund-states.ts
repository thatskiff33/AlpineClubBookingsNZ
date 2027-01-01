import type { HeldRefundAnswered } from "@/lib/booking-modified-email-copy";
import type { FourWayDismissedParts } from "@/lib/manual-refund-task-four-way-state";
import type { CancelCardShortfallPart } from "@/lib/manual-refund-task-settlement-rules";

/**
 * #4125: where a cancel's card refund stands, read live from its recovery row
 * (`cardRefundRowState`): made (`settled`), still being sent (`on-its-way`),
 * closed as "Paid another way" (`INV-PAY-122`), or `stalled` - the row is dead
 * (its retries are spent, or it failed with no retry scheduled), so nothing
 * will send it without the club.
 */
export type CardRefundState = "settled" | "on-its-way" | "paid-another-way" | "stalled";

/**
 * #4097: where a card refund shortfall's cancel stands, read by the booking and payment-link pages and handed to
 * the pure narrative: each part's task status, and the card part's own refund (#4125: a dead one too, `stalled`).
 * #5355: what four-way dismissals closed (a bank part; cash cancels' own hand-back cents): `declined`, kept (Q1), and `raisedInError`, never "being refunded" (review LOW 5).
 */
export type CardShortfallTaskStatuses = Partial<Record<CancelCardShortfallPart, "OPEN" | "COMPLETED" | "DISMISSED">> & {
  card?: CardRefundState; declined?: FourWayDismissedParts; raisedInError?: FourWayDismissedParts;
  /** ALP-1230 (`INV-PAY-196`): the answer on the held refund the cancel's event names; absent, still waiting. */
  heldRefund?: "waiting" | HeldRefundAnswered;
};
