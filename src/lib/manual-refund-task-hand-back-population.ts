import type { ManualRefundTaskKind } from "@prisma/client";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { isGroupOrganiserHandBackTask } from "@/lib/group-organiser-hand-back-rules";
import { isLateCashTask } from "@/lib/late-cash-task-marks";
import { isLateCaptureHandBackTask } from "@/lib/late-capture-hand-back-task";
import {
  cancelCardShortfallPart, editRefundHandBackOccurrenceKey, isCardRefundPaidAnotherWayTask, isNonCancellationHandBackTask, isPartPaymentReviewTask,
} from "@/lib/manual-refund-task-settlement-rules";
import { exactPrefix } from "@/lib/prisma-exact-prefix";

/**
 * #4516 (Ledger M4d): WHICH MANUAL REFUND TASKS THE MEMBER-MONEY JOURNAL RECORDS AS A HAND-BACK DEBT. A plain module
 * (no Prisma client, no journal door), so the doors' rules (`manual-refund-task-hand-back-journal.ts`) and the
 * read-only hand-back census (`member-money/internal/hand-back-census.ts`), which plain-Node operator commands
 * import, ask the one rule (`INV-SSOT`).
 */

/** What the rule reads of a task. */
export type HandBackFacts = {
  kind: ManualRefundTaskKind | string | null;
  occurrenceKey: string | null;
  partPaymentReviewPaymentId: string | null;
  reason: string | null;
};

/**
 * An edit hand-back raised for organiser-extra raced cash. It wears an edit hand-back's key, but the cash came from
 * the group's organiser, so it is dismissed by its own rule. One builder names it (`INV-SSOT`): the raise in
 * `organiser-extra-raced-cash.ts` uses it, and the prefix every reader matches is the same key with no scope.
 */
export const organiserExtraRacedHandBackOccurrenceKey = (scopeId: string) => editRefundHandBackOccurrenceKey(`organiser-extra-${scopeId}`);
const ORGANISER_EXTRA_HAND_BACK_PREFIX = organiserExtraRacedHandBackOccurrenceKey("");
/** `isOrganiserExtraRacedHandBackTask` as a where fragment. */
export const ORGANISER_EXTRA_RACED_HAND_BACK_WHERE = { kind: "CANCELLED_BOOKING_HAND_BACK" as const, occurrenceKey: exactPrefix(ORGANISER_EXTRA_HAND_BACK_PREFIX) };
export function isOrganiserExtraRacedHandBackTask(task: Pick<HandBackFacts, "kind" | "occurrenceKey">): boolean {
  return task.kind === "CANCELLED_BOOKING_HAND_BACK" && (task.occurrenceKey?.startsWith(ORGANISER_EXTRA_HAND_BACK_PREFIX) ?? false);
}

/**
 * A member's own hand-back the member-money journal records as a refund debt (R05, scope `hand-back`), dismissed by the
 * journal's rules: a cancellation's cash hand-back, a card shortfall's bank part or part to check, an edit hand-back,
 * a refund request's bank part, and an organisation's late cash. Not a part-payment review, a
 * group organiser's hand-back, a paid-another-way close, a bank-refund void follow-up, organiser-extra raced cash,
 * or a late capture's own question (including a legacy row whose only mark is its reason). A legacy row with no
 * kind and any other reason is a cancellation's hand-back.
 */
export function isJournalHandBackTask(task: HandBackFacts): boolean {
  if (task.kind !== "CANCELLED_BOOKING_HAND_BACK" && task.kind !== null) return false;
  if (isPartPaymentReviewTask(task)) return false;
  if (isGroupOrganiserHandBackTask(task)) return false;
  if (isCardRefundPaidAnotherWayTask(task)) return false;
  if (isBankRefundVoidFollowUpTask(task)) return false;
  if (isOrganiserExtraRacedHandBackTask(task)) return false;
  if (isLateCaptureHandBackTask({ kind: task.kind, reason: task.reason ?? "" })) return false;
  return true;
}

/**
 * M6b (#4518, `INV-MONEY-058`): a hand-back whose raise posts its debt under the task's own id and whose completion
 * pays it: every journal hand-back, and organiser-extra raced cash. That one keeps its plain dismissal, which posts
 * nothing: the club still owes it, and the census names it. (A group organiser's hand-back posts a debt per joiner
 * instead, `groupHandBackShareId`.)
 */
export function postsHandBackDebt(task: HandBackFacts): boolean {
  return isJournalHandBackTask(task) || isOrganiserExtraRacedHandBackTask(task);
}

/** A cancellation's own journal hand-back: not a card shortfall part, nor an edit's or an appeal's hand-back. */
export function isCancellationOwnHandBack(task: HandBackFacts): boolean {
  return isJournalHandBackTask(task) && !isNonCancellationHandBackTask(task) && cancelCardShortfallPart(task) === null;
}

/** The hand-back of a bank transfer that arrived too late (ALP-1136): the only one whose money can turn out never to have arrived. */
export const isLateCashHandBack = (task: HandBackFacts) => isCancellationOwnHandBack(task) && isLateCashTask(task);

/** Why a hand-back's debt is withdrawn, as the journal says it. */
const HAND_BACK_WITHDRAWAL_REASONS = {
  "declined-appeal": "Approved appeal's refund cancelled: the member declined it",
  "never-arrived": "Late bank transfer's hand-back dismissed: the money never arrived, so nothing is owed back",
  "raised-in-error": "Hand-back dismissed as raised in error: a duplicate, or a refund recorded elsewhere",
  "dispute-lost": "Disputed card payment's hand-back dismissed: the dispute was lost, so the cardholder already has the money",
  "shortfall-checked": "Card refund shortfall part to check dismissed: the officer confirmed the member already has it",
  "given-as-credit": "Imported booking's cancellation refund given as account credit: no bank refund is owed",
  /** An old booking's alone (#4521): dismissed before the app asked why. */
  "no-reason-kept": "Hand-back dismissed before the app kept a reason: nothing is owed",
} as const;
export type HandBackWithdrawalWhy = keyof typeof HAND_BACK_WITHDRAWAL_REASONS;

/** The debt a withdrawn hand-back closes, its reason and the only Stripe key prefix it may release: the live doors' and the trial run's (`INV-SSOT`). */
export const handBackWithdrawal = (taskId: string, why: HandBackWithdrawalWhy) => ({
  scope: "hand-back" as const, id: taskId, reason: HAND_BACK_WITHDRAWAL_REASONS[why],
  senderKeyPrefix: `hand-back-${why === "given-as-credit" ? "credit" : "dismiss"}:${taskId}`,
});
