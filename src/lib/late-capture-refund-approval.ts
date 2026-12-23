import {
  PaymentSource,
  PaymentTransactionKind,
  type Prisma,
} from "@prisma/client";
import type { ClubFormat } from "@/lib/club-format";
import { automaticCancelledBookingRefundTaskReasons } from "@/lib/deleted-booking-modification-payment";
import { finishApprovedLateCaptureRefund } from "@/lib/late-capture-refund-credit-note";
import logger from "@/lib/logger";
import { closeKeptCaptureReturn, postKeptCapture, postRefundObligation, type BookingJournalContext } from "@/lib/member-money/doors";
import { lockKeptCaptureAnchor } from "@/lib/kept-late-capture-change-receipt";
import { keptCaptureBilledCents } from "@/lib/late-capture-kept-xero";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { readCardPlanHeldBack, readUnrowedReservedCentsOnCharge, releaseSupersededHeldBack } from "@/lib/card-plan-held-back";
import { SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE } from "@/lib/manual-refund-task-settlement-refusal";
import { enqueueLateCaptureApprovalRefundRecovery } from "@/lib/payment-recovery";
import {
  buildLateCaptureRefundMetadata,
  buildLateCaptureRefundStripeKeyPrefix,
} from "@/lib/payment-recovery-keys";
import {
  isCapturedTransactionStatus,
  lockPaymentForRefundedTotal,
  refundPaymentTransactions,
  type RefundAllocationSlice,
} from "@/lib/payment-transactions";
import { captureRefundState } from "@/lib/payment-transaction-status";
import { lateCaptureOwnChargeSlice } from "@/lib/late-capture-own-charge-refund";
import { LATE_CAPTURE_CHARGE_SELECT, lateCaptureAmountFitsFreeCash } from "@/lib/late-capture-free-cash";
import { inlineCardRefundFailure, settlePrePersistedCardRefundRow } from "@/lib/pre-persisted-refund-settle";
import { type RefundAttempt, sliceAfterRecordedRefusals } from "@/lib/refused-card-refund-retry";

/**
 * #3639 (owner decision 26 Sep 2026, `INV-PAY-106`): what a treasurer's
 * approval of a held late capture refunds. The hold itself — the setting and
 * the raise of the task — is `late-capture-refund-hold.ts`.
 *
 * THE SETTING DECIDES ONLY WHO PRESSES THE BUTTON. The refund an approval makes
 * is the automatic one, byte for byte: the same transaction, the same amount,
 * the same Stripe idempotency prefix and body
 * (`buildLateCaptureRefundStripeKeyPrefix` / `buildLateCaptureRefundMetadata`),
 * so if both ever run for one capture Stripe answers the second with the first.
 * Only a refusal Stripe recorded moves the key on (#4103). Dismissing the task
 * keeps the money, with a note, and moves nothing.
 */

/** How a completed approval sends the money back. A `EditReviewSettlementRoute` arm. */
export type LateCaptureRefundRoute = {
  kind: "late-capture-refund";
  paymentId: string;
  paymentIntentId: string;
  captureKind: "primary" | "modification";
  /** Always null: there is no booking edit behind this money. */
  bookingModificationId: null;
  /** Pinned to the capture's own transaction, as the automatic refund is (`lateCaptureOwnChargeSlice`, #4131). */
  allocation: RefundAllocationSlice[];
};

export const LATE_CAPTURE_APPROVAL_UNREADABLE_MESSAGE =
  "This item no longer matches a captured card payment on the booking, so it cannot be refunded from here. Check the payment in Stripe, then dismiss the item with a note saying what you found.";
export const LATE_CAPTURE_APPROVAL_ALREADY_REFUNDED_MESSAGE =
  "Part or all of this payment has already been refunded outside this item, so refunding it again from here is refused. Check the payment in Stripe, then dismiss the item with a note saying what you found.";
/**
 * #5997 review F2: the capture's own refund to the card is reserved and not yet recorded (the webhook's automatic one).
 * Once it is recorded the refusal above answers; the sentence names the way out either way.
 */
export const LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE =
  "This payment is being refunded to the card right now, so marking it paid back as well would count the same money as refunded twice. If that refund pays the member this money, dismiss this task; if the club has also handed it back itself, take both to the treasurer.";
/**
 * ALP-1047: not a recorded refund but one still on its way. Once it is recorded the refusal above answers, so a retry
 * never refunds the whole capture: the sentence sends it to the treasurer, never straight to a dismissal.
 */
export const LATE_CAPTURE_APPROVAL_OWED_TO_ANOTHER_REFUND_MESSAGE =
  "Another refund on this booking is set to come out of this card payment and has not finished, so this item cannot refund the whole payment from here, now or after that refund goes through. Take it to the treasurer before dismissing it: the member may still be owed the rest of this payment, and the app cannot record that from here.";

/**
 * Decide, BEFORE the completion's claim, exactly what an approval refunds — so a
 * refusal leaves the task OPEN. The amount is the task's own (a legacy-style
 * amount, never amended at completion) and it must still fit in what the capture
 * has left: a refund an officer already made in the Stripe dashboard is synced
 * onto the transaction by `charge.refunded`, and this is where it stops a second.
 *
 * #4824: the booking's Payment row FIRST, then the capture. Every writer of what
 * the capture still holds takes that row before it writes - the `charge.refunded`
 * sync, a "Paid another way" close, an automatic refund or its recovery replay - so the held figure read
 * under it cannot move before the claim; read before it, a refund committing in
 * between was planned again. The completion's `prepareLateCaptureDecision`
 * re-takes the row it already holds.
 *
 * ALP-1047 (`INV-PAY-150`): and it must fit in what the capture has FREE. An
 * open card refund row of another door (a refund appeal's newest-first plan
 * lands on this charge) still owes cents the row counts as held; a slice
 * frozen over them is the same money asked for twice, and Stripe refuses
 * whichever arrives second. So the plan reads the one shared hold-back
 * (`readCardPlanHeldBack`, `INV-SSOT`) under the completion's `lock(1)` and
 * this Payment row, and refuses before the claim with its own sentence: the
 * task stays OPEN, nothing is owed for it and nothing is sent. Once that
 * refund is recorded, the refusal above is the one that answers. The free
 * cents are the card planner's own, asked through the one rule the webhook's automatic refund asks too
 * (`lateCaptureAmountFitsFreeCash`, `INV-SSOT`).
 * Where only a replaced capture's own refund holds the charge (it clears itself), the refusal is the hand-back
 * door's "try again once that refund has completed" (`SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE`, #5171).
 */
export async function planLateCaptureApprovalRefund({
  task,
  amountCents,
  store,
}: {
  task: { bookingId: string; paymentId: string | null; lateCaptureApprovalIntentId: string | null };
  amountCents: number;
  store: Prisma.TransactionClient;
}): Promise<LateCaptureRefundRoute> {
  const paymentIntentId = task.lateCaptureApprovalIntentId;
  if (paymentIntentId && task.paymentId) await lockPaymentForRefundedTotal(store, task.paymentId);
  const transaction =
    paymentIntentId && task.paymentId
      ? await store.paymentTransaction.findUnique({
          where: { stripePaymentIntentId: paymentIntentId },
          select: LATE_CAPTURE_CHARGE_SELECT,
        })
      : null;
  if (
    !paymentIntentId ||
    !transaction ||
    transaction.paymentId !== task.paymentId ||
    transaction.source !== PaymentSource.STRIPE ||
    !isCapturedTransactionStatus(transaction.status)
  ) {
    throw new ManualBookingPaymentError(LATE_CAPTURE_APPROVAL_UNREADABLE_MESSAGE, 409);
  }
  if (captureRefundState(transaction).heldCents < amountCents) {
    throw new ManualBookingPaymentError(
      LATE_CAPTURE_APPROVAL_ALREADY_REFUNDED_MESSAGE,
      409,
    );
  }
  // ALP-1054 review (M-F1): the webhooks' automatic refund of this capture is this same refund under this same Stripe key
  // prefix (Stripe answers a repeat with the original), so its open reservation is not another door's cash.
  const heldBack = await readCardPlanHeldBack(store, transaction.paymentId, {
    ownSenderKeyPrefix: buildLateCaptureRefundStripeKeyPrefix(task.bookingId, paymentIntentId),
  });
  if (!lateCaptureAmountFitsFreeCash(transaction, amountCents, heldBack.byTransaction)) {
    // ALP-1047 review (#5171's precedent, `INV-SSOT`): when what open refund rows owe here leaves room, the replaced
    // capture's own refund is what stands in the way, and that one clears itself: say so, not "never from here".
    const supersededHere = heldBack.superseded.byTransaction.get(transaction.id) ?? 0;
    if (supersededHere > 0 && lateCaptureAmountFitsFreeCash(transaction, amountCents, releaseSupersededHeldBack(heldBack).byTransaction)) {
      throw new ManualBookingPaymentError(SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE, 409);
    }
    throw new ManualBookingPaymentError(LATE_CAPTURE_APPROVAL_OWED_TO_ANOTHER_REFUND_MESSAGE, 409);
  }
  // #4103 (`INV-PAY-130`): the webhook's refund of this slice that Stripe refused
  // is cached under its key for 24 hours, so the approval asks on the key
  // generation its recorded refusals count to - a request Stripe has never seen.
  const recorded = await store.paymentRefund.findMany({
    where: { paymentId: transaction.paymentId },
    select: { paymentTransactionId: true, amountCents: true, status: true },
  });
  return {
    kind: "late-capture-refund",
    paymentId: transaction.paymentId,
    paymentIntentId,
    captureKind:
      transaction.kind === PaymentTransactionKind.PRIMARY ? "primary" : "modification",
    bookingModificationId: null,
    // #4131: the capture's own charge, the one slice every late-capture door sends (held >= amount above).
    allocation: [sliceAfterRecordedRefusals(lateCaptureOwnChargeSlice(transaction, amountCents).slice, recorded)],
  };
}

/**
 * #3639: the same question for the confirm route's #2700 task, which completes
 * as a hand-back (a ledger mirror of money the club returned itself). If the
 * capture has already been refunded — in the Stripe dashboard, or by the webhook
 * before the booking was deleted — that hand-back would count one refund twice,
 * so it is refused before the claim and the task stays OPEN to be dismissed.
 * The capture is the one whose frozen reason sentence this task carries
 * (`automaticCancelledBookingRefundTaskReasons` is that key), which is exact.
 *
 * #4838: read under the booking's Payment row, as the approval's plan is
 * (#4824). The hand-back's allocation caps at the whole payment, not this
 * capture, so a `charge.refunded` sync committing between an unlocked read and
 * the claim let the mirror land on another charge's headroom - one refund
 * counted twice. Payment row, then the claim; nothing on this kind's route
 * takes a lodge, member-credit or task-row lock in between.
 */
export async function assertLateCaptureHandBackStillOwed({
  task,
  amountCents,
  store,
}: {
  task: { paymentId: string | null; reason: string };
  amountCents: number;
  store: Prisma.TransactionClient;
}): Promise<void> {
  if (task.paymentId) await lockPaymentForRefundedTotal(store, task.paymentId);
  const captures = task.paymentId
    ? await store.paymentTransaction.findMany({
        where: { paymentId: task.paymentId, stripePaymentIntentId: { not: null } },
        select: {
          id: true,
          paymentId: true,
          stripePaymentIntentId: true,
          status: true,
          amountCents: true,
          refundedAmountCents: true,
        },
      })
    : [];
  const capture = captures.find(
    (row) =>
      row.stripePaymentIntentId !== null &&
      automaticCancelledBookingRefundTaskReasons(row.stripePaymentIntentId).includes(
        task.reason,
      ),
  );
  if (!capture) {
    throw new ManualBookingPaymentError(LATE_CAPTURE_APPROVAL_UNREADABLE_MESSAGE, 409);
  }
  if (captureRefundState(capture).heldCents < amountCents) {
    throw new ManualBookingPaymentError(LATE_CAPTURE_APPROVAL_ALREADY_REFUNDED_MESSAGE, 409);
  }
  // #5997 review F2: nor while the capture's own refund is reserved and not yet recorded. Its allocation would hold
  // those cents back (`readHandBackAllocationHeldBack`) and land on another charge, the kept fee, and the refund would
  // then be recorded too: one capture counted back twice. Another door's row planned onto this charge is other money.
  if (captureRefundState(capture).heldCents - await readUnrowedReservedCentsOnCharge(store, capture.paymentId, capture.id) < amountCents) {
    throw new ManualBookingPaymentError(LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE, 409);
  }
}

/** Inside the completion's claim: the refund debt, before any Stripe call. */
export async function persistLateCaptureApprovalRefundDebt({
  bookingId,
  route,
  amountCents,
  store,
  journal,
  actingMemberId,
}: {
  bookingId: string;
  route: LateCaptureRefundRoute;
  amountCents: number;
  store: Prisma.TransactionClient;
  /** #4516 (M4c): the completion's journal context, resolved before its transaction. */
  journal: BookingJournalContext;
  actingMemberId: string;
}) {
  await enqueueLateCaptureApprovalRefundRecovery({
    bookingId,
    paymentId: route.paymentId,
    paymentIntentId: route.paymentIntentId,
    amountCents,
    allocationPlan: route.allocation,
    store,
  });
  // #4516 (M4d): this claim holds lock(1) and the booking row, so the debtor is read under that row.
  await postRefundObligation(store, journal, { bookingId, scope: "capture-return", id: route.paymentIntentId, amountCents,
    origin: "OFFICER", actorMemberId: actingMemberId, debtorRead: "booking-row" });
}

/**
 * #4516 review F2 and M5: BEFORE a late capture's approval task is claimed, approved or kept. The booking's Payment
 * row first, the order a "Paid another way" close takes them in (`lock(1)`, the Payment row, then this task): a
 * claim that took the task first and the Payment row after would wait on a close holding the row while that close
 * waits on the task. An approval's plan took the row already (#4824), so there this re-takes it. A keep (a
 * dismissal) then closes the capture's refund debt, if an automatic refund of it posted one that nothing paid or
 * holds (`closeKeptCaptureReturn`): a kept capture owes nothing back. A lost claim throws after this and rolls it
 * back with the transaction.
 */
export async function prepareLateCaptureDecision(store: Prisma.TransactionClient, journal: BookingJournalContext, input: {
  task: { id: string; bookingId: string; paymentId: string | null; lateCaptureApprovalIntentId: string | null };
  resolution: "completed" | "dismissed";
  actingMemberId: string;
}): Promise<void> {
  const { task } = input;
  if (!task.lateCaptureApprovalIntentId || !task.paymentId) return;
  await lockPaymentForRefundedTotal(store, task.paymentId);
  if (input.resolution !== "dismissed") return;
  await closeKeptCaptureReturn(store, journal, { bookingId: task.bookingId, paymentIntentId: task.lateCaptureApprovalIntentId, actorMemberId: input.actingMemberId });
  // #4516 (M4d): the keep, after the capture-return debt is closed. The anchor lock is the keep's own, after the
  // Payment row this function already holds and under the approval's lock(1).
  const capture = await store.paymentTransaction.findUnique({
    where: { stripePaymentIntentId: task.lateCaptureApprovalIntentId },
    select: { amountCents: true },
  });
  if (!capture || capture.amountCents <= 0) return;
  await lockKeptCaptureAnchor(store, { manualRefundTaskId: task.id, paymentIntentId: task.lateCaptureApprovalIntentId });
  const billedCents = await keptCaptureBilledCents(store, {
    bookingId: task.bookingId, paymentIntentId: task.lateCaptureApprovalIntentId, manualRefundTaskId: task.id, amountCents: capture.amountCents,
  });
  await postKeptCapture(store, journal, {
    bookingId: task.bookingId, paymentIntentId: task.lateCaptureApprovalIntentId, amountCents: capture.amountCents,
    actorMemberId: input.actingMemberId, debtorRead: "booking-row", billedCents,
  });
}

/**
 * After the completion commits: the refund itself, then the record and the Xero
 * correction the automatic path writes. A failed refund is logged and left to
 * the recovery cron, which replays the persisted debt under the same keys and
 * queues the Xero correction itself; the treasurer is told it will retry.
 *
 * NO `REFUNDED` BOOKING EVENT, matching the automatic refund of the same money:
 * the member-facing narrative reads a cancelled booking's settlement off that
 * event type, and a late capture is not the cancellation's settlement.
 */
export async function executeLateCaptureApprovalRefund({
  bookingId,
  taskId,
  actingMemberId,
  route,
  amountCents,
  format,
}: {
  bookingId: string;
  taskId: string;
  actingMemberId: string;
  route: LateCaptureRefundRoute;
  amountCents: number;
  format: ClubFormat;
}): Promise<string | null> {
  let attempt: RefundAttempt;
  try {
    attempt = await refundPaymentTransactions({
      format,
      paymentId: route.paymentId,
      amountCents,
      allocation: route.allocation,
      metadata: buildLateCaptureRefundMetadata(bookingId),
      idempotencyKeyPrefix: buildLateCaptureRefundStripeKeyPrefix(
        bookingId,
        route.paymentIntentId,
      ),
      obligation: { scope: "capture-return", id: route.paymentIntentId }, // #4516: the R05 the completion posted
    });
  } catch (err) {
    attempt = { error: err };
  }
  // ALP-1012 (`INV-SSOT`, `INV-PAY-130`): the one settle every pre-persisted
  // door shares, each made slice marked with its refund as the row closes, so
  // an equal appeal raised on the late capture while this refund was in flight
  // never reads it as its own. #4103: a refusal (failed/canceled) is not a
  // refund: the row stays open, re-planned on fresh keys, and nothing is
  // recorded or noted; a throw marks the slices made before it.
  //
  // #4126: it closes only the row as this approval left it (`untouchedOnly`) -
  // PENDING, never attempted, on the plan it just sent. A row the runner has
  // claimed or tried belongs to the runner: it replays these same keys, Stripe
  // answers with this refund, and its own close writes the record once. A
  // re-plan of this row moves a slice only after Stripe refused it, so it
  // cannot follow an approval whose every slice was made; a close that loses
  // on a row still untouched is an anomaly (`reportLostPrePersistedClose`).
  const settled = await settlePrePersistedCardRefundRow({
    door: "late-capture-approval", bookingId, rowKeyOf: route.paymentIntentId, plan: route.allocation, attempt, format,
    amountCents, paymentIntentId: route.paymentIntentId, context: { taskId }, untouchedOnly: true,
  });
  const err = inlineCardRefundFailure(attempt, settled);
  if (err) {
    logger.error(
      { err, bookingId, taskId, paymentIntentId: route.paymentIntentId },
      "Stripe refund failed after a treasurer approved a late-capture refund - the persisted recovery operation will replay it",
    );
    return null;
  }
  if (settled.outcome !== "made") return null;
  const { refundId } = settled;
  // The record is written by whichever of this and the cron replay moves the
  // debt to SUCCEEDED - exactly once (delta D6). A lost close here leaves it
  // PENDING, and the replay, answered by Stripe with this refund, writes it.
  // A close that threw is logged and is no anomaly: the row is left to the
  // runner's replay. Only a close that ran and matched nothing is read back.
  if (settled.closed === true) {
    await finishApprovedLateCaptureRefund({
      bookingId,
      paymentId: route.paymentId,
      paymentIntentId: route.paymentIntentId,
      amountCents,
      refundId,
      captureKind: route.captureKind,
      approvedByMemberId: actingMemberId,
      manualRefundTaskId: taskId,
    });
  }
  return refundId;
}
