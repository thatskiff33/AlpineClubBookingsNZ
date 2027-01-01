import { ManualRefundTaskKind, type ManualRefundTaskDismissalOutcome, type Prisma, type StripeDisputeStatus } from "@prisma/client";
import type { EditReviewSettlementRoute } from "@/lib/edit-financial-review-settlement";
import { isGroupOrganiserHandBackTask, readGroupOrganiserHandBackShares } from "@/lib/group-organiser-hand-back-rules";
import { isBankTransferHandBackRoute } from "@/lib/group-settlement-mirror-hand-back";
import { groupSettlementIdOfChild } from "@/lib/group-organiser-paid";
import { carriesHeldCheck } from "@/lib/bank-refund-held-note";
import { answerCheckedTaskAsSecondRefund } from "@/lib/xero-inbound/count-second-refund";
import { countNotesOfDismissedHandBack } from "@/lib/xero-inbound/uncounted-note-refunds";
import { isCancellationOwnHandBack, isJournalHandBackTask, isLateCashHandBack, postsHandBackDebt, type HandBackFacts } from "@/lib/manual-refund-task-hand-back-population";
import { cancelCardShortfallPart, isAppealHandBackTask, isEditRefundHandBackTask, isNonCancellationHandBackTask, isRefundRequestHandBackTask } from "@/lib/manual-refund-task-settlement-rules";
import { lockMemberCreditLedger, requireMemberCreditRecipient } from "@/lib/member-credit";
import {
  groupHandBackShareId, lockBookingRowForOwnerRead, lowerReopenedHandBackObligation, postHandBackCloseOut, postHandBackPayment, postRefundObligation, restoreHandBackObligation, reverseHandBackCloseOut,
  withdrawRefundObligation,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { MemberMoneyPlanError, memberMoneyEventKeys } from "@/lib/member-money";
import logger from "@/lib/logger";
import { compareOrdinal } from "@/lib/ordinal-order";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import {
  DISPUTED_HAND_BACK_FULLY_LOST_REDUCTION_REFUSAL, DISPUTED_HAND_BACK_LOST_NOT_PAYABLE, DISPUTED_HAND_BACK_NOTHING_TO_REDUCE, DISPUTED_HAND_BACK_PARTLY_LOST_REFUSAL,
  DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND, DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND_REDUCTION,
  DISPUTED_HAND_BACK_REDUCE_BEFORE_PAYING, DISPUTED_HAND_BACK_REDUCED_REFUSAL, DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE,
  disputedHandBackDismissRefusal, disputedHandBackReductionRefusal, NOT_A_DISPUTED_HAND_BACK_REDUCTION_REFUSAL,
} from "@/lib/manual-refund-task-copy";
import {
  APPEAL_DECLINED_DEBT_DIFFERS, HAND_BACK_CLUB_KEEPS_DEBT_DIFFERS, HAND_BACK_CLUB_KEEPS_NOT_OFFERED, HAND_BACK_DISMISS_NO_AMOUNT, HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, HAND_BACK_DISMISS_REASON_REQUIRED, HAND_BACK_DISMISS_REASONS,
  HAND_BACK_NEVER_ARRIVED_NOT_LATE_CASH,
  type ClubKeepsExclusion, type HandBackDismissalReason, type HandBackDismissReason,
} from "@/lib/manual-refund-task-dismiss-reason-copy";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { readDisputesByBookingId } from "@/lib/stripe-dispute-hold";
import { disputeHoldsCapture, disputeIsLost } from "@/lib/stripe-dispute-note";

/**
 * #4516 (Ledger M4d): WHICH MANUAL REFUND TASKS THE MEMBER-MONEY JOURNAL RECORDS AS A HAND-BACK DEBT, and the
 * journal steps `resolveManualRefundTask` takes for them. The raise posts the debt (R05, scope `hand-back`); a
 * completion pays it (R14). Dismissing a real bank or cash hand-back asks why (#5355, owner decisions, 14 and 15 Nov
 * 2026: `handBackDismissReasons`), and each answer is recorded as what it is. A card shortfall's part to check keeps its dismissal, and a
 * disputed card payment's hand-back, a cancellation's or a dispute-held edit's, is dismissed once lost disputes cover
 * it (owner decisions, 15 Nov and 18 Nov 2026), lost cents counted once across the payment's tasks; either dismissal
 * withdraws its debt exactly. Which tasks those are is `manual-refund-task-hand-back-population.ts`. Split out of
 * `manual-refund-task-resolution.ts` and `manual-refund-task-settlement-rules.ts` so neither crosses its size
 * budget; the lock order is unchanged.
 */

/**
 * A card shortfall's part to check (`INV-PAY-129`), a capacity race's included (`INV-PAY-135`): money the records
 * show may already have gone back. Owner decision, 15 Nov 2026 (#4516): it keeps its dismissal, which an officer
 * uses once they have confirmed the card refund reached the member, so its debt is withdrawn exactly with the claim.
 */
export function isDismissibleCheckPart(task: HandBackFacts): boolean {
  return isJournalHandBackTask(task) && cancelCardShortfallPart(task) === "check";
}

/** The card disputes recorded on the task's booking (#5061, `readDisputesByBookingId`): id, status, cents and payment. */
export type HandBackDisputes = readonly { stripeDisputeId: string; status: StripeDisputeStatus; amountCents: number; paymentId: string | null }[];

/**
 * The disputes on this task's own payment. A group organiser's settlement dispute (no payment, filed against the
 * organiser's booking) is the joiners' money, already held from their refunds (`INV-PAY-154`), so it never counts
 * against the organiser's own hand-back.
 */
function disputesOnTaskPayment(task: { paymentId: string | null }, disputes: HandBackDisputes): HandBackDisputes {
  return task.paymentId === null ? [] : disputes.filter((dispute) => dispute.paymentId === task.paymentId);
}

/**
 * A hand-back a lost card dispute on its payment is set against (owner decisions, 15 Nov and 18 Nov 2026, #4516): a
 * cancellation's own hand-back, which a paid cancel of a disputed card payment raises (#5061), and an edit's, where a
 * dispute holds an edit's refund for the treasurer (#5151). Both are `INV-PAY-154`'s treasurer tasks.
 */
export function isDisputeLossHandBack(task: HandBackFacts): boolean {
  return isCancellationOwnHandBack(task) || (isJournalHandBackTask(task) && isEditRefundHandBackTask(task));
}

/** A task on the same payment, as the once-only allocation reads it: any status, its amounts and its age. */
export type PaymentHandBackTask = HandBackFacts & {
  id: string; paymentId: string | null; status: string; createdAt: Date; amountCents: number | null; raisedAmountCents: number | null;
  /** #5355: what a four-way dismissal recorded; absent or null on every other row. */
  dismissalOutcome?: ManualRefundTaskDismissalOutcome | null;
};

/** What the dispute rules read for one task: the disputes on its booking and every task on its payment. */
export type HandBackDisputeContext = { disputes: HandBackDisputes; paymentTasks: readonly PaymentHandBackTask[] };
export const NO_HAND_BACK_DISPUTES: HandBackDisputeContext = { disputes: [], paymentTasks: [] };

/**
 * Lost cents one task has already taken off what the club owes: a dismissed one all it was raised for (the documented
 * step after a lost dispute was always to dismiss it, #5061), any other its reductions (raised less still owed, the
 * only change these tasks' amounts take). #5355: a four-way dismissal (`dismissalOutcome` set: the member declined it,
 * or it was raised in error) was never a lost dispute's, so it took only its reductions.
 */
export function lossAppliedByTask(task: Pick<PaymentHandBackTask, "status" | "amountCents" | "raisedAmountCents" | "dismissalOutcome">): number {
  const raised = handBackRaisedCents(task);
  return isLostDisputeDismissal(task) ? raised : Math.max(0, raised - (task.amountCents ?? 0));
}

/** A dismissal that applied lost cents, as the allocation and #5197's late win both read it (`INV-SSOT`): never a four-way one. */
export function isLostDisputeDismissal(task: Pick<PaymentHandBackTask, "status" | "dismissalOutcome">): boolean {
  return task.status === "DISMISSED" && !task.dismissalOutcome;
}

/** What a task was raised for: a legacy row with no `raisedAmountCents` was never reduced, so its amount. */
export function handBackRaisedCents(task: Pick<PaymentHandBackTask, "amountCents" | "raisedAmountCents">): number {
  return task.raisedAmountCents ?? task.amountCents ?? 0;
}

/** The lost cents every dispute-loss hand-back on one payment has already taken off what the club owes, whatever its status now. */
export function lossAppliedOnPayment(paymentId: string, tasks: readonly PaymentHandBackTask[]): number {
  return tasks.filter((task) => task.paymentId === paymentId && isDisputeLossHandBack(task)).reduce((sum, task) => sum + lossAppliedByTask(task), 0);
}

/** The allocation's order (oldest first, then by id); #5197's late win walks it in reverse. */
export const olderThan = (a: Pick<PaymentHandBackTask, "createdAt" | "id">, b: Pick<PaymentHandBackTask, "createdAt" | "id">) =>
  a.createdAt.getTime() < b.createdAt.getTime() || (a.createdAt.getTime() === b.createdAt.getTime() && a.id < b.id);

/** The cents of the disputes on this payment that read lost: what the allocation applies. */
export function lostCentsOnPayment(paymentId: string | null, disputes: HandBackDisputes): number {
  return disputesOnTaskPayment({ paymentId }, disputes).filter((dispute) => disputeIsLost(dispute.status))
    .reduce((sum, dispute) => sum + dispute.amountCents, 0);
}

/**
 * THE ONCE-ONLY ALLOCATION (owner decision, 18 Nov 2026, #4516; `INV-SSOT`): the lost cents this task may take. The
 * payment's lost disputes, less what every dispute-loss hand-back on that payment has already applied, go to its open
 * tasks OLDEST FIRST: a task gets what is left after every older open task's whole still-owed amount. So the sum of
 * every task's share never exceeds the lost cents, and the queue and the doors, reading the same rows, agree on which
 * task takes them. Dismiss, Reduce and the Mark paid refusal all ask this, for both kinds of task.
 */
export function disputeLossAvailableToTask(task: PaymentHandBackTask, context: HandBackDisputeContext): number {
  if (task.paymentId === null) return 0;
  const lost = lostCentsOnPayment(task.paymentId, context.disputes);
  const tasks = [task, ...context.paymentTasks.filter((other) => other.id !== task.id)]
    .filter((other) => other.paymentId === task.paymentId && isDisputeLossHandBack(other));
  const applied = lossAppliedOnPayment(task.paymentId, tasks);
  const olderOwed = tasks.filter((other) => other.id !== task.id && other.status === "OPEN" && olderThan(other, task))
    .reduce((sum, other) => sum + (other.amountCents ?? 0), 0);
  return Math.max(0, lost - applied - olderOwed);
}

/** Every task on these payments, for the allocation: read under the caller's locks. */
export async function readPaymentHandBackTasks(db: Pick<Prisma.TransactionClient, "manualRefundTask">, paymentIds: readonly string[]): Promise<PaymentHandBackTask[]> {
  if (paymentIds.length === 0) return [];
  return db.manualRefundTask.findMany({
    where: { paymentId: { in: [...paymentIds] } },
    select: { id: true, paymentId: true, status: true, createdAt: true, amountCents: true, raisedAmountCents: true, kind: true, occurrenceKey: true, partPaymentReviewPaymentId: true, reason: true,
      dismissalOutcome: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

/**
 * What a dismissal of this task does: refused (with the sentence shown), or allowed and withdrawing its debt; and,
 * for a disputed card payment's hand-back whose lost disputes cover only part of what is still owed, the reduction
 * the officer may make instead (owner decision, 15 Nov 2026, comment 6893252570): by exactly the lost cents this task
 * may take (`disputeLossAvailableToTask`), naming every lost dispute counted.
 */
export type JournalHandBackDismissal = {
  refusal: string | null; withdraws: boolean; disputeLost: boolean;
  /**
   * #5355: a real bank or cash hand-back, whose Dismiss asks why (`handBackDismissReasons`): neither a card
   * shortfall's part to check nor a disputed card payment's hand-back with a dispute on its payment (`INV-PAY-157`).
   */
  asksReason: boolean;
  /**
   * ALP-1230 (`INV-PAY-196`): a disputed payment's hand-back that carries a check, with no lost cents of its own to
   * take: its Dismiss asks why, and "raised in error" (the note was a second refund) is the only answer. Every other
   * dismissal of it still waits on the dispute (`refusal` is what the officer is told for one).
   */
  onlyAnswersHeldCheck?: boolean;
  /** What the officer's reason records on the task (`dismissalOutcome`), or null: decided by the door, never the rule. */
  outcome: ManualRefundTaskDismissalOutcome | null;
  /** #5740: an approved appeal's bank part the member declined, whose debt is withdrawn whole with its goodwill. Decided with `outcome`. */
  declinedAppeal: boolean;
  /** ALP-1230 (`INV-PAY-196`): "raised in error" on a task to check first, which says its credit note was a second refund. Decided with `outcome`. */
  answersHeldCheck: boolean;
  reduction: { cents: number; lostDisputeIds: string[] } | null;
  /** Why the reduction is refused, in the officer's words, or null when `reduction` is offered. */
  reductionRefusal: string | null;
  /**
   * The lost cents this task may take, whatever else is open: the cardholder already has them back, so Mark paid at
   * the full amount refuses while any remain (#4516 review), even while another dispute on the same payment is still
   * open and the reduction waits for it.
   */
  unappliedLostCents: number;
  /** Why Mark paid is refused, or null: the completion door's answer and the queue's, which then offers no Mark paid. */
  markPaidRefusal: string | null;
};
const notThisRules: JournalHandBackDismissal = {
  refusal: null, withdraws: false, disputeLost: false, asksReason: false, outcome: null, declinedAppeal: false, answersHeldCheck: false, reduction: null, reductionRefusal: NOT_A_DISPUTED_HAND_BACK_REDUCTION_REFUSAL,
  unappliedLostCents: 0, markPaidRefusal: null,
};

/**
 * THE dismissal rule for a journal hand-back (`INV-SSOT`): the server's doors and the queue payload all ask it.
 * - A card shortfall's part to check keeps its dismissal (owner decision, 15 Nov 2026).
 * - A disputed card payment's hand-back, a cancellation's or a dispute-held edit's (owner decisions, 15 and 18 Nov
 *   2026), counts the disputes on its own payment only, and the lost cents it may take (`disputeLossAvailableToTask`).
 *   They cover what is still owed: dismissible, and Mark paid refused. They cover part: Dismiss and Mark paid are
 *   refused and the officer may reduce it by exactly those cents instead, the rest still owed. An open dispute, or none
 *   lost, refuses Dismiss and Reduce; Mark paid refuses while this task may take lost cents, even beside an open
 *   dispute. A won dispute leaves it payable.
 * - Every other journal hand-back, a real bank or cash one, asks why (#5355, `handBackDismissReasons`); a disputed
 *   card payment's with no amount recorded is refused, as the dispute rules have nothing to set a loss against.
 * An allowed dismissal withdraws the task's refund debt exactly. Any other task is not this rule's.
 */
export function journalHandBackDismissal(task: PaymentHandBackTask, context: HandBackDisputeContext): JournalHandBackDismissal {
  if (!isJournalHandBackTask(task)) return notThisRules;
  if (isDismissibleCheckPart(task)) return { ...notThisRules, withdraws: true };
  const disputes = disputesOnTaskPayment(task, context.disputes);
  if (!isDisputeLossHandBack(task) || disputes.length === 0) return { ...notThisRules, asksReason: true };
  const disputed = disputedHandBackDismissal(task, context, disputes);
  // ALP-1230: which refund a credit note was for has nothing to do with the dispute, so that answer is still taken.
  return disputed.refusal !== null && disputed.unappliedLostCents === 0 && task.amountCents !== null && carriesHeldCheck(task)
    ? { ...disputed, asksReason: true, onlyAnswersHeldCheck: true }
    : disputed;
}

/** `journalHandBackDismissal` for a hand-back with a dispute on its payment: the loss rules alone. */
function disputedHandBackDismissal(task: PaymentHandBackTask, context: HandBackDisputeContext, disputes: HandBackDisputes): JournalHandBackDismissal {
  const refused = (refusal: string, reductionRefusal: string = NOT_A_DISPUTED_HAND_BACK_REDUCTION_REFUSAL) => ({ ...notThisRules, refusal, reductionRefusal });
  if (task.amountCents === null) return refused(HAND_BACK_DISMISS_NO_AMOUNT);
  const lost = disputes.filter((dispute) => disputeIsLost(dispute.status));
  // Counted before the open check (#4516 review): a dispute lost on one charge beside one still open on another.
  const share = disputeLossAvailableToTask(task, context);
  const open = disputes.find((dispute) => disputeHoldsCapture(dispute.status) && !disputeIsLost(dispute.status));
  if (open) {
    return { ...refused(disputedHandBackDismissRefusal(open.status), disputedHandBackReductionRefusal(open.status)),
      unappliedLostCents: share, markPaidRefusal: share > 0 ? DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE : null };
  }
  if (share >= task.amountCents) {
    return { ...notThisRules, withdraws: true, disputeLost: true, reductionRefusal: DISPUTED_HAND_BACK_FULLY_LOST_REDUCTION_REFUSAL,
      unappliedLostCents: share, markPaidRefusal: DISPUTED_HAND_BACK_LOST_NOT_PAYABLE };
  }
  if (share > 0) {
    return { ...refused(DISPUTED_HAND_BACK_PARTLY_LOST_REFUSAL), reductionRefusal: null, unappliedLostCents: share,
      markPaidRefusal: DISPUTED_HAND_BACK_REDUCE_BEFORE_PAYING, reduction: { cents: share, lostDisputeIds: lost.map((dispute) => dispute.stripeDisputeId) } };
  }
  if (lost.length === 0) return refused(disputedHandBackDismissRefusal(disputes[0]!.status), disputedHandBackReductionRefusal(disputes[0]!.status));
  // Lost, but nothing left for this task: its own reductions took it, or an older refund on the payment takes it.
  return lossAppliedByTask(task) > 0 ? refused(DISPUTED_HAND_BACK_REDUCED_REFUSAL, DISPUTED_HAND_BACK_NOTHING_TO_REDUCE)
    : refused(DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND, DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND_REDUCTION);
}

/**
 * THE FOUR-WAY DISMISS RULE (#5355, `INV-PAY-175`, `INV-SSOT`): the reasons a real bank or cash hand-back's Dismiss
 * offers (`asksReason`), in the dialog's order; none for any other task. The queue payload and the doors both ask it.
 * - "Paid another way" and "not now", always.
 * - "The member declined, so the club keeps it": on any such hand-back with an amount to keep (a cancellation's own,
 *   a card shortfall's bank part, and an approved appeal's bank part, which it cancels: owner decision, 26 Dec 2026,
 *   #5740) except a refund an edit of a live booking owes (owner decision, 14 Nov 2026, Q3), one the app held for it
 *   included (ALP-1230): `clubKeepsExclusion`.
 * - "Raised in error": not on an edit's refund once its booking is cancelled, which the cancellation counted as going
 *   back (`INV-PAY-117`; the door's own after-cancel refusal says so), except one that carries a check (ALP-1230,
 *   `INV-PAY-196`): there it says the money had already gone back, and counts it.
 * - "The money never arrived": only on a late bank transfer's hand-back (`INV-PAY-188`), whose receipt it sets to 0.
 */
export function handBackDismissReasons(task: PaymentHandBackTask, context: HandBackDisputeContext, bookingCancelled: boolean): HandBackDismissReason[] {
  return dismissReasonsOf(task, journalHandBackDismissal(task, context), bookingCancelled);
}

/**
 * ALP-1061 review (F2): whether this task's Dismiss offers "raised in error" now, read off the same rule over the
 * decision a door already holds, so a refusal names that way out only where the dialog offers it.
 */
export function dismissOffersRaisedInError(task: HandBackFacts & { amountCents: number | null }, dismissal: JournalHandBackDismissal, bookingCancelled: boolean): boolean {
  return dismissReasonsOf(task, dismissal, bookingCancelled).includes("raised-in-error");
}

/** The same rule over a dismissal already decided (`decideJournalHandBackDismissal`), as the doors hold it. */
function dismissReasonsOf(task: HandBackFacts & { amountCents: number | null }, dismissal: JournalHandBackDismissal, bookingCancelled: boolean): HandBackDismissReason[] {
  if (!dismissal.asksReason) return [];
  if (dismissal.onlyAnswersHeldCheck) return ["raised-in-error"];
  return HAND_BACK_DISMISS_REASONS.filter((reason) => {
    if (reason === "club-keeps") return clubKeepsExclusion(task, bookingCancelled) === null;
    if (reason === "raised-in-error") return !(isEditRefundHandBackTask(task) && bookingCancelled) || carriesHeldCheck(task);
    if (reason === "never-arrived") return isLateCashHandBack(task);
    return true;
  });
}

/**
 * Why "the club keeps it" is not offered on a task, or null where it is: the one rule the dialog's list and the door's
 * refusal both read (`INV-SSOT`, review LOW 4), each exclusion with its own message (`HAND_BACK_CLUB_KEEPS_NOT_OFFERED`).
 */
function clubKeepsExclusion(task: HandBackFacts & { amountCents: number | null }, bookingCancelled: boolean): ClubKeepsExclusion | null {
  if (isEditRefundHandBackTask(task) || (!bookingCancelled && isRefundRequestHandBackTask(task) && !isAppealHandBackTask(task))) return "edit";
  // Defensive: no such task asks a reason today (neither is a journal hand-back), so nothing reaches this line.
  if (isNonCancellationHandBackTask(task) && !isRefundRequestHandBackTask(task)) return "other-refund";
  return (task.amountCents ?? 0) > 0 ? null : "no-amount";
}

/** The disputes on the task's booking, and every task on its payment when one is disputed: what the rule reads. */
export async function readHandBackDisputeContext(tx: Prisma.TransactionClient, task: { bookingId: string; paymentId: string | null }): Promise<HandBackDisputeContext> {
  const disputes = (await readDisputesByBookingId(tx, [task.bookingId])).get(task.bookingId) ?? [];
  const onPayment = disputesOnTaskPayment(task, disputes).length > 0;
  return { disputes, paymentTasks: onPayment && task.paymentId !== null ? await readPaymentHandBackTasks(tx, [task.paymentId]) : [] };
}

/**
 * The rule, asked by the dismissal door and the reduction door under their claim's locks, and by a completion,
 * which it refuses while this task may take lost cents (it would pay the lost part again). `lock(1)` and the booking
 * row are held; every door that applies lost cents (dismissal, reduction) holds `lock(1)`, so two officers on two
 * tasks of one payment are serialised and the second re-reads what the first applied. A dismissal or reduction of a
 * dispute-loss hand-back (and a cancellation's own, as before) then takes its Payment row (completion's order; the
 * withdrawal re-takes it, waiting on nothing) and only then re-reads the booking's disputes and the payment's tasks,
 * never trusting a read made before the locks. The dispute writer takes none of these locks, so the decision answers
 * the disputes as recorded at that read: one that reads open, won or short refuses, writing nothing. A dispute never
 * reopens to open (`INV-PAY-154`); Stripe calls lost final but allows a rare "late win", which this decision cannot
 * foresee (a stated limit in `docs/guides/payments.md`). Others read no disputes.
 */
export async function decideJournalHandBackDismissal(tx: Prisma.TransactionClient,
  task: PaymentHandBackTask & { bookingId: string },
  resolution: "completed" | "dismissed"): Promise<JournalHandBackDismissal> {
  if (!isJournalHandBackTask(task)) return notThisRules;
  const readContext = () => readHandBackDisputeContext(tx, task);
  if (resolution === "completed") {
    // #4516 review: Mark paid would pay again what the cardholder already has back. Read without the Payment row,
    // which a completion takes later (a cancellation's after its member-credit lock, `lockCancellationHandBackBeforeClaim`,
    // INV-LOCK-002; an edit's with its allocation); `lock(1)` already excludes every door that applies lost cents.
    // #5355: whether its Dismiss asks why, for "paid another way" (`withDismissReason`).
    const dismissal = journalHandBackDismissal(task, isDisputeLossHandBack(task) ? await readContext() : NO_HAND_BACK_DISPUTES);
    return { ...notThisRules, refusal: dismissal.markPaidRefusal, asksReason: dismissal.asksReason && !dismissal.onlyAnswersHeldCheck };
  }
  // #5355: every journal hand-back's dismissal takes its Payment row here, before the claim (completion's order).
  if (task.paymentId !== null) await lockPaymentForRefundedTotal(tx, task.paymentId);
  return journalHandBackDismissal(task, isDisputeLossHandBack(task) ? await readContext() : NO_HAND_BACK_DISPUTES);
}

/**
 * #5355 (`INV-PAY-175`): the officer's reason, checked against that decision under the same locks. A bank or cash
 * hand-back (`asksReason`) is dismissed only with a reason that records something: "the member declined, so the club
 * keeps it" or "the money never arrived" where `dismissReasonsOf` offers it, or "raised in error". A declined appeal's
 * bank part withdraws its debt and is never closed out (#5740, owner decision, 26 Dec 2026). "Paid another way" is its
 * completion, and "not now" never reaches a claim (`manual-refund-task-dismiss-reason.ts`). A reason on any other task, or a missing
 * one here, is refused (400) before the claim. "Raised in error" on a cancelled booking's edit refund falls to the
 * door's own after-cancel refusal (`INV-PAY-117`), which `dismissReasonsOf` mirrors.
 */
export function withDismissReason(task: HandBackFacts & { amountCents: number | null; booking: { status: string } }, dismissal: JournalHandBackDismissal,
  resolution: "completed" | "dismissed", reason: HandBackDismissReason | null): JournalHandBackDismissal {
  if (resolution === "completed") {
    if (reason !== null && (reason !== "paid-another-way" || !dismissal.asksReason)) throw new ManualBookingPaymentError(HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, 400);
    return dismissal;
  }
  if (!dismissal.asksReason) {
    if (reason !== null) throw new ManualBookingPaymentError(HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, 400);
    return dismissal;
  }
  if (dismissal.onlyAnswersHeldCheck) {
    // Still refused, with the dispute's own reason, unless it is that answer.
    return reason === "raised-in-error" ? { ...dismissal, refusal: null, withdraws: true, answersHeldCheck: true, outcome: DISMISSAL_OUTCOME_OF_REASON[reason] } : dismissal;
  }
  if (reason === null || reason === "paid-another-way" || reason === "not-now") throw new ManualBookingPaymentError(HAND_BACK_DISMISS_REASON_REQUIRED, 400);
  if (reason === "never-arrived" && !isLateCashHandBack(task)) throw new ManualBookingPaymentError(HAND_BACK_NEVER_ARRIVED_NOT_LATE_CASH, 400);
  const exclusion = reason === "club-keeps" ? clubKeepsExclusion(task, task.booking.status === "CANCELLED") : null;
  if (exclusion) return { ...dismissal, refusal: HAND_BACK_CLUB_KEEPS_NOT_OFFERED[exclusion] };
  const declinedAppeal = reason === "club-keeps" && isAppealHandBackTask(task);
  return { ...dismissal, withdraws: reason !== "club-keeps" || declinedAppeal, declinedAppeal, answersHeldCheck: reason === "raised-in-error" && carriesHeldCheck(task), outcome: DISMISSAL_OUTCOME_OF_REASON[reason] };
}

/** #5355: what each reason that closes a task as DISMISSED writes in its `dismissalOutcome`. */
const DISMISSAL_OUTCOME_OF_REASON: Readonly<Record<HandBackDismissalReason, ManualRefundTaskDismissalOutcome>> = {
  "club-keeps": "CLUB_KEEPS",
  "raised-in-error": "RAISED_IN_ERROR",
  // Told apart by `neverArrivedReceiptCents`, which the same claim writes; an older server reads it as raised in error.
  "never-arrived": "RAISED_IN_ERROR",
};

/** Whether the completion takes `lock(1)` and the booking row first: a late-capture approval or a hand-back the journal holds a debt for. */
export function takesHandBackJournalLocksFirst(head: HandBackFacts & { lateCaptureApprovalIntentId: string | null }): boolean {
  return head.lateCaptureApprovalIntentId != null || postsHandBackDebt(head);
}

/**
 * A cancellation hand-back's completion takes its Payment row before the claim, after `lock(1)`, the booking row and
 * its member-credit lock. (Its dismissal took the same row in `decideJournalHandBackDismissal`.) An edit or appeal
 * hand-back already holds `lock(1)` and the booking row; its Payment row stays with the allocation after the claim.
 */
export async function lockCancellationHandBackBeforeClaim(tx: Prisma.TransactionClient, input: {
  task: HandBackFacts & { paymentId: string | null };
  route: EditReviewSettlementRoute | null;
  ownerMemberId: () => string | null;
}): Promise<void> {
  const { task, route } = input;
  if (route?.kind !== "local-allocation" || !isJournalHandBackTask(task) || isNonCancellationHandBackTask(task)) return;
  if ("creditBackCents" in route && route.creditBackCents > 0) {
    await lockMemberCreditLedger(requireMemberCreditRecipient(input.ownerMemberId()), tx);
  }
  await lockPaymentForRefundedTotal(tx, route.paymentId);
}

/**
 * What an allowed dismissal of a journal hand-back records in the journal. With the claim, so a lost claim posts
 * nothing; a journal refusal rolls the dismissal back. Every other dismissal posts nothing.
 * - A part to check, or a disputed card payment's hand-back once its dispute is lost: the member already has that
 *   money another way, so the debt the raise posted is withdrawn exactly, as the 14 Nov 2026 decisions treat a refund
 *   debt raised for money that already went back ("raised in error or a duplicate": cancelled exactly). Raised then
 *   dismissed, the journal is left as it was before the raise.
 * - #5355 "raised in error" (`RAISED_IN_ERROR`), and ALP-1136 "the money never arrived": the same exact withdrawal,
 *   under the same key. What the latter does to the receipt is `late-cash-never-arrived.ts`'s.
 * - #5355 "the member declined, so the club keeps it" (`CLUB_KEEPS`): the debt is closed out to booking revenue
 *   (`postHandBackCloseOut`), at the task's amount; refused (409, rolling the claim back) when the open debt differs.
 * - #5740 the same answer on an approved appeal's bank part (`declinedAppeal`): its goodwill and its debt are
 *   reversed together, whole, so nothing reaches revenue and nothing is owed. No `part` is named, because a partial
 *   withdrawal can leave the goodwill standing; a debt already paid in part is refused (409) instead.
 * - ALP-1230 (`INV-PAY-196`) "raised in error" on a task to check first: the same withdrawal, then its credit note is
 *   counted as a second refund and anything still owed goes back on the list, which is the answer returned.
 */
export async function recordHandBackDismissal(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: { id: string; bookingId: string; paymentId: string | null; amountCents: number | null; raisedAmountCents: number | null };
  /** Called with a completion's claim too, which withdraws nothing. */
  resolution: "completed" | "dismissed";
  dismissal: Pick<JournalHandBackDismissal, "withdraws" | "declinedAppeal" | "outcome" | "disputeLost"> & { answersHeldCheck?: boolean };
  neverArrived: boolean;
  actingMemberId: string;
}): Promise<{ stillOwedCents: number } | null> {
  await withdrawDismissedDebt(tx, journal, input);
  // ALP-1230: lost dispute cents this task already took off are not owed again by the task for the rest.
  if (input.dismissal.answersHeldCheck) return answerCheckedTaskAsSecondRefund(tx, journal, { ...input, lossTakenCents: Math.max(0, handBackRaisedCents(input.task) - (input.task.amountCents ?? 0)) });
  // ALP-1230 (`INV-PAY-196`): a credit note set against this refund is now one of its own.
  if (input.resolution === "dismissed" && input.task.paymentId !== null) await countNotesOfDismissedHandBack(tx, { bookingId: input.task.bookingId, paymentId: input.task.paymentId });
  return null;
}

async function withdrawDismissedDebt(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: Parameters<typeof recordHandBackDismissal>[2]): Promise<void> {
  const { task, dismissal } = input;
  if (dismissal.outcome === "CLUB_KEEPS" && !dismissal.declinedAppeal) {
    const kept = await postHandBackCloseOut(tx, journal, { bookingId: task.bookingId, taskId: task.id, paymentId: task.paymentId, amountCents: task.amountCents ?? 0,
      actorMemberId: input.actingMemberId });
    if (kept === "debt-differs") throw new ManualBookingPaymentError(HAND_BACK_CLUB_KEEPS_DEBT_DIFFERS, 409);
    return;
  }
  if (!dismissal.withdraws) return;
  const withdrawal = { bookingId: task.bookingId, scope: "hand-back", id: task.id, actorMemberId: input.actingMemberId, senderKeyPrefix: `hand-back-dismiss:${task.id}` } as const;
  if (dismissal.declinedAppeal) {
    try {
      await withdrawRefundObligation(tx, journal, { ...withdrawal, reason: "Approved appeal's refund cancelled: the member declined it" });
    } catch (error) {
      if (!(error instanceof MemberMoneyPlanError)) throw error;
      logger.error({ err: error, taskId: task.id, bookingId: task.bookingId, problems: error.problems }, "A declined appeal's refund was not cancelled: the member-money journal refused to withdraw its debt (#5740)");
      throw new ManualBookingPaymentError(APPEAL_DECLINED_DEBT_DIFFERS, 409);
    }
    return;
  }
  await withdrawRefundObligation(tx, journal, {
    ...withdrawal,
    reason: input.neverArrived
      ? "Late bank transfer's hand-back dismissed: the money never arrived, so nothing is owed back"
      : dismissal.outcome === "RAISED_IN_ERROR"
      ? "Hand-back dismissed as raised in error: a duplicate, or a refund recorded elsewhere"
      : dismissal.disputeLost
        ? "Disputed card payment's hand-back dismissed: the dispute was lost, so the cardholder already has the money"
        : "Card refund shortfall part to check dismissed: the officer confirmed the member already has it",
    // A debt a lost dispute already reduced is no longer whole: its open rest is withdrawn instead of a reversal.
    part: { eventKey: memberMoneyEventKeys.handBackRestWithdrawn(task.id), amountCents: "open", debtorRead: "booking-row" },
  });
}

/**
 * #5005 child D (owner decision O1): a cancelled imported booking's hand-back given as account credit
 * (`giveImportedRefundAsCredit`). No bank refund will be paid, so the debt the cancel's raise posted is withdrawn
 * exactly, as an allowed dismissal's is; `createCancellationCredit` has already posted the credit itself (R09), or
 * left it for M9 where that door skips it. After the completion's claim and under its locks, so a lost claim leaves the debt; a
 * journal refusal rolls the credit back.
 */
export async function withdrawCreditedHandBackDebt(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: { id: string; bookingId: string };
  actingMemberId: string;
}): Promise<void> {
  const { task } = input;
  await withdrawRefundObligation(tx, journal, {
    bookingId: task.bookingId, scope: "hand-back", id: task.id, actorMemberId: input.actingMemberId,
    reason: "Imported booking's cancellation refund given as account credit: no bank refund is owed",
    senderKeyPrefix: `hand-back-credit:${task.id}`,
  });
}

/**
 * A disputed card payment's hand-back reduced by lost disputes covering part of it (owner decision, 15 Nov 2026,
 * comment 6893252570): exactly those cents of its refund debt withdrawn, through the same shared withdrawal, under
 * the reduction's own key. After the amount-guarded claim, so a lost claim writes nothing.
 */
export async function withdrawReducedHandBackDebt(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: { id: string; bookingId: string };
  reduction: NonNullable<JournalHandBackDismissal["reduction"]>;
  actingMemberId: string;
}): Promise<boolean> {
  const { task, reduction } = input;
  return withdrawRefundObligation(tx, journal, {
    bookingId: task.bookingId, scope: "hand-back", id: task.id, actorMemberId: input.actingMemberId,
    reason: "Disputed card payment's hand-back reduced: a dispute lost for part of it, so the cardholder already has that part",
    senderKeyPrefix: `hand-back-reduce:${task.id}`,
    part: { eventKey: memberMoneyEventKeys.handBackReduced(task.id, reduction.lostDisputeIds), amountCents: reduction.cents, debtorRead: "booking-row" },
  });
}

/**
 * #5197: a dispute-loss hand-back put back on the queue, by a late win (Stripe reports a lost dispute won) or by an
 * officer, owes the member again: its refund debt is posted again exactly as its dismissal withdrew it
 * (`restoreHandBackObligation`), so the journal owes what the reopened task does. #5480: every journal hand-back
 * an officer reopens, not only a dispute-loss one: a card shortfall's part to check, whose dismissal withdrew its
 * debt (owner decision, 15 Nov 2026), owes it again too. The restore reads the debt's own trace, so a dismissal
 * that withdrew nothing (one made before #4516, or on a booking whose R01 is not in the journal) posts nothing. An
 * approved appeal's debt, which "raised in error" and (#5740) the member declining it withdraw, posts again with the
 * legs its reversed R05 carried (its concession against goodwill), never decided again from the task. With the reopen's status claim
 * and under its locks (`lock(1)`, the booking row, then any Payment row), as the dismissal took them. A task the
 * journal holds no hand-back debt for posts nothing, as before. #5355: a hand-back the club kept because the member
 * declined it (`CLUB_KEEPS`) has its close-out reversed first (`reverseHandBackCloseOut`), which leaves its R05 live
 * and open again, so the restore then finds nothing withdrawn and posts nothing more; one dismissed as raised in error,
 * and a declined appeal's (which has no close-out to reverse), had its R05 withdrawn like any other dismissal, and is
 * restored the same way.
 *
 * ALP-907 (owner decision, 18 Dec 2026, `INV-PAY-118`): `reopenedForLess` is an officer's reopen of a cancellation's
 * own hand-back for the smaller amount its payment still has free. `task` is the task as dismissed. A debt its
 * dismissal reversed whole is posted again at the smaller amount; one the restore leaves live (a kept hand-back's, or
 * a reduced one's restored rest) is lowered to it (`lowerReopenedHandBackObligation`), so the journal owes what the
 * reopened task does and no more.
 */
export async function restoreReopenedHandBackDebt(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: HandBackFacts & { id: string; bookingId: string; amountCents: number | null; dismissalOutcome: ManualRefundTaskDismissalOutcome | null };
  origin: "OFFICER" | "STRIPE";
  actorMemberId: string | null;
  reopenedForLess?: { amountCents: number; actorMemberId: string } | null;
}): Promise<void> {
  const { task, reopenedForLess } = input;
  if (!isJournalHandBackTask(task) || task.amountCents === null) return;
  if (task.dismissalOutcome === "CLUB_KEEPS") await reverseHandBackCloseOut(tx, journal, { bookingId: task.bookingId, taskId: task.id, actorMemberId: input.actorMemberId });
  const restored = await restoreHandBackObligation(tx, journal, {
    bookingId: task.bookingId, taskId: task.id, amountCents: reopenedForLess?.amountCents ?? task.amountCents, origin: input.origin, actorMemberId: input.actorMemberId,
    reason: input.origin === "STRIPE"
      ? "Disputed card payment's hand-back reopened: Stripe reports the lost dispute won, so the club owes the member again"
      : isDisputeLossHandBack(task)
        ? "Disputed card payment's hand-back put back on the queue by an officer: the refund is owed again"
        : "Hand-back put back on the queue by an officer: the refund is owed again",
  });
  if (!reopenedForLess || restored === "reposted") return;
  await lowerReopenedHandBackObligation(tx, journal, { bookingId: task.bookingId, taskId: task.id, ...reopenedForLess,
    reason: "Hand-back put back on the queue for less: only that much of its payment's cash is still free" });
}

/**
 * A hand-back paid by bank or cash, and an edit review closed by hand (its R05, then the payment). Funded only
 * from the receipts the allocation just consumed. A journal refusal rolls the completion back.
 *
 * #5480: both bank-transfer routes (`isBankTransferHandBackRoute`). A joiner's hand-back paid to the group organiser
 * onto the child's payment mirror (`group-settlement-mirror`, #3949) pays its debt too: by bank, always. The mirror has
 * no transaction for an allocation to consume, so it is funded from the joiner's share of the receipt of the
 * organiser's one payment (#4518). Without it the debt the raise
 * posted stayed open on a closed task (`HAND_BACK_OBLIGATION_DRIFT`). Idempotent through `postHandBackPayment`'s key.
 *
 * M6b (#4518, `INV-MONEY-058`): a group organiser's hand-back pays each joiner's debt instead (`postGroupHandBackShares`).
 */
export async function postHandBackCompletion(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: HandBackFacts & { id: string; bookingId: string; paymentId: string | null; amountCents: number | null; reviewContext: Prisma.JsonValue };
  route: EditReviewSettlementRoute | null;
  settled: boolean;
  inCash: boolean;
  fundingTransactionIds: readonly string[];
  actingMemberId: string;
}): Promise<void> {
  const { task, route } = input;
  if (input.settled && isGroupOrganiserHandBackTask(task)) return postGroupHandBackShares(tx, journal, { task, actingMemberId: input.actingMemberId });
  if (!input.settled || !isBankTransferHandBackRoute(route) || route.refundCents <= 0 || task.paymentId === null) return;
  const review = task.kind === ManualRefundTaskKind.EDIT_FINANCIAL_REVIEW;
  if (!review && !postsHandBackDebt(task)) return;
  if (review) {
    await postRefundObligation(tx, journal, { bookingId: task.bookingId, scope: "review", id: task.id, amountCents: route.refundCents,
      origin: "OFFICER", actorMemberId: input.actingMemberId, debtorRead: "booking-row", reason: "Refund owed, paid back by hand" });
  }
  await postHandBackPayment(tx, journal, { bookingId: task.bookingId, taskId: task.id, cents: route.refundCents,
    account: input.inCash && route.kind === "local-allocation" ? "CASH" : "BANK", fundingTransactionIds: input.fundingTransactionIds,
    groupSettlementId: route.kind === "group-settlement-mirror" ? await groupSettlementIdOfChild(tx, task.bookingId) : null,
    actorMemberId: input.actingMemberId, debtorRead: "booking-row" });
}

/**
 * M6b (#4518, R14): the club repaid the group's organiser in one bank transfer, which pays every joiner's share the
 * task holds (R05, `recordGroupOrganiserHandBackShare`), each on the joiner's own booking and funded from its share of
 * the receipt. The completion holds `lock(1)`, under which shares are added, and confirmed the task's total
 * (`groupOrganiserHandBackRefusal`), so the shares are the ones the officer paid. Every booking row is taken first, in
 * id order, then each Payment row as its share posts (`INV-LOCK-002`). Shares that do not add up to the task's amount
 * cannot say whose money went back, so nothing posts and the census names the task (`GROUP_HAND_BACK_SHARES_DRIFT`).
 */
async function postGroupHandBackShares(tx: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: { id: string; amountCents: number | null; reviewContext: Prisma.JsonValue };
  actingMemberId: string;
}): Promise<void> {
  const { task } = input;
  const held = readGroupOrganiserHandBackShares(task.reviewContext);
  const shares = [...(held?.shares ?? [])].sort((a, b) => compareOrdinal(a.bookingId, b.bookingId));
  if (!held || shares.reduce((sum, share) => sum + share.cents, 0) !== task.amountCents) {
    logger.error({ manualRefundTaskId: task.id, amountCents: task.amountCents, shares: shares.length },
      "A group organiser's hand-back was paid, but its joiners' shares do not add up to it, so the journal records none of them (#4518)");
    return;
  }
  for (const share of shares) await lockBookingRowForOwnerRead(tx, share.bookingId);
  for (const share of shares) {
    await postHandBackPayment(tx, journal, { bookingId: share.bookingId, taskId: groupHandBackShareId(task.id, share.bookingId), cents: share.cents,
      account: "BANK", fundingTransactionIds: [], allocation: share.funding,
      groupSettlementId: share.funding ? null : held.settlementId, actorMemberId: input.actingMemberId, debtorRead: "booking-row" });
  }
}
