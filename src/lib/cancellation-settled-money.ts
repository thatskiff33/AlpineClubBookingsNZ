/**
 * WHAT DID THE CANCELLATION ALREADY SETTLE? — one home for the question (#3639,
 * `INV-PAY-106`, `INV-SSOT-001`).
 *
 * Two processes look at a cancelled booking's money long after the cancel has
 * decided it, and both used to re-decide it without asking:
 *
 * - the Stripe webhook, when a "payment succeeded" notice arrives for a booking
 *   that is already cancelled (`handleCancelledBookingPaymentSucceeded`). It
 *   refunded the whole capture — including money a 0%-tier cancellation had
 *   kept — whenever the notice was merely late;
 * - the booking-versus-Xero repair tool's cancelled-open-invoice arm, which
 *   counted only Stripe captures as "paid" and missed a credit note already on
 *   the payment, so it cleared invoices bank transfers had paid. Its half is
 *   `hasCapturedRepairPayment` and `paymentNoteAnswersInvoice` in the repair
 *   modules, because it asks about Xero objects this leaf cannot see.
 *
 * The repair tool's late-capture arm was the one place that already asked
 * (#1491). Its test moved here from `xero-booking-repair-classify.ts` and the
 * webhook now reads it too: a second copy in the webhook would give the tree two
 * definitions of "the cancellation decided this money", which is the drift the
 * issue was filed to prevent.
 *
 * WHY HERE. Beside `booking-payment-state.ts` and `payment-transaction-status.ts`,
 * and like them a pure leaf: no Prisma client, no logger, no `server-only`. The
 * repair tool is an operator CLI (`cli-server-only-reach-census.test.ts`), and the
 * webhook is a route handler, so the one rule has to be importable from both
 * without either dragging the other's graph behind it. Each caller loads the
 * evidence its own way (the repair tool in bulk for a sweep, the webhook for one
 * booking); the DECISION over that evidence is only here.
 */
import {
  CreditType,
  type BookingEventType,
  type PaymentStatus,
} from "@prisma/client";
import type { CancellationEventSnapshot } from "@/lib/booking-events";
import { isManualSettlementMarkerEvent } from "@/lib/manual-settlement-reversal-event";
import { storedShortBookingId } from "@/lib/booking-reference";
import {
  captureRefundState,
  isCapturedTransactionStatus,
} from "@/lib/payment-transaction-status";

/**
 * The `PaymentTransaction.reason` the webhook's late-capture handler stamps on a
 * capture it records itself. It is how that handler recognises its OWN earlier
 * write when a crash or a Stripe retry replays the event, so it must be written
 * and read from this one constant — a spelling that drifted would make a
 * crashed genuine late capture look like money the cancellation kept, and it
 * would never be refunded.
 *
 * Independent of the Stripe refund metadata reason of the same spelling
 * (`LATE_CAPTURE_REFUND_METADATA_REASON`): this one is a frozen database marker,
 * that one is refund metadata replayed byte for byte, and neither may be
 * derived from the other.
 */
export const CANCELLED_BOOKING_LATE_CAPTURE_REASON =
  "cancelled_booking_late_capture";

/** The `MemberCredit` fields the cancellation-credit test reads. */
export type CancellationCreditRow = {
  type: CreditType;
  description: string;
  amountCents: number;
};

/**
 * The artefacts a cancellation leaves when it decides what happens to money
 * that was captured. Each caller loads them its own way; this is only the shape.
 */
export type CancellationRefundDecisionEvidence = {
  bookingId: string;
  /** The booking's `CANCELLED` events: whether each carries a snapshot, and whose. */
  cancelledEvents: ReadonlyArray<{ type: BookingEventType; snapshot: unknown }>;
  /** `MemberCredit` rows whose `sourceBookingId` is this booking. */
  creditsFromCancellation: ReadonlyArray<CancellationCreditRow>;
  /**
   * The booking-cancel card-refund recovery operation(s), keyed
   * `booking_cancel_refund_recovery_<bookingId>`
   * (`buildBookingCancellationRefundIdempotencyKey`). Only `status` is read.
   */
  cancellationRefundRecoveryOperations: ReadonlyArray<{ status: string }>;
};

/**
 * The description a paid-path credit cancel writes on its cancellation credit
 * (#3639, `INV-SSOT-002`): ONE builder for the writer (`createCancellationCredit`),
 * the Xero credit-note writers and the reader below, because the reader matches
 * on it exactly and a reworded writer would silently hide a decision.
 */
export function cancellationCreditDescription(bookingId: string): string {
  return `Cancellation refund for booking ${storedShortBookingId(bookingId)}`;
}

/**
 * The cancellation credit a paid-path credit cancel wrote for THIS booking.
 *
 * Matched on the type AND the exact description `createCancellationCredit`
 * writes (`member-credit.ts`), because `CANCELLATION_REFUND` with this
 * `sourceBookingId` is also written by `restoreCreditFromBooking` (applied
 * credit handed back, which happens on unpaid cancels too) and by the inbound
 * late-cash credit — neither of which is a decision about captured money.
 */
export function getCancellationCreditCents(
  bookingId: string,
  credits: ReadonlyArray<CancellationCreditRow>
): number {
  return cancellationCreditsOf(bookingId, credits).reduce((sum, credit) => sum + credit.amountCents, 0);
}

/** The rows `getCancellationCreditCents` sums, by the same match (#4685: the repair names a lone one). */
export function cancellationCreditsOf<T extends CancellationCreditRow>(bookingId: string, credits: ReadonlyArray<T>): T[] {
  const description = cancellationCreditDescription(bookingId);
  return credits.filter((credit) => credit.type === CreditType.CANCELLATION_REFUND && credit.description === description);
}

/**
 * #1491 (owner decision): did the cancellation RECORD a decision about the
 * booking's captured money? A cancel that did so deliberately kept whatever it
 * did not hand back, as the cancellation-policy penalty.
 *
 * The decision artefacts, any of:
 *
 * - a `CANCELLED` event carrying the paid-path POLICY snapshot
 *   (`isPaidCancellationDecisionSnapshot`) — written by every paid-path cancel,
 *   including a 0%-tier retention, and by the capacity-failed auto-cancel.
 *   Recognised by its shape, not by "has a snapshot": unpaid cancels write
 *   snapshots too (`{ autoCancelledPastCheckIn }` from the pending-request cron,
 *   the internet-banking hold expiry's `{ paymentId, holdUntil, ... }`), and the
 *   #2262 settlement markers carry one while cancelling nothing
 *   (`isManualSettlementMarkerEvent`). Counting any of them would withhold a
 *   genuine late capture's refund;
 * - a cancellation credit (the credit path);
 * - a LIVE booking-cancel refund recovery operation (the card path, frozen
 *   inside the claim transaction). A terminally `FAILED` one is a decision whose
 *   money never moved, so it does NOT count: the recovery exhaustion alert and
 *   the repair tool's finding both stay loud.
 *
 * THE SNAPSHOT COMMITS WITH THE CANCEL. It is written inside the paid path's
 * claim transaction (`writePaidCancellationEvent` in `booking-cancel.ts`), so a
 * booking seen `CANCELLED` already carries it; before #3639 it was written after
 * commit, best-effort, and a 0%-tier cancel — whose only artefact it is — read
 * as undecided in that gap.
 *
 * KNOWN LIMIT: the answer is per BOOKING, not per capture. On its own it cannot
 * tell a genuine late capture from a retention on a booking that also had a
 * paid-path cancel; `classifyCaptureOnCancelledBooking` adds the per-capture
 * half for a caller that holds the capture row.
 */
export function isCancellationRefundDecisionRecorded(
  evidence: CancellationRefundDecisionEvidence
): boolean {
  return (
    evidence.cancelledEvents.some(
      (event) =>
        isPaidCancellationDecisionSnapshot(event.snapshot) &&
        !isManualSettlementMarkerEvent(event)
    ) ||
    getCancellationCreditCents(
      evidence.bookingId,
      evidence.creditsFromCancellation
    ) > 0 ||
    evidence.cancellationRefundRecoveryOperations.some(
      (operation) => operation.status !== "FAILED"
    )
  );
}

/**
 * The paid-path cancellation's policy snapshot: what was refunded, how, and at
 * what percentage. Every writer of a decision has written these three since the
 * snapshot existed (`paid-cancellation-event.ts`, the capacity-failed cancel in
 * `payment-reconciliation.ts`, and before #3639 the post-commit writer).
 */
export function isPaidCancellationDecisionSnapshot(snapshot: unknown): boolean {
  return parsePaidCancellationDecisionSnapshot(snapshot) !== null;
}

/** #4285 review: what a paid-path decision snapshot says, typed (`CancellationEventSnapshot`'s figures). */
export type PaidCancellationDecision = {
  refundMethod: string;
  refundPercentage: number;
  /** What the cancellation returned, by every part of its method. */
  settledAmountCents: number;
  /** #4097 (`INV-PAY-129`): a card cancel's card part and the two parts beside it; null otherwise. */
  cardShortfall: { cardCents: number; bankCents: number; checkCents: number } | null;
};

/** The one parser of that snapshot (`isPaidCancellationDecisionSnapshot`'s rule); null where it is not one. */
export function parsePaidCancellationDecisionSnapshot(snapshot: unknown): PaidCancellationDecision | null {
  if (snapshot === null || typeof snapshot !== "object") return null;
  const s = snapshot as Record<string, unknown>;
  if (typeof s.refundMethod !== "string" || typeof s.refundPercentage !== "number" || typeof s.settledAmountCents !== "number") return null;
  const parts = s.cardShortfall !== null && typeof s.cardShortfall === "object" ? (s.cardShortfall as Record<string, unknown>) : null;
  const cents = (value: unknown) => (typeof value === "number" ? value : 0);
  return {
    refundMethod: s.refundMethod,
    refundPercentage: s.refundPercentage,
    settledAmountCents: s.settledAmountCents,
    cardShortfall: parts ? { cardCents: cents(parts.cardCents), bankCents: cents(parts.bankCents), checkCents: cents(parts.checkCents) } : null,
  };
}

/**
 * What a "payment succeeded" notice for a CANCELLED booking is, and so what the
 * webhook does with it (#3639):
 *
 * - `late_capture` — money that landed after the cancellation. Refunded in full,
 *   as #1350 always has.
 * - `settled_by_cancellation` — money captured BEFORE the cancel, whose cancel
 *   recorded what to do with it. Acknowledged; nothing moves.
 * - `already_refunded` — the capture has already been handed back (fully or in
 *   part), typically a replay of a notice this handler already refunded.
 *   Acknowledged; nothing moves, and the row is never rewritten to SUCCEEDED.
 */
export type CancelledBookingCaptureVerdict =
  | "late_capture"
  | "settled_by_cancellation"
  | "already_refunded";

/** The facts about ONE capture row the verdict reads. */
export type CapturedRowOnCancelledBooking = {
  status: PaymentStatus;
  /** REQUIRED with `refundedAmountCents`: "already refunded" is `captureRefundState`'s. */
  amountCents: number;
  refundedAmountCents: number;
  /**
   * Durable evidence that this capture landed AFTER the cancellation: the row
   * carries `CANCELLED_BOOKING_LATE_CAPTURE_REASON` (the primary handler's own
   * earlier write), or a `CANCEL_PAYMENT_INTENT` recovery exists for the intent
   * — the cancel's claim, or any superseded-intent writer, recorded that this
   * intent must not capture (an additional payment's intent; that handler's own
   * write stamps no reason, and the row's reason names the booking change, so
   * it is not overwritten). REQUIRED, so a
   * caller that forgot to load it cannot be told "captured before" by default.
   */
  capturedAfterCancellation: boolean;
  /**
   * ALP-1051: the capture's Stripe intent, so a capacity race's decision, which names the one capture it
   * planned (`capacityRaceDecidedIntentId`), is read for that capture alone. REQUIRED for the same reason.
   */
  paymentIntentId: string | null;
};

/** Whether a row's reason marks the primary late-capture handler's own write. */
export function isLateCaptureHandlerWrite(reason: string | null): boolean {
  return reason === CANCELLED_BOOKING_LATE_CAPTURE_REASON;
}

/**
 * THE rule (#3639, `INV-PAY-106`): what a success notice on a cancelled booking
 * is. Settled money needs BOTH halves, and each closes a hole the other leaves:
 *
 * 1. **The capture is not known to have landed after the cancel.** Skipping on
 *    "already SUCCEEDED" alone would never refund a crash-and-retry of a genuine
 *    late capture, because the handler writes SUCCEEDED before it refunds; the
 *    `capturedAfterCancellation` evidence is what tells its own write apart.
 * 2. **The cancellation recorded a decision about captured money**
 *    (`isCancellationRefundDecisionRecorded`). Half 1 alone is not enough: a
 *    saved-card charge that captures AFTER an unpaid cancel records its own row
 *    SUCCEEDED (`settleSavedCardChargeAttempt`) before the booking's settlement
 *    refuses the cancelled booking — a genuine late capture with a captured row
 *    and no late marker. Its cancel took the unpaid branch, so no decision
 *    exists, and it is still refunded.
 *
 * Anything else that has had any refund is `already_refunded`
 * (`captureRefundState`, which reads the refunded total because a browser
 * confirm can rewrite a refunded row's status to SUCCEEDED): refunding the
 * notice's full amount again could only fail at Stripe (it will not refund past
 * the charge) and loop the webhook.
 */
export function classifyCaptureOnCancelledBooking(
  capture: CapturedRowOnCancelledBooking,
  evidence: CancellationRefundDecisionEvidence
): CancelledBookingCaptureVerdict {
  if (!isCapturedTransactionStatus(capture.status)) return "late_capture";
  if (
    !capture.capturedAfterCancellation &&
    isCaptureDecidedByCancellation(capture.paymentIntentId, evidence)
  ) {
    return "settled_by_cancellation";
  }
  return captureRefundState(capture).anyRefunded ? "already_refunded" : "late_capture";
}

/** The capacity race, as its writer spells it (`CancellationEventSnapshot`): the type keeps the two the same. */
const CAPACITY_RACE_CANCELLED_BECAUSE: NonNullable<CancellationEventSnapshot["cancelledBecause"]> = "capacity_race";

/**
 * ALP-1051 (`INV-PAY-178`): the intent a capacity race's decision covers, or null. The race plans its
 * refund on the capture it just took and no other (ALP-1047), and its snapshot keeps nothing (`retainedAmountCents`
 * 0), so it decides that capture alone: another capture on the booking - a saved-card charge written captured before
 * its settle - is money the race neither refunded nor kept, and its notice is a late capture. A race snapshot written
 * before ALP-1051 names no intent and is read as before, for the whole booking.
 */
export function capacityRaceDecidedIntentId(snapshot: unknown): string | null {
  if (snapshot === null || typeof snapshot !== "object") return null;
  // The writer's keys and literal, by type (`markBookingPaymentSucceeded`'s snapshot `satisfies` the same interface).
  const s = snapshot as { [K in keyof Pick<CancellationEventSnapshot, "cancelledBecause" | "paymentIntentId">]?: unknown };
  return s.cancelledBecause === CAPACITY_RACE_CANCELLED_BECAUSE && typeof s.paymentIntentId === "string" ? s.paymentIntentId : null;
}

/**
 * `isCancellationRefundDecisionRecorded` asked of ONE capture: a capacity race's decision counts only for its own
 * intent (`INV-PAY-178`). The webhook's verdict and the Xero repair's late-capture finding (ALP-1053) both ask this.
 */
export function isCaptureDecidedByCancellation(
  paymentIntentId: string | null,
  evidence: CancellationRefundDecisionEvidence
): boolean {
  return isCancellationRefundDecisionRecorded(decisionEvidenceForCapture(paymentIntentId, evidence));
}

/** The evidence that decides ONE capture: a capacity race's decision only for its own intent. */
function decisionEvidenceForCapture(
  paymentIntentId: string | null,
  evidence: CancellationRefundDecisionEvidence
): CancellationRefundDecisionEvidence {
  const cancelledEvents = evidence.cancelledEvents.filter((event) => {
    const raceIntentId = capacityRaceDecidedIntentId(event.snapshot);
    return raceIntentId === null || raceIntentId === paymentIntentId;
  });
  return cancelledEvents.length === evidence.cancelledEvents.length ? evidence : { ...evidence, cancelledEvents };
}
