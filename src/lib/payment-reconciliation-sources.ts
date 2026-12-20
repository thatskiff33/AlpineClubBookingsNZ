/**
 * The settlement-source and result types of `payment-reconciliation.ts`, moved
 * here verbatim so that module stays within its size ceiling (#5005). The one
 * settlement body and every door that calls it remain in
 * `payment-reconciliation.ts`; nothing here runs but one constant (#5470).
 */
import type { CapacityCancellationRefund } from "@/lib/booking-card-refund-copy";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import type { OwedNoticeMarker } from "@/lib/owed-notice/store";

/**
 * #5470: what a fresh card PAID hands back in `paidConfirmation` when the
 * officer who started the charge chose not to email the member: nothing was
 * recorded, and nothing is to be sent. Here, with the result type, so the
 * after-commit sequence reads it without the marker store.
 */
export const PAID_CONFIRMATION_WITHHELD = "withheld" as const;

/**
 * What the settle hands back for the caller's delivery after the commit
 * (`paid-booking-confirmation-owed.ts`): the marker; null when owed but the
 * booking cannot key one; `"withheld"` on an officer's "do not notify".
 */
export type PaidConfirmationOwed = OwedNoticeMarker | null | typeof PAID_CONFIRMATION_WITHHELD;

export type MarkBookingPaymentSucceededResult = {
  outcome:
    | "paid"
    | "already_paid"
    | "cancelled_refunded"
    | "cancelled_refund_failed"
    // #1992 — a SECOND, distinct Stripe capture arrived on an already-PAID
    // (or, #4285, COMPLETED) booking (the residual #1967 split-child window). The duplicate capture
    // was auto-refunded (or a durable refund operation is pending for the
    // recovery cron when the inline attempt failed). The booking itself stays
    // settled by the other capture, so callers that only branch on the
    // cancelled_* outcomes keep treating these as "settled".
    | "duplicate_capture_refunded"
    | "duplicate_capture_refund_failed"
    // #4211 (`INV-PAY-043`): a different capture on a PAID or COMPLETED booking with no usable record of
    // its settler, beside another payment holding money (or, #4285, alone and never recorded before) -
    // KEPT, nothing refunded, the admins asked to check by hand. Settled like
    // the two above: no confirmation email, no invoice of its own.
    | "duplicate_capture_kept"
    // #4300 (`INV-PAY-138`): the superseded machinery's; NOT settled, no confirmation or invoice.
    | "superseded_capture";
  bookingId: string;
  bumpedBookingIds: string[];
  refundError?: string;
  capacityRefund?: CapacityCancellationRefund;
  /**
   * #5681: on the two duplicate-capture refund outcomes only, the intent of
   * the payment that settled the booking, so a caller can read that payment's
   * own confirmation choice; null when the settler is cash or a bank receipt.
   * Absent on "kept", whose settler the guard cannot name.
   */
  settledByPaymentIntentId?: string | null;
  /**
   * #5433 (owner decision D1): the paid confirmation's owed marker, which the
   * settle committed with a fresh "paid" when the caller asked for it
   * (`owesPaidConfirmation`). The caller hands it to
   * `deliverPaidBookingConfirmation` after the commit. Null when the caller
   * asked and the settle marked the booking paid but the booking cannot key a
   * marker (the caller then sends it once, unkeyed); absent on every other
   * outcome, and on "paid" for a caller that did not ask, so the after-commit
   * sequence never takes "not asked" for "cannot be keyed" (#5433, the card
   * recovery doors, fix round 1). `"withheld"` (#5470): the settled intent's
   * attempt row carries an officer's "do not notify", so nothing was recorded
   * and nothing is sent, whichever caller settled.
   */
  paidConfirmation?: PaidConfirmationOwed;
};

/** The card settle door's input (`markBookingPaymentSucceeded`), here with the other settlement types (#5005, #5433). */
export type MarkBookingPaymentSucceededInput = {
  bookingId: string;
  paymentIntentId: string;
  amountCents: number;
  paymentMethodId: string | null;
  /** The club's format (#3565), resolved before any transaction by the caller. */
  format: ClubFormat;
  capturedAt?: Date;
  /** #5433: the caller delivers the paid confirmation (`StripeSettlementSource.owesPaidConfirmation`). */
  owesPaidConfirmation?: boolean;
  /** #5604: the year-end a caller settling many bookings in one run resolved once; else resolved per call. */
  yearEndMonth?: number;
};

/**
 * B5 (#2262) — a booking settlement is now described by its SOURCE, so the one
 * settlement body below serves both the Stripe capture and the admin recording
 * a cash / off-Xero bank transfer. Guard 1 of #2262 is discharged structurally:
 * there is no second path that could drift from this one's lock ordering,
 * capacity check, status fence, bed reconciliation or event recording.
 */
export type StripeSettlementSource = {
  kind: "stripe";
  yearEndMonth: number;
  capturedAt?: Date;
  paymentIntentId: string;
  amountCents: number;
  paymentMethodId: string | null;
  /** #3864: for the applied-credit give-back, resolved before the transaction. */
  format: ClubFormat;
  /**
   * #5433 (owner decision D1): the caller sends the member the paid
   * confirmation, so a fresh PAID claim records it as owed in this settle's
   * transaction. Set by every card door that confirms a booking by itself:
   * the Stripe webhook, the confirm-payment route, the confirm-pending job's
   * saved-card charge, the create-payment-intent and payment-link recoveries
   * and the charge-saved-method route (`paid-booking-confirmation-after-commit.ts`),
   * and (#5470) an officer's confirm-pending-guests unless the officer's own
   * "do not notify" governs the charge (`officerWithholdsConfirmation`). A settle of an intent whose attempt row carries an officer's "do
   * not notify" records none, whoever asked (`paidConfirmationWithheld`).
   */
  owesPaidConfirmation?: boolean;
};

/**
 * #2397 — the admin's answer to "does this cash also cover the outstanding
 * extra?", asked ONLY when the booking carries one.
 *
 * `expectedAdditionalAmountCents` is the figure the dialog showed, and follows
 * the same law as `expectedAmountCents`: the settle never takes an amount from
 * the client, it re-derives the outstanding extra under the locks and refuses
 * when the two disagree, so an extra that moved since the dialog rendered is
 * never settled at a figure the admin never saw.
 */
export type ManualAdditionalCoverage = {
  /** True = the cash covers the extra too; false = leave it outstanding. */
  covered: boolean;
  expectedAdditionalAmountCents: number;
};

export type ManualSettlementSource = {
  kind: "manual";
  actingAdminMemberId: string;
  note: string | null;
  /**
   * The amount the admin was shown in the dialog. The settlement amount itself
   * is NEVER taken from the client — it is recomputed under the locks — but a
   * mismatch means the price or the applied credit moved since the dialog
   * rendered, so the settle is refused rather than recorded at a figure the
   * admin never agreed to.
   */
  expectedAmountCents: number;
  notifyMember: boolean;
  /**
   * #2397. `null` is not "no opinion": it is the caller's positive claim that
   * the dialog showed NO outstanding extra, and the settle checks that claim
   * under the locks — an extra that exists with `null` here is a 409, exactly
   * as a moved price is. That keeps the common screen unchanged (no extra, no
   * question, no field) without letting a stale client silently settle only the
   * primary on a booking that has since grown an extra.
   */
  additionalCoverage: ManualAdditionalCoverage | null;
};

/**
 * #5008 (`INV-ADDPAY-053`): an officer settles a booking by a DEPOSIT less than its
 * worth. The deposit is recorded as the settling cash payment, exactly as a manual
 * settle records its cash, and the rest is raised as one request with cause
 * `balance` and a due date, in the same transaction. The deposit is the officer's
 * figure (what was actually received); everything else is recomputed under the locks.
 */
export type DepositSettlementSource = {
  kind: "deposit";
  actingAdminMemberId: string;
  note: string | null;
  /** What the club received, in integer cents: more than 0, less than the amount owing. */
  depositCents: number;
  /** The balance's due date, a club calendar date from today to check-in. */
  balanceDueOn: CalendarDate;
  /** The club's today, read before the transaction (no settings read under the locks). */
  today: CalendarDate;
  /**
   * The booking's worth (price plus any change fee) the officer was shown. A
   * mismatch under the locks is a 409, as a moved figure is on the manual settle.
   */
  expectedWorthCents: number;
};

/** The two settlements an officer records, which share the manual arm of the settlement body. */
export type OfficerSettlementSource = ManualSettlementSource | DepositSettlementSource;

export type BookingSettlementSource = StripeSettlementSource | OfficerSettlementSource;

export function isOfficerSettlement(settlement: BookingSettlementSource): settlement is OfficerSettlementSource {
  return settlement.kind === "manual" || settlement.kind === "deposit";
}
