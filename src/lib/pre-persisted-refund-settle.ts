/**
 * ALP-1006 (`INV-PAY-130`, `INV-SSOT`): THE ONE SETTLE OF A PRE-PERSISTED
 * DOOR'S CARD REFUND ROW AFTER ITS INLINE ATTEMPT.
 *
 * The cancellation, a booking edit's own-card refund and an approved refund
 * appeal write their card refund's recovery row, with the frozen plan, before
 * Stripe is asked; then they send that plan inline, outside any transaction,
 * and settle the row here:
 *
 * - every slice made: the row is closed `SUCCEEDED`, only on the plan sent
 *   (`closeDoorRow`, `closePrePersistedRefundRow`), each slice marked with the
 *   refund that made it in the same compare-and-set (`madeRefundId`). Unmarked,
 *   "Refunds owed" would match that refund by amount to the NEWEST open row with
 *   a same-sized slice raised before Stripe made it - an appeal's row written
 *   while this refund was in flight - which would then read as paid while its own
 *   refund is unmade, and the refund cash cap (`INV-PAY-118`) would free its cash;
 * - a slice refused: the row stays open, re-planned on the refused slices' next
 *   keys, and the officers are alerted once (`keepRefusedPrePersistedRefundOwed`);
 * - a throw: the slices made before it are marked on the row
 *   (`markPrePersistedRefundAttempt`) and the error recorded on it while it is
 *   still PENDING; the runner replays the rest under the same keys, so a refund
 *   Stripe made unrecorded is answered, never repeated;
 * - no answer at all to a plan it sent (#4070): not a refund made. Nothing is
 *   written; the row is left open for the runner, whose replay of the same
 *   keys Stripe answers. This is the rule for every door, not one door's.
 *
 * The door names itself and the id its row's key is built from (`rowKeyOf`),
 * never the key: the settle builds it with that door's own builder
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
import {
  keepRefusedPrePersistedRefundOwed,
  markPrePersistedRefundAttempt,
  type RefundAttempt,
  type RefusedCardRefundError,
  refundSliceCents,
  SETTLED_PRE_PERSISTED_DOORS,
  type SettledPrePersistedDoor,
} from "@/lib/refused-card-refund-retry";

type SettleStore = Prisma.TransactionClient | typeof prisma;

/** The door's own close write (`closePrePersistedRefundRow`, or a door's name for it). */
type CloseRow = typeof closePrePersistedRefundRow;

/**
 * What the settle came to:
 * - `made`: Stripe made every slice; `closed` is what `closeDoorRow` said
 *   (true moved, false lost and reported, null failed and left to the runner);
 * - `refused`: Stripe refused a slice, the row is kept owed;
 * - `threw`: the attempt threw, the row is left to the runner's replay;
 * - `unsettled`: Stripe answered nothing, or the settle's own writes failed
 *   (logged); the row is left open for the runner.
 */
export type PrePersistedRefundSettle =
  | { outcome: "made"; closed: boolean | null }
  | { outcome: "refused"; refused: RefusedCardRefundError }
  | { outcome: "threw" }
  | { outcome: "unsettled" };

export async function settlePrePersistedCardRefundRow({
  door,
  bookingId,
  rowKeyOf,
  plan,
  attempt,
  format,
  amountCents = refundSliceCents(plan),
  context,
  closeRow = closePrePersistedRefundRow,
  close = (write) => write(prisma),
  recordInlineError,
  recordRefusal = false,
}: {
  /** Only a door the runner marks the same way (`SETTLED_PRE_PERSISTED_DOORS`). */
  door: SettledPrePersistedDoor;
  bookingId: string;
  /** The id the door's row key is built from: the request's (appeal), the booking's (cancellation), the edit's (edit). */
  rowKeyOf: string;
  /** The plan the inline attempt sent: the plan the row holds. */
  plan: ReadonlyArray<RefundAllocationSlice>;
  attempt: RefundAttempt;
  format: ClubFormat;
  /** The refund's amount as the lost-close alert names it; the plan's total unless the door says otherwise. */
  amountCents?: number;
  /** Extra fields for the log lines. */
  context?: Record<string, unknown>;
  closeRow?: CloseRow;
  /**
   * Runs the close write (`write`, true when it moved the row) - on the base
   * client, or (the cancellation) in the transaction that records its REFUNDED
   * event with it (`closeRefundRowRecordingEvent`). Says whether the row moved.
   */
  close?: (write: (store: SettleStore) => Promise<boolean>) => Promise<boolean>;
  /** Records why the inline attempt failed on the row while it is still PENDING; the shared recorder unless the door has its own. */
  recordInlineError?: (message: string) => Promise<unknown>;
  /** The cancellation records a refusal's message as its inline error too, as it always has. */
  recordRefusal?: boolean;
}): Promise<PrePersistedRefundSettle> {
  const idempotencyKey = SETTLED_PRE_PERSISTED_DOORS[door].rowKey(rowKeyOf);
  const log = { ...context, door, bookingId, idempotencyKey };
  if ("refunds" in attempt && attempt.refunds.length === 0 && plan.length > 0) {
    // #4070, ALP-1006 fix round (`INV-SSOT`): no answer is not a refund made - never closed, nothing marked.
    logger.warn(log, `Stripe gave no answer to ${PRE_PERSISTED_REFUND_DOORS[door].name}'s card refund; its recovery row is left open for the runner's replay`);
    return { outcome: "unsettled" };
  }
  try {
    const refused = await keepRefusedPrePersistedRefundOwed({ bookingId, idempotencyKey, plan, attempt, format });
    if ("error" in attempt) {
      if (!refused) await markPrePersistedRefundAttempt({ bookingId, idempotencyKey, plan, error: attempt.error });
      await recordError(attempt.error instanceof Error ? attempt.error.message : String(attempt.error));
      return { outcome: "threw" };
    }
    if (refused) {
      if (recordRefusal) await recordError(refused.message);
      return { outcome: "refused", refused };
    }
    const [first] = attempt.refunds;
    const closed = await closeDoorRow(
      { door, idempotencyKey, bookingId, paymentIntentId: first?.paymentIntentId ?? "", amountCents, refundId: first?.refundId ?? null, format, context },
      // Each slice marked with the refund that made it, in the close's own compare-and-set.
      (key) => close(async (store) => (await closeRow({ idempotencyKey: key, sentPlan: plan, madeBy: attempt.refunds, store })).count === 1),
    );
    return { outcome: "made", closed };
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
