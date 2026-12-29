/**
 * ALP-1006 (`INV-PAY-130`, `INV-SSOT`): THE ONE SETTLE OF A PRE-PERSISTED
 * DOOR'S CARD REFUND ROW AFTER ITS INLINE ATTEMPT.
 *
 * Every door that writes its card refund's recovery row, with the frozen plan,
 * before Stripe is asked - the cancellation, a booking edit's own-card refund,
 * an approved refund appeal and (ALP-1012) the edit financial review, the
 * duplicate capture, the capacity race and the treasurer-approved late capture -
 * sends that plan inline, outside any transaction, and settles the row here:
 *
 * - every slice made: the row is closed `SUCCEEDED`, only on the plan sent
 *   (`closeDoorRow`, `closePrePersistedRefundRow`; the late capture only while
 *   still untouched, `untouchedOnly`), each slice marked with the
 *   refund that made it in the same compare-and-set (`madeRefundId`). Unmarked,
 *   "Refunds owed" would match that refund by amount to the NEWEST open row with
 *   a same-sized slice raised before Stripe made it - an appeal's row written
 *   while this refund was in flight - which would then read as paid while its own
 *   refund is unmade, and the refund cash cap (`INV-PAY-118`) would free its cash;
 * - a slice refused: the row stays open, re-planned on the refused slices' next
 *   keys, and the officers are alerted once (`keepRefusedPrePersistedRefundOwed`)
 *   - unless the door raises its own failure alert (`alertOfficers: false`);
 * - a throw: the slices made before it are marked on the row
 *   (`markPrePersistedRefundAttempt`) and the error recorded on it while it is
 *   still PENDING; the runner replays the rest under the same keys, so a refund
 *   Stripe made unrecorded is answered, never repeated;
 * - no answer at all to a plan it sent (#4070): not a refund made. Nothing is
 *   written; the row is left open for the runner, whose replay of the same
 *   keys Stripe answers. This is the rule for every door, not one door's.
 *
 * The door names itself and the id its row's key is built from (`rowKeyOf`,
 * with `bookingId` for a door keyed by booking and intent), never the key: the settle builds it with that door's own builder
 * (`SETTLED_PRE_PERSISTED_DOORS`), so the close that marks because of `door`
 * and the runner that marks because of the key's prefix always agree.
 *
 * Never throws: a write lost here leaves the row open, and the runner replays
 * the same keys. The door says what it tells the member from the outcome.
 */
import type { Prisma } from "@prisma/client";

import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import {
  closeDoorRow,
  closePrePersistedRefundRow,
  PRE_PERSISTED_REFUND_DOORS,
  recordPrePersistedRefundInlineError,
} from "@/lib/pre-persisted-refund-close";
import { prisma } from "@/lib/prisma";
import { refundSliceCents } from "@/lib/refund-allocation-plan";
import {
  keepRefusedPrePersistedRefundOwed,
  markPrePersistedRefundAttempt,
  type RefundAttempt,
  type RefusedCardRefundError,
} from "@/lib/refused-card-refund-retry";
import { SETTLED_PRE_PERSISTED_DOORS, type SettledPrePersistedDoor } from "@/lib/settled-pre-persisted-doors";

type SettleStore = Prisma.TransactionClient | typeof prisma;

/** The door's own close write (`closePrePersistedRefundRow`, or a door's name for it). */
type CloseRow = typeof closePrePersistedRefundRow;

/**
 * What the settle came to:
 * - `made`: Stripe made every slice; `closed` is what `closeDoorRow` said
 *   (true moved, false lost and reported, null failed and left to the runner),
 *   and `refundId` the first slice's refund, the one the door names;
 * - `refused`: Stripe refused a slice, the row is kept owed;
 * - `threw`: the attempt threw, the row is left to the runner's replay; with
 *   what it threw, a refusal Stripe answered before it (or null), and the
 *   message recorded on the row;
 * - `unsettled`: Stripe answered nothing, or the settle's own writes failed
 *   (logged); the row is left open for the runner.
 */
export type PrePersistedRefundSettle =
  | { outcome: "made"; closed: boolean | null; refundId: string | null }
  | { outcome: "refused"; refused: RefusedCardRefundError }
  | { outcome: "threw"; error: unknown; refused: RefusedCardRefundError | null; message: string }
  | { outcome: "unsettled" };

/**
 * ALP-1012 (`INV-SSOT`): what a door reports as its inline refund's failure - what the attempt threw, else the
 * refusal the settle kept owed; null when the refund was made, Stripe answered nothing (the settle's to log), or
 * the settle came to `unsettled` for any other reason (see below).
 *
 * ALP-1023: null means "no failure to report", never proof the refund was made, and a door that reads null on
 * `unsettled` reports success. The two `payment-reconciliation.ts` doors read it so: the duplicate capture returns
 * `duplicate_capture_refunded` and sends its alert's refunded-in-full variant, the capacity race returns
 * `cancelled_refunded`. Neither can get an unanswered return today: each sends a frozen plan of at least one slice
 * to `refundPaymentTransactions` (`payment-transactions.ts`), which records one answer per slice or throws, and a
 * throw is the attempt's error, reported here first. The doors, not the sender, keep the plan non-empty: the
 * one-slice `refund` verdict in `duplicate-capture-guard.ts` and the capacity race's empty-plan throw in
 * `payment-reconciliation.ts`. Removing either reopens this: the sender returns `refunds: []` for `allocation: []`
 * without throwing, the settle's no-answer guard skips an empty plan, and the door reports success for nothing
 * refunded. The settle's own catch can still return `unsettled` after an unexpected internal exception, and those
 * two doors then report success for a refund nobody confirmed, a refused one included; the one path found is
 * the refusal message's money formatter (`refusedRefundMessage`) on a club format that cannot be formatted, which
 * needs a refused slice. The row stays open for the runner.
 * A sender allowed to answer nothing to a plan it sent must revisit this mapping before it ships; one allowed to
 * answer only some slices must revisit the settle's no-answer guard too, which lets a part-answered plan close as
 * made.
 */
export function inlineCardRefundFailure(attempt: RefundAttempt, settled: PrePersistedRefundSettle): unknown {
  return "error" in attempt ? attempt.error : settled.outcome === "refused" ? settled.refused : null;
}

export async function settlePrePersistedCardRefundRow({
  door,
  bookingId,
  rowKeyOf,
  plan,
  attempt,
  format,
  amountCents = refundSliceCents(plan),
  paymentIntentId,
  context,
  closeRow = closePrePersistedRefundRow,
  close = (write) => write(prisma),
  recordInlineError,
  recordRefusal = false,
  untouchedOnly = false,
  alertOfficers = true,
  refusalBeforeThrowInMessage = false,
}: {
  /** Only a door the runner marks the same way (`SETTLED_PRE_PERSISTED_DOORS`). */
  door: SettledPrePersistedDoor;
  bookingId: string;
  /**
   * The id the door's row key is built from: the request's (appeal), the booking's (cancellation), the edit's (edit),
   * the review task's (edit review), the capture's intent (duplicate capture, capacity race, late capture).
   */
  rowKeyOf: string;
  /** The plan the inline attempt sent: the plan the row holds. */
  plan: ReadonlyArray<RefundAllocationSlice>;
  attempt: RefundAttempt;
  format: ClubFormat;
  /** The refund's amount as the lost-close alert names it; the plan's total unless the door says otherwise. */
  amountCents?: number;
  /** The intent the lost-close alert names; the first slice's unless the door names its own capture. */
  paymentIntentId?: string;
  /** Extra fields for the log lines. */
  context?: Record<string, unknown>;
  closeRow?: CloseRow;
  /**
   * Runs the close write (`write`, true when it moved the row) - on the base
   * client, or (the cancellation, the capacity race) in the transaction that
   * records its REFUNDED event with it (`closeRefundRowRecordingEvent`). Says
   * whether the row moved.
   */
  close?: (write: (store: SettleStore) => Promise<boolean>) => Promise<boolean>;
  /** Records why the inline attempt failed on the row while it is still PENDING; the shared recorder unless the door has its own. */
  recordInlineError?: (message: string) => Promise<unknown>;
  /** The cancellation, the duplicate capture and the capacity race record a refusal's message as their inline error too, as they always have. */
  recordRefusal?: boolean;
  /** #4126: close only a row no worker has touched (the late-capture approval, whose record the close that moves the row writes). */
  untouchedOnly?: boolean;
  /** False for a door that raises its own failure alert, carrying the refusal (the duplicate capture, the capacity race). */
  alertOfficers?: boolean;
  /** The capacity race records a refusal Stripe answered before a throw ahead of the throw's message, as it always has. */
  refusalBeforeThrowInMessage?: boolean;
}): Promise<PrePersistedRefundSettle> {
  const idempotencyKey = SETTLED_PRE_PERSISTED_DOORS[door].rowKey(rowKeyOf, bookingId);
  const log = { ...context, door, bookingId, idempotencyKey };
  if ("refunds" in attempt && attempt.refunds.length === 0 && plan.length > 0) {
    // #4070, ALP-1006 fix round (`INV-SSOT`): no answer is not a refund made - never closed, nothing marked.
    logger.warn(log, `Stripe gave no answer to ${PRE_PERSISTED_REFUND_DOORS[door].name}'s card refund; its recovery row is left open for the runner's replay`);
    return { outcome: "unsettled" };
  }
  try {
    const refused = await keepRefusedPrePersistedRefundOwed({ bookingId, idempotencyKey, plan, attempt, format, ...(alertOfficers ? {} : { alertOfficers }) });
    if ("error" in attempt) {
      if (!refused) await markPrePersistedRefundAttempt({ bookingId, idempotencyKey, plan, error: attempt.error });
      const thrown = attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
      const message = refusalBeforeThrowInMessage ? [refused?.message, thrown].filter(Boolean).join(" ") : thrown;
      await recordError(message);
      return { outcome: "threw", error: attempt.error, refused, message };
    }
    if (refused) {
      if (recordRefusal) await recordError(refused.message);
      return { outcome: "refused", refused };
    }
    const [first] = attempt.refunds;
    const closed = await closeDoorRow(
      { door, idempotencyKey, bookingId, paymentIntentId: paymentIntentId ?? first?.paymentIntentId ?? "", amountCents, refundId: first?.refundId ?? null, format, context },
      // Each slice marked with the refund that made it, in the close's own compare-and-set.
      (key) => close(async (store) => (await closeRow({ idempotencyKey: key, sentPlan: plan, madeBy: attempt.refunds, store, ...(untouchedOnly ? { untouchedOnly } : {}) })).count === 1),
    );
    return { outcome: "made", closed, refundId: first?.refundId ?? null };
  } catch (err) {
    logger.error({ err, ...log }, `Failed to settle ${PRE_PERSISTED_REFUND_DOORS[door].name}'s card refund row after its inline attempt; the recovery runner replays it`);
    return { outcome: "unsettled" };
  }

  async function recordError(message: string): Promise<void> {
    try {
      await (recordInlineError ? recordInlineError(message) : recordPrePersistedRefundInlineError({ idempotencyKey, message }));
    } catch (err) {
      logger.error({ err, ...log }, `Failed to record ${PRE_PERSISTED_REFUND_DOORS[door].name}'s inline card refund failure on its recovery row`);
    }
  }
}
