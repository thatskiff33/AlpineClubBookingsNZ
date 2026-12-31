import "server-only";

import { BookingEventType, BookingStatus, ManualRefundTaskDismissalOutcome, ManualRefundTaskKind, ManualRefundTaskStatus, Prisma } from "@prisma/client";

import { writeAlertMarker } from "@/lib/alert-cooldown";
import { bookingOwner } from "@/lib/booking-owner";
import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { refundAppealApprovalCeiling, editHandBackCashCeiling } from "@/lib/edit-refund-hand-back";
import {
  isEditRefundHandBackTask,
  isNonCancellationHandBackTask,
  isRefundRequestHandBackTask,
} from "@/lib/manual-refund-task-settlement-rules";
import { isDisputeLossHandBack, recordHandBackDismissal, restoreReopenedHandBackDebt } from "@/lib/manual-refund-task-hand-back-journal";
import { newerLateCashTaskMayHoldMoneyOf, putNeverArrivedReceiptBack, refuseIfNewerLateCashTask } from "@/lib/late-cash-never-arrived";
import { queueNeverArrivedReread, rereadInvoiceOfNeverArrivedTask, type QueuedReread } from "@/lib/late-cash-reread";
import { isCancellationOwnHandBack, isJournalHandBackTask } from "@/lib/manual-refund-task-hand-back-population";
import { lockBookingRowForOwnerRead } from "@/lib/booking-row-lock";
import { resolveBookingDoorClock, type BookingJournalContext } from "@/lib/member-money/doors";
import { readDisputesByBookingId } from "@/lib/stripe-dispute-hold";
import { stripeDisputeLateWinReopenKey } from "@/lib/stripe-dispute-keys";
import { readBookingStatusAtDismissal, receiptPutBackMetadata, recordManualRefundTaskClosureAudit } from "@/lib/manual-refund-task-audit";
import { loweredMetadata, recordManualRefundTaskReopenAudit } from "@/lib/manual-refund-task-reopen-audit";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { lockPaymentForRefundedTotal } from "@/lib/payment-transactions";
import { isBankRefundVoidFollowUpTask } from "@/lib/bank-refund-void-follow-up-key";
import { bankTransferRefundPayee } from "@/lib/group-organiser-paid";
import { type NeverArrivedReread, REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE, withNeverArrivedReread } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { bankRefundVoidFollowUpReopenAfterCancelMessage, editRefundHandBackReopenAfterCancelMessage } from "@/lib/manual-refund-task-copy";
import {
  MANUAL_PAYMENT_NOTE_MAX,
  normaliseManualPaymentNote,
} from "@/lib/manual-subscription-payment";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON } from "@/lib/cancel-card-refund-event-reason";
import { NOT_A_SETTLEMENT_MARKER_WHERE } from "@/lib/manual-settlement-reversal-event";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { setTransactionLockTimeout } from "@/lib/member-merge-booking-lock";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { ReopenCountedByCancellationError } from "@/lib/reopen-counted-by-cancellation-error";
import { setNotesAgainstReopenedHandBack } from "@/lib/xero-inbound/uncounted-note-refunds";
import { recountUnprovenPayments } from "@/lib/xero-payment-first-completion";
import { CLEARED_FOUR_WAY_STATE, CLEARED_SET_ASIDE, hasUnfinishedReopen, UnfinishedReopenError } from "@/lib/manual-refund-task-four-way-state";

/**
 * #3498 (owner decision D2, epic #2797): put a DISMISSED money task back in the
 * queue.
 *
 * ## The failure this exists for
 *
 * Every closure of a `ManualRefundTask` was terminal, the queue only ever read
 * `status: "OPEN"`, and the unique `occurrenceKey` meant the occurrence could
 * never be raised again. So a wrong dismissal was silent, permanent and
 * invisible to every later reader: no banner, no queue row, no correction to the
 * booking's stored total. Measured on the live deployment on 17 September 2026,
 * an officer working a seven-item fan-out for one edit stopped one row short of
 * dismissing the row carrying a real $140.00 adjustment. #3498 removes the
 * fan-out that made that likely; this removes the part that made it
 * unrecoverable.
 *
 * ## DISMISSED ONLY, and COMPLETED stays terminal
 *
 * A dismissal is a DECISION - "reviewed, and this system moved no money for that
 * occurrence" - and a decision can be wrong. A completion is a MOVEMENT: the
 * money has gone, down one of three settlement routes.
 *
 * ONE of those routes has an anchor that enforces exactly-once against a REPLAY
 * OF THE SAME TASK: `MemberCredit.sourceBookingModificationId` is `@unique`, so a
 * second account-credit settlement of the same edit is refused by the database.
 * The Stripe refund's idempotency key is NOT a second instance of that and must
 * not be read as one - it is TASK-scoped
 * (`buildEditFinancialReviewRefundStripeKeyPrefix(taskId)`), deliberately, because
 * one edit can raise two review tasks and a modification-scoped prefix would make
 * Stripe answer the second with the first's refund
 * (`edit-financial-review-settlement.ts` argues it in full). Reopening a
 * COMPLETED task would reuse that task's own id, so the key would match and
 * Stripe would replay - which is not protection, it is a member told their money
 * came back twice when it left once.
 *
 * Either way the refusal would arrive AFTER an officer had priced it a second
 * time, in front of a screen that had invited them to. So reopening a completion
 * is refused here, by status, before anything is claimed.
 *
 * ## AND ONLY A PERSON'S DISMISSAL
 *
 * `completedByMemberId` is NULL on a machine-written closure, and one population
 * of those is real and dangerous: `automaticallyRefundedManualRefundTaskFilter`
 * finds rows the Stripe webhook dismissed BECAUSE IT HAD ALREADY REFUNDED the
 * capture. Those are a record of money that moved, wearing a DISMISSED status.
 * Putting one back in the hand-settle queue would invite a second refund of a
 * capture Stripe has already returned. So the rule is the narrow one owner
 * decision D2 actually asks for: an officer may undo an officer's decision.
 *
 * ## What it deliberately does NOT do
 *
 * It takes and pays no money, writes no allocation, sends no email, calls no
 * provider in its transaction, and does not re-price the booking. What it does undo is the
 * dismissal's own record: a withdrawn debt is restored and a "club keeps" close-out reversed (#5355,
 * `restoreReopenedHandBackDebt`), and a receipt set to 0 holds its cents again (ALP-1136, `INV-PAY-188`). A cancellation's own hand-back whose payment
 * has less cash still free than it was dismissed at goes back for that smaller amount (ALP-907, `reopenForLess`); no
 * other reopen changes an amount. The closure's own `note` is left exactly as
 * the dismissing officer wrote it - it is their record of why, and overwriting
 * it with the reopen's reason would destroy the thing being questioned. The
 * reopen's reason goes in the audit entry, which is where "who undid what, and
 * why" belongs.
 *
 * ## IT TAKES `pg_advisory_xact_lock(1)`, AND THE CLOSURE PATH'S REASONS FOR NOT
 * TAKING ONE DO NOT TRANSFER
 *
 * `resolveManualRefundTask` holds no advisory key ACROSS ITS PROVIDER CALL, and
 * that is deliberate: holding the global key across a Stripe round trip is what
 * the bounded-exception rule in `docs/CONCURRENCY_AND_LOCKING.md` forbids (the
 * closures that do take `lock(1)` take it inside their transaction only,
 * released before any call: `holdsGlobalLock` there). Reopening makes NO PROVIDER
 * CALL under the key (ALP-1136 reads an invoice only after the commit), so that exception has nothing to apply to.
 *
 * The global key is still taken first. A reopen puts a settled money question
 * back on the queue (and, for a journal hand-back, restores its debt, and a never-arrived one's receipt, ALP-1136), so
 * it joins the settlement cohort that cancel, capture and refund serialise on.
 * It used to have a second reason: a reopened edit review re-armed the
 * pending-review fence against edits in flight. Edit reviews can no longer be
 * reopened (#4343) and the fence is gone (#4344 wave C2), so only the first
 * remains. One tier, taken first, composing with nothing - `INV-LOCK-002`'s
 * global -> lodge -> member order is satisfied trivially.
 *
 * The status-fenced `updateMany` stays, and still carries the two-officers case:
 * the lock serialises them, and the status guard is what tells the loser the
 * row moved rather than writing over the winner.
 *
 * ## What reopening SETS IN MOTION, which is nothing sudden
 *
 * The row becomes OPEN, so it is back on the finance queue. That follows from
 * the status and is not written here.
 */
export const REOPEN_NOTE_REQUIRED_MESSAGE =
  "Say why this is being put back on the queue — a note is required.";

export const REOPEN_ONLY_DISMISSED_MESSAGE =
  "Only a closure that was dismissed can be put back on the queue. This one was completed, which means the money has already moved — raise the correction against the booking instead.";

export const REOPEN_ONLY_OFFICER_DISMISSAL_MESSAGE =
  "This item was closed automatically because the payment had already been refunded, so it is a record rather than a decision and cannot be put back on the queue.";

export const REOPEN_ALREADY_OPEN_MESSAGE =
  "This item is already on the queue.";

/**
 * #3827 (`INV-PAY-117`): an edit refund hand-back promises cash back. Once it
 * is dismissed that cash is refundable again, and a later edit or cancellation
 * may already have promised or returned it, so putting the task back could
 * promise more than the club took.
 */
export const REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE =
  "This refund can no longer be put back on the queue: since it was dismissed, the money it would return has been refunded or promised back another way. Check the booking's payments before raising anything further.";

/** ALP-907 (`INV-PAY-137`): the same refusal on a booking whose bank transfer refund goes to the group organiser. */
export const REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE =
  "This refund can no longer be put back on the queue: since it was dismissed, the money it would return to the group organiser has been refunded or promised back another way. Check the group booking's payments before raising anything further.";

/** The reopen's cash refusal, naming the organiser where the refund would go to them (`bankTransferRefundPayee`). */
function reopenExceedsCashMessage(booking: Parameters<typeof bankTransferRefundPayee>[0]): string {
  return bankTransferRefundPayee(booking) === "organiser" ? REOPEN_EXCEEDS_CASH_ORGANISER_MESSAGE : REOPEN_EDIT_REFUND_EXCEEDS_CASH_MESSAGE;
}

/**
 * ALP-907 (owner decision, 18 Dec 2026; `INV-PAY-118`): a late win never changes an amount by itself. Where only part
 * of a cancellation's own hand-back is still free on its payment the app leaves it, and the alert says an officer's
 * reopen puts it back for that part.
 */
export const LATE_WIN_REOPEN_PART_FREE_MESSAGE =
  "Only part of the money it would return is still free on its payment, so the app left it for an officer: putting it back on the queue by hand reopens it for that smaller amount.";

export const REOPEN_RACED_MESSAGE =
  "This item changed while you were putting it back — refresh and try again.";

/**
 * #4343: edit reviews are retired. Reopening one would put a retired money
 * question back on the finance queue. Officer-dismissed and
 * machine-dismissed rows are both refused, before the status claim.
 */
export const REOPEN_EDIT_REVIEW_RETIRED_MESSAGE =
  "Officer edit reviews were retired; an edit review cannot be put back on the queue.";

/*
  THE BOUNDS ARE NOT HERE. A card has to SAY the window it is showing, and this
  module is `server-only`, so both bounds live in
  `manual-refund-task-reopen-bounds.ts` where the query and the card can each
  read them - and neither is a rule about what may be reopened, which is why
  they are not on this module at all. `reopenManualRefundTask` refuses on status
  and on who closed the row, never on age.
*/

/**
 * #5197: the late win's own refusals. The dispute it names must still read won, on the task's own payment, or the
 * reopen is not the app's to make; the alert then names the task for an officer instead.
 */
export const LATE_WIN_REOPEN_NOT_WON_MESSAGE =
  "The dispute no longer reads won on this task's card payment.";
export const LATE_WIN_REOPEN_NOT_DISPUTE_LOSS_MESSAGE =
  "It is not a disputed card payment's hand-back.";

/**
 * #5197: an edit refund hand-back on a cancelled booking whose dismissal recorded no booking status (dismissed before
 * #5197, or with no audit row) and no cancellation since: it may have been dismissed after the cancel for a lost dispute,
 * when the cancel counted it as going back, so neither "counted by the cancellation" nor a reopen is safe to assume.
 */
export const REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE =
  "It was dismissed before the app recorded the booking's status, so the app cannot tell whether the booking's cancellation counted it in its own refund. Check the booking's payments by hand before paying or reopening anything.";

/** #5197: how long a late win's reopen waits for a lock before it gives up and the alert names the task instead. */
export const LATE_WIN_REOPEN_LOCK_TIMEOUT_MS = 5_000;

/** Who is reopening: an officer, with their reason, or the app for a lost dispute Stripe now reports won (#5197). */
type ReopenBy =
  | { by: "officer"; actingMemberId: string; note: string }
  | { by: "late-win"; disputeId: string };

const REOPEN_TASK_SELECT = Prisma.validator<Prisma.ManualRefundTaskSelect>()({
  id: true,
  bookingId: true,
  paymentId: true,
  kind: true,
  // #3827: an edit refund hand-back's marker and the cash behind it.
  occurrenceKey: true,
  // #5197: what `isDisputeLossHandBack` reads.
  partPaymentReviewPaymentId: true,
  reason: true,
  payment: { select: { id: true, bookingId: true, status: true, amountCents: true, refundedAmountCents: true } },
  status: true,
  amountCents: true,
  raisedAmountCents: true,
  note: true,
  createdAt: true,
  completedAt: true,
  completedByMemberId: true,
  // #5355: what a four-way dismissal recorded, which the reopen undoes (a kept hand-back's close-out).
  dismissalOutcome: true,
  // ALP-1136: the receipt a dismissal as money that never arrived set to 0, and its cents, which the reopen puts back.
  lateCashReceiptId: true,
  lateCashXeroPaymentIds: true,
  neverArrivedReceiptCents: true,
  // #3827: whether a cancellation has since counted this task out.
  // #3949: and whether the group organiser paid for it, whom its money goes back to.
  booking: { select: { memberId: true, status: true, organiserSettled: true, parentBookingId: true, payment: { select: { source: true } }, organisation: { select: { name: true, email: true } } } },
});

type ReopenTask = Prisma.ManualRefundTaskGetPayload<{ select: typeof REOPEN_TASK_SELECT }>;

/**
 * Put one DISMISSED task back on the queue, audited, as the officer doing it.
 *
 * The window above bounds the CARD, not this function: a bound written into the
 * money rule would make whether a mistake can be corrected depend on the clock,
 * and there is no failure that stops being worth correcting on day thirty-one.
 * What stops an arbitrarily old row being reopened is that nothing offers it.
 */
export async function reopenManualRefundTask({
  taskId,
  actingMemberId,
  note,
}: {
  taskId: string;
  actingMemberId: string;
  /**
   * Why. REQUIRED, exactly as a dismissal's note is and for the same reason:
   * this undoes a decision somebody recorded, and the only record of why it was
   * undone is this sentence.
   */
  note: string | null;
}) {
  const trimmedNote = normaliseManualPaymentNote(note);
  if (!trimmedNote) {
    throw new ManualBookingPaymentError(REOPEN_NOTE_REQUIRED_MESSAGE, 400);
  }
  // `INV-LOCK-004`: a journal hand-back's restored debt (#5197, #5480) posts on the journal read before the transaction.
  const { journal } = await resolveBookingDoorClock();
  const { paymentId, leftUnproven, ...result } = await prisma.$transaction(async (tx) => {
    const reopened = await reopenInTransaction(tx, journal, taskId, { by: "officer", actingMemberId, note: trimmedNote });
    if (reopened === "already-open") throw new ManualBookingPaymentError(REOPEN_ALREADY_OPEN_MESSAGE, 409);
    const { task, forLess, leftUnproven } = reopened;
    return {
      paymentId: task.paymentId, leftUnproven,
      taskId: task.id,
      bookingId: task.bookingId,
      kind: task.kind,
      status: ManualRefundTaskStatus.OPEN,
      // ALP-907: set when it went back for less than it was dismissed at, so the officer is told the amounts and why.
      reopenedForLess: forLess ? { ...forLess, payee: bankTransferRefundPayee(task.booking) } : null,
    };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (paymentId) await recountAfterCardReturn(paymentId, "hand-back-reopened"); // #5466: owed again
  if (paymentId && leftUnproven) await recountUnprovenPayments([paymentId]); // ALP-1230
  return result;
}

/**
 * #5197: a dispute-loss hand-back dismissed while its card dispute read lost, put back
 * on the queue by the app once Stripe reports that dispute won (a "late win"): the club holds the money again and
 * owes the member. The officer's own rules and order apply, with no officer: origin `STRIPE`, no actor (as the inbound
 * Xero sync reopens a part-payment review, `part-payment-review-cover.ts`), the dispute named in the audit entry, and
 * its debt posted again. Every lock wait is bounded (`LATE_WIN_REOPEN_LOCK_TIMEOUT_MS`), so a busy officer holding the
 * booking makes the webhook give up rather than stall; the caller reports that, as it reports every refusal
 * (`ManualBookingPaymentError`), never retrying here. A task already open (reopened by an officer, or by an earlier
 * delivery) answers `already-open` and writes nothing. The `AlertCooldown` marker for (dispute, task) commits with
 * the claim, so a redelivery names the task as reopened even though the allocation no longer counts it.
 */
export async function reopenHandBackAfterLateWin({ taskId, disputeId }: { taskId: string; disputeId: string }): Promise<"reopened" | "already-open"> {
  const { journal } = await resolveBookingDoorClock();
  const { outcome, paymentId } = await prisma.$transaction(async (tx) => {
    await setTransactionLockTimeout(tx, LATE_WIN_REOPEN_LOCK_TIMEOUT_MS);
    const reopened = await reopenInTransaction(tx, journal, taskId, { by: "late-win", disputeId });
    if (reopened === "already-open") return { outcome: "already-open" as const, paymentId: null };
    await writeAlertMarker({ key: stripeDisputeLateWinReopenKey(disputeId, reopened.task.id), store: tx });
    return { outcome: "reopened" as const, paymentId: reopened.task.paymentId };
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (paymentId) await recountAfterCardReturn(paymentId, "hand-back-reopened"); // #5466
  return outcome;
}

/** #5355: the answer when a closure door finds an unfinished reopen twice running. */
export const UNFINISHED_REOPEN_RACED_MESSAGE = "This refund changed while you were working on it. Refresh and try again.";

/**
 * #5355 (review MEDIUM 2): run a closure door, and if it finds a reopen the old colour left unfinished (an OPEN task
 * still carrying its `dismissalOutcome`, `assertNoUnfinishedReopen`, thrown before the door's claim, so the door wrote
 * nothing), finish that reopen in its own transaction and run the door once more, only once. A second finding means an
 * older server dismissed and put the task back again in between: the door still wrote nothing, so the officer is told to refresh (409).
 */
export async function finishingUnfinishedReopen<T>(taskId: string, actingMemberId: string, door: () => Promise<T>): Promise<T> {
  try {
    return await door();
  } catch (error) {
    if (!(error instanceof UnfinishedReopenError)) throw error;
  }
  const invoiceReread = await finishUnfinishedReopen(taskId, actingMemberId);
  try {
    return await door();
  } catch (error) {
    if ((!invoiceReread || invoiceReread === "read") && !(error instanceof UnfinishedReopenError)) throw error;
    // ALP-1136: the app closed it again, so the officer is told here when its invoice is not read yet, whatever stopped the door: no email may follow (ALP-1223). Read in full, there is nothing to add, so the door's own failure stands.
    const { message, status } = error instanceof ManualBookingPaymentError ? error : { message: UNFINISHED_REOPEN_RACED_MESSAGE, status: 409 };
    if (!(error instanceof ManualBookingPaymentError || error instanceof UnfinishedReopenError)) logger.error({ err: error, taskId }, "A refund task's door failed after the app closed the task again");
    throw new ManualBookingPaymentError(withNeverArrivedReread(message, invoiceReread), status);
  }
}

/**
 * #5355: what the old colour's reopen skipped, done under the reopen's own locks and order (`lock(1)`, the task read, the
 * booking row, the task re-read under it, then the Payment row of a kept hand-back or of a receipt still at 0; `INV-LOCK-002`)
 * and no new key. A guarded claim (`where: { id, status: OPEN, dismissalOutcome, neverArrivedReceiptCents }`) clears the
 * outcome and any set-aside, so of two doors finishing at once one claims and the other finds it done; then the dismissal's
 * journal record is undone exactly as a new-colour reopen undoes it (`restoreReopenedHandBackDebt`: a kept hand-back's
 * close-out reversed; a debt the old reopen already restored is found restored and posts nothing), and a reopen audit entry
 * says so. ALP-1136: a late transfer's receipt gets its cents back too. But where a newer task may hold the same money, which
 * this release's own reopen refuses, the task is closed again as never arrived instead (`recloseReplacedLateCash`), and its
 * invoice is read again after the commit, as after an officer's own such close. Answers what became of it, null if none was due.
 */
async function finishUnfinishedReopen(taskId: string, actingMemberId: string): Promise<NeverArrivedReread | null> {
  const { journal } = await resolveBookingDoorClock();
  let unprovenPaymentId: string | null = null;
  const reclosed = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    const head = await tx.manualRefundTask.findUnique({ where: { id: taskId }, select: { bookingId: true } });
    if (!head) return null;
    // A task with an outcome is always a journal hand-back, whose debt is read under its booking row.
    await lockBookingRowForOwnerRead(tx, head.bookingId);
    const task = await tx.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: REOPEN_TASK_SELECT });
    if (!hasUnfinishedReopen(task)) return null;
    if ((task.dismissalOutcome === "CLUB_KEEPS" || task.neverArrivedReceiptCents != null) && task.paymentId !== null) await lockPaymentForRefundedTotal(tx, task.paymentId);
    const unfinished = { id: task.id, status: ManualRefundTaskStatus.OPEN, dismissalOutcome: task.dismissalOutcome, neverArrivedReceiptCents: task.neverArrivedReceiptCents };
    const replaced = task.neverArrivedReceiptCents != null && await newerLateCashTaskMayHoldMoneyOf(tx, task);
    if (replaced) return recloseReplacedLateCash(tx, journal, { task, unfinished, actingMemberId });
    const claimed = await tx.manualRefundTask.updateMany({ where: unfinished, data: CLEARED_FOUR_WAY_STATE });
    if (claimed.count === 0) return null;
    await putNeverArrivedReceiptBack(tx, journal, task);
    await restoreReopenedHandBackDebt(tx, journal, { task, origin: "OFFICER", actorMemberId: actingMemberId });
    if (task.paymentId !== null && (await setNotesAgainstReopenedHandBack(tx, { bookingId: task.bookingId, paymentId: task.paymentId }))) unprovenPaymentId = task.paymentId; // ALP-1230
    await recordManualRefundTaskReopenAudit({
      task,
      subjectMemberId: bookingOwner(task.booking).memberId,
      actingMemberId,
      summary: "Put back on the queue by an older server: the app finished undoing the dismissal",
      details: "An older server put this refund back on the queue during an upgrade and did not undo what its dismissal recorded. The app undid it before the officer's next action on the task.",
      extraMetadata: { dismissalOutcome: task.dismissalOutcome, ...receiptPutBackMetadata(task), finishesOlderReopen: "true" },
      store: tx,
    });
    return null;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  if (unprovenPaymentId) await recountUnprovenPayments([unprovenPaymentId]);
  return reclosed ? rereadInvoiceOfNeverArrivedTask(reclosed) : null;
}

/**
 * ALP-1136 (`INV-PAY-188`): an older server put back a task closed as never arrived although a newer one may hold the
 * same money, so the member would be owed it twice. Closed again as it was, under the same locks and claim: the debt
 * that reopen restored is withdrawn and the receipt stays at 0. The door that found it then answers that it is closed.
 * No officer is named as closing it, because none did: no server, an older one included, puts such a task back again
 * (`REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE`). The audit entry names who was acting. Answers the reading it stored, or null
 * when another run did.
 */
async function recloseReplacedLateCash(tx: Prisma.TransactionClient, journal: BookingJournalContext, { task, unfinished, actingMemberId }: {
  task: ReopenTask; unfinished: Prisma.ManualRefundTaskWhereInput; actingMemberId: string;
}): Promise<QueuedReread | null> {
  const outcome = ManualRefundTaskDismissalOutcome.RAISED_IN_ERROR;
  const claimed = await tx.manualRefundTask.updateMany({
    where: unfinished,
    data: { status: ManualRefundTaskStatus.DISMISSED, completedAt: new Date(), completedByMemberId: null, dismissalOutcome: outcome, ...CLEARED_SET_ASIDE },
  });
  if (claimed.count === 0) return null;
  await recordHandBackDismissal(tx, journal, { task, resolution: "dismissed", dismissal: { withdraws: true, declinedAppeal: false, outcome, disputeLost: false }, neverArrived: true, actingMemberId });
  await recordManualRefundTaskClosureAudit({
    task, resolution: "dismissed", actingMemberId, settlement: null, settlementRoute: null, settlementDirection: "REFUND_TO_MEMBER", dismissReason: "never-arrived", store: tx,
    note: "Closed again by the app: an older server put this refund back on the queue during an upgrade, but a newer refund task may be for the same money.",
  });
  return queueNeverArrivedReread(tx, task);
}

/**
 * The reopen both doors share, in one transaction. Order (`INV-LOCK-002`): `lock(1)` first (the module docblock),
 * the task read, then for a journal hand-back (#5197, #5480) its booking row, and the task re-read under it; then a
 * dispute-loss hand-back's Payment row and the booking's disputes, or an appeal's hand-back's Payment row: exactly
 * the order its completion and dismissal take (`lock(1)`, booking row, Payment row), and the restored debt reads its
 * debtor under that booking row. Returns the task as it was dismissed and, when it went back for less (ALP-907), both
 * amounts.
 */
async function reopenInTransaction(
  tx: Prisma.TransactionClient,
  journal: BookingJournalContext,
  taskId: string,
  reopenBy: ReopenBy,
): Promise<{ task: ReopenTask; forLess: ReopenedForLess | null; leftUnproven: boolean } | "already-open"> {
  /*
    `INV-LOCK-001`/`INV-LOCK-002`: the global settlement cohort, taken FIRST and
    before the read, because `DISMISSED -> OPEN` puts settlement money back in
    question. The module docblock says why. No provider call happens inside this transaction,
    so the bounded-exception rule that keeps the CLOSURE path lock-free has
    nothing to apply to here.
  */
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  let task = await tx.manualRefundTask.findUnique({ where: { id: taskId }, select: REOPEN_TASK_SELECT });
  if (!task) {
    throw new ManualBookingPaymentError("Refund task not found.", 404);
  }
  const disputeLoss = isDisputeLossHandBack(task);
  if (isJournalHandBackTask(task)) {
    // #5197, #5480: the booking row before anything else row-level, for every journal hand-back, whose restored
    // debt reads its debtor under it; the task re-read under it is the one decided on.
    await lockBookingRowForOwnerRead(tx, task.bookingId);
    task = await tx.manualRefundTask.findUniqueOrThrow({ where: { id: taskId }, select: REOPEN_TASK_SELECT });
  }
  if (task.kind === ManualRefundTaskKind.EDIT_FINANCIAL_REVIEW) {
    throw new ManualBookingPaymentError(REOPEN_EDIT_REVIEW_RETIRED_MESSAGE, 409);
  }
  if (task.status === ManualRefundTaskStatus.OPEN) return "already-open";
  if (task.status !== ManualRefundTaskStatus.DISMISSED) {
    throw new ManualBookingPaymentError(REOPEN_ONLY_DISMISSED_MESSAGE, 409);
  }
  if (task.completedByMemberId === null) {
    throw new ManualBookingPaymentError(
      task.neverArrivedReceiptCents == null ? REOPEN_ONLY_OFFICER_DISMISSAL_MESSAGE : REOPEN_NEVER_ARRIVED_NO_OFFICER_MESSAGE, // ALP-1136
      409,
    );
  }
  if (reopenBy.by === "late-win" && !disputeLoss) {
    throw new ManualBookingPaymentError(LATE_WIN_REOPEN_NOT_DISPUTE_LOSS_MESSAGE, 409);
  }
  // #5197: the Payment row (the dismissal's order; ALP-1136: every late bank transfer's hand-back is a dispute-loss one here), then the disputes re-read under every lock above. #5355: so does
  // a hand-back the club kept, whose close-out the reopen reverses (the keep's own order).
  if ((disputeLoss || task.dismissalOutcome === "CLUB_KEEPS") && task.paymentId !== null) await lockPaymentForRefundedTotal(tx, task.paymentId);
  if (reopenBy.by === "late-win") await assertLateWinDisputeWon(tx, task, reopenBy.disputeId);

  // #3827 (`INV-PAY-117`): a cancellation since the dismissal sized its refund
  // without this task, so reopening it would promise the same money twice.
  // #5197: except a dismissal made after the cancellation, which for an edit's only
  // a lost dispute allows (#4516, owner decision 18 Nov 2026): the cancel counted the
  // task as going back, so putting it back restores what the cancel assumed.
  // An older dismissal with no recorded status cannot be told either way: refused, for a person to check.
  // ALP-1055: a bank refund to re-confirm (`INV-ADDPAY-042`) too. The cancel sized its refund without it, and a
  // hand-settled cancel's own hand-back moves no refunded total until paid, so the cash cap below cannot see it.
  // Unlike an edit's, it may be dismissed after the cancel with no lost dispute (the dismiss door refuses only an
  // edit's): the cancel netted it then, so `after-cancel` reopens it within the appeal's figure (`reopenCashCeiling`).
  const voidFollowUp = isBankRefundVoidFollowUpTask(task);
  if (isNettedByCancellation(task)) {
    const dismissal = await dismissalAgainstCancellation(tx, task);
    if (dismissal === "status-unrecorded") throw new ManualBookingPaymentError(REOPEN_DISMISSAL_STATUS_UNRECORDED_MESSAGE, 409);
    if (dismissal === "counted") {
      throw new ReopenCountedByCancellationError((voidFollowUp ? bankRefundVoidFollowUpReopenAfterCancelMessage : editRefundHandBackReopenAfterCancelMessage)(task.booking)); // #3949
    }
  }
  // ALP-1136 (`INV-PAY-188`): the money did arrive after all, so its receipt holds it again before the cash is read.
  if (task.neverArrivedReceiptCents != null) {
    await refuseIfNewerLateCashTask(tx, task);
    await putNeverArrivedReceiptBack(tx, journal, task);
  }
  // #3827 (`INV-PAY-117`, `INV-PAY-118`): never promise back more cash than the payment still has free.
  const forLess = reopenForLess(task, await reopenCashCeiling(tx, task), reopenBy);

  /*
    The same status-fenced conditional update the closure uses, in the other
    direction. `updateMany` rather than `update` precisely so the fence can
    live in the `where`: a row somebody else has already reopened, or
    completed, matches nothing and is answered as the race it is rather than
    being written over.

    `completedAt` and `completedByMemberId` are cleared because they describe a
    closure this row no longer has, and a reader filtering "who closed this"
    would otherwise be handed the officer whose decision has just been undone.
    `note` is NOT cleared - see the module docblock.

    `settlementDirection` is not touched either, and nor is `amountCents` except
    as below. A dismissal writes neither, so there is nothing of a closure's on
    those columns to undo; a task raised with a proposed amount keeps it, which
    is the state it was in before it was dismissed.

    ALP-907 (owner decision, 18 Dec 2026): a cancellation's own that goes back
    for less carries that amount from this same claim, so no reader ever sees it
    open at the amount it was dismissed at.
  */
  const claimed = await tx.manualRefundTask.updateMany({
    where: { id: task.id, status: ManualRefundTaskStatus.DISMISSED },
    data: {
      status: ManualRefundTaskStatus.OPEN,
      completedAt: null,
      completedByMemberId: null,
      // #5355: the outcome described the dismissal undone here, and a "not now" before it was overtaken by that
      // dismissal; the audit entries keep both.
      ...CLEARED_FOUR_WAY_STATE,
      ...(forLess ? { amountCents: forLess.reopenedCents, raisedAmountCents: forLess.raisedCents } : {}),
    },
  });
  if (claimed.count === 0) {
    throw new ManualBookingPaymentError(REOPEN_RACED_MESSAGE, 409);
  }
  // #5197: with the claim, so a lost claim posts nothing; a journal refusal rolls the reopen back.
  await restoreReopenedHandBackDebt(tx, journal, {
    task,
    origin: reopenBy.by === "officer" ? "OFFICER" : "STRIPE",
    actorMemberId: reopenBy.by === "officer" ? reopenBy.actingMemberId : null,
    reopenedForLess: forLess && reopenBy.by === "officer" ? { amountCents: forLess.reopenedCents, actorMemberId: reopenBy.actingMemberId } : null,
  });
  // ALP-1230 (`INV-PAY-195`): a credit note the dismissal counted may be this refund's paperwork again.
  const leftUnproven = task.paymentId !== null && (await setNotesAgainstReopenedHandBack(tx, { bookingId: task.bookingId, paymentId: task.paymentId }));

  await recordManualRefundTaskReopenAudit({
    // The amounts the reopened task carries; one that went back for less also records what it was dismissed at.
    task: forLess ? { ...task, amountCents: forLess.reopenedCents, raisedAmountCents: forLess.raisedCents } : task,
    subjectMemberId: bookingOwner(task.booking).memberId,
    actingMemberId: reopenBy.by === "officer" ? reopenBy.actingMemberId : null,
    ...(reopenBy.by === "officer"
      ? {
          summary: forLess
            ? "Dismissed booking money task put back on the queue for less: only that much of its payment's cash is still free"
            : "Dismissed booking money task put back on the queue",
          details: reopenBy.note,
          extraMetadata: {
            ...(task.dismissalOutcome ? { dismissalOutcome: task.dismissalOutcome } : {}),
            ...receiptPutBackMetadata(task),
            ...(await loweredMetadata(tx, task, forLess)),
          },
        }
      : {
          summary: "Disputed card payment's hand-back put back on the queue: Stripe reports the lost dispute won",
          details: `Stripe dispute ${reopenBy.disputeId} was recorded lost, and this hand-back was dismissed because the cardholder had the money back. Stripe now reports the dispute won, so the club holds the money again and owes the member.`,
          extraMetadata: { lateWinDisputeId: reopenBy.disputeId },
        }),
    store: tx,
  });
  return { task, forLess, leftUnproven };
}

/** ALP-907: a reopen for less than the task was dismissed at, and the raised amount that keeps its reductions as they were. */
type ReopenedForLess = { dismissedCents: number; reopenedCents: number; raisedCents: number | null };

/**
 * #3827, ALP-907 (`INV-PAY-117`, `INV-PAY-118`): what the cash ceiling does to a reopen. Within it, or uncapped: null,
 * and the task goes back as it was dismissed. Past it, a cancellation's own goes back for what the payment still has
 * free (owner decision, 18 Dec 2026), and is refused only when nothing is. An edit's and an appeal's are refused past
 * it, as before. A late win is refused too (`LATE_WIN_REOPEN_PART_FREE_MESSAGE`).
 *
 * `raisedAmountCents` drops by the same cents: raised less still owed is what lost card disputes took off the task
 * (`lossAppliedByTask`), and the cash an appeal has since promised is not a lost dispute.
 */
function reopenForLess(task: ReopenTask, ceiling: number | null, reopenBy: ReopenBy): ReopenedForLess | null {
  const dismissedCents = task.amountCents ?? 0;
  if (ceiling === null || dismissedCents <= ceiling) return null;
  if (ceiling <= 0 || !isCancellationOwnHandBack(task)) throw new ManualBookingPaymentError(reopenExceedsCashMessage(task.booking), 409);
  if (reopenBy.by === "late-win") throw new ManualBookingPaymentError(LATE_WIN_REOPEN_PART_FREE_MESSAGE, 409);
  const raisedCents = task.raisedAmountCents === null ? null : Math.max(ceiling, task.raisedAmountCents - (dismissedCents - ceiling));
  return { dismissedCents, reopenedCents: ceiling, raisedCents };
}

/**
 * #3827 (`INV-PAY-117`, `INV-PAY-118`): the most a dismissed hand-back may promise back when it is reopened, or null
 * for a task no cash cap applies to. Read under `lock(1)`, which every edit, acceptance, paid cancel, approval and
 * hand-back dismissal holds. Every capped task also reads under the Payment row (`lock(1)` then the Payment row,
 * `INV-LOCK-002`), which the refunded-total writers, a hand-back's completion and the failed-later card refund debt
 * hold without `lock(1)`, and reads the payment afresh under it. The task is DISMISSED here, so every OPEN sum below
 * leaves it out.
 * - A non-cancellation hand-back but an appeal's (ALP-1004, ALP-1034): `editHandBackCashCeiling`, the refundable
 *   cash net of the other open non-cancellation hand-backs and the card refunds still owed (an appeal's in flight, or
 *   refused by Stripe). Past it the reopen is refused, never made for less. That is an edit's on a live booking, and a bank refund to re-confirm
 *   after its note's void (`INV-ADDPAY-042`), whose INTERNET_BANKING payment can carry a card capture and its refunds
 *   (`INV-ADDPAY-047`). A card refund's paid-another-way close is born COMPLETED, so it never reaches a reopen. Every
 *   journal edit hand-back already holds its Payment row from above (`isDisputeLossHandBack` covers them all); taking
 *   it again here keeps the cap's read locked on its own. A void follow-up is no journal hand-back, so this is its
 *   first row lock: `lock(1)`, then the Payment row, no booking row.
 * - An approved appeal's (D-3813-7), a bank refund to re-confirm or (ALP-1062) an edit's on a cancelled booking
 *   (ALP-1055, `isNettedByCancellation`) and a cancellation's own (ALP-907): an appeal's approval ceiling
 *   (`refundAppealApprovalCeiling`): every open hand-back of any kind, the late-cash credit, (#4124) the card refunds
 *   still owed and (#4872) a live superseded capture's hold-back. A cancellation's dismissal freed its amount for an
 *   appeal, so an appeal approved since may have promised that cash; reopening it whole would promise the same money
 *   twice, so it goes back for what is left (`reopenForLess`).
 *   Its Payment row was taken above with every dispute-loss hand-back's. On a payment that shows no capture an
 *   appeal's and an edit's ceilings read 0, so nothing can have promised its cash: left uncapped, as before.
 *   A void follow-up or edit hand-back dismissed after its booking's cancel takes its Payment row in its own branch, as
 *   an appeal's does. The edit's figure leaves out the cancel's own open hand-back (it has no occurrence key): $400
 *   taken, the cancel's $300 open and an appeal's $100 approved since would read $300 free. Past this figure it is
 *   refused, never made for less; a late win's refusal is named in its alert.
 */
async function reopenCashCeiling(tx: Prisma.TransactionClient, task: ReopenTask): Promise<number | null> {
  // ALP-1055, ALP-1062: a bank refund to re-confirm or an edit's on a cancelled booking (reaching here only dismissed
  // after the cancel) competes with the cancel's own hand-back and any appeal for the same cash, so it takes the
  // appeal's figure, which nets them.
  if (isRefundRequestHandBackTask(task) || isNettedByCancellation(task)) {
    if (!task.payment) return 0;
    await lockPaymentForRefundedTotal(tx, task.payment.id);
    return (await refundAppealApprovalCeiling(tx, task.payment)).ceilingCents;
  }
  if (isNonCancellationHandBackTask(task)) {
    if (!task.payment) return 0;
    await lockPaymentForRefundedTotal(tx, task.payment.id);
    return (await editHandBackCashCeiling(tx, task.payment.id)).ceilingCents;
  }
  if (isCancellationOwnHandBack(task) && task.payment) {
    // No capture: no appeal or edit can have promised this payment's cash (their ceilings read 0), so nothing to cap.
    const fresh = await tx.payment.findUnique({ where: { id: task.payment.id }, select: { status: true, amountCents: true } });
    if (!hasCapturedPayment(fresh)) return null;
    return (await refundAppealApprovalCeiling(tx, task.payment)).ceilingCents;
  }
  return null;
}

/**
 * #3827, ALP-1055, ALP-1062 (`INV-PAY-117`): an edit hand-back or a bank refund to re-confirm on a cancelled booking.
 * The cancel sized its refund net of it, so its reopen is refused unless dismissed after the cancel
 * (`dismissalAgainstCancellation`), and is then capped by the appeal's figure (`reopenCashCeiling`).
 */
function isNettedByCancellation(task: ReopenTask): boolean {
  return (isBankRefundVoidFollowUpTask(task) || isEditRefundHandBackTask(task)) && task.booking.status === BookingStatus.CANCELLED;
}

/** #5197: a late win's reopen names its dispute, which must read won on the task's own payment. */
async function assertLateWinDisputeWon(tx: Prisma.TransactionClient, task: ReopenTask, disputeId: string): Promise<void> {
  const disputes = (await readDisputesByBookingId(tx, [task.bookingId])).get(task.bookingId) ?? [];
  const won = disputes.some((dispute) => dispute.stripeDisputeId === disputeId && dispute.paymentId !== null
    && dispute.paymentId === task.paymentId && dispute.status === "WON");
  if (!won) throw new ManualBookingPaymentError(LATE_WIN_REOPEN_NOT_WON_MESSAGE, 409);
}

/**
 * #5197: the booking events that ARE a cancellation: a CANCELLED event that is not a settlement marker (#2262, stored
 * as CANCELLED but never cancelling), or the REFUNDED event an organiser's group cancel writes in place of one (#3653).
 */
const CANCELLATION_EVENT_WHERE = [
  { type: BookingEventType.CANCELLED, ...NOT_A_SETTLEMENT_MARKER_WHERE },
  { type: BookingEventType.REFUNDED, reason: GROUP_CANCEL_SETTLED_REFUND_EVENT_REASON },
] satisfies Prisma.BookingEventWhereInput[];

/**
 * #5197: whether this edit hand-back (ALP-1055: or bank refund to re-confirm) was dismissed AFTER its booking's latest
 * cancellation, which then counted the task as going back (`after-cancel`). For an edit's, the after-cancel dismissal
 * refusal (`INV-PAY-117`) lets only a lost dispute through (#4516, owner decision 18 Nov 2026); a bank refund to
 * re-confirm meets no such refusal, so any dismissal of one may come after the cancel. Two records, both required,
 * each failing towards a refusal:
 * - a cancellation event after the dismissal (`CANCELLATION_EVENT_WHERE`): a cancellation since sized its refund
 *   without the task (`counted`). Any other REFUNDED event (another hand-back marked paid, a card refund row's close,
 *   a duplicate capture's refund) is not one, so it falls through to the next record;
 * - the dismissal's own audit row, written in its transaction, says the booking read CANCELLED under its locks
 *   (`readBookingStatusAtDismissal`). Another status means the cancel came later (`counted`); none (dismissed before
 *   #5197, or no audit row) cannot be told (`status-unrecorded`): never reopened, never reported as counted by the cancel.
 */
async function dismissalAgainstCancellation(
  tx: Prisma.TransactionClient,
  task: ReopenTask,
): Promise<"after-cancel" | "counted" | "status-unrecorded"> {
  if (task.completedAt === null) return "counted";
  const laterCancellation = await tx.bookingEvent.findFirst({
    where: { bookingId: task.bookingId, occurredAt: { gt: task.completedAt }, OR: CANCELLATION_EVENT_WHERE },
    select: { id: true },
  });
  if (laterCancellation !== null) return "counted";
  const status = await readBookingStatusAtDismissal(tx, task.id);
  if (status === undefined || status === null) return "status-unrecorded";
  return status === BookingStatus.CANCELLED ? "after-cancel" : "counted";
}

export { MANUAL_PAYMENT_NOTE_MAX };
