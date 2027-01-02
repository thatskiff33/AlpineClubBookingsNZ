/**
 * THE SNAPSHOT ONE BOOKING IS JUDGED FROM by the booking-ledger projection
 * census (#3583, `INV-MONEY-037`; design `docs/design/booking-ledger.md` §6):
 * the row shape `booking-ledger-projection-census-store.ts` reads and every
 * census predicate takes. Types only.
 */
import type {
  BookingStatus,
  CreditType,
  LedgerAnchorKind,
  LedgerLineKind,
  LedgerSide,
  ManualRefundTaskDirection,
  ManualRefundTaskDismissalOutcome,
  ManualRefundTaskKind,
  ManualRefundTaskStatus,
  PaymentRecoveryOperationStatus,
  PaymentRecoveryOperationType,
  PaymentSource,
  PaymentStatus,
  PaymentTransactionKind,
  SettlementMethod,
} from "@prisma/client";

import type { ConfirmationPostingBooking } from "@/lib/booking-ledger-confirmation-posting";
import type { GroupChildSibling } from "@/lib/booking-ledger-group-child-plan";
import type { BookingHandBackJournal, BookingJournalCharges, UnbalancedRefundFinding } from "@/lib/member-money";

// ---------------------------------------------------------------------------
// The snapshot one booking is judged from
// ---------------------------------------------------------------------------

export type CensusLedgerLine = {
  id: string;
  side: LedgerSide;
  kind: LedgerLineKind;
  sign: number;
  quantity: number;
  unitCents: number;
  amountCents: number;
  bookingGuestId: string | null;
  nightStart: Date | null;
  nightEndExclusive: Date | null;
  anchorKind: LedgerAnchorKind;
  anchorId: string;
  settlementMethod: SettlementMethod | null;
  reversesLineId: string | null;
  postingKey: string | null;
  postedAt: Date;
};

export type BookingLedgerCensusRow = {
  booking: {
    id: string;
    status: BookingStatus;
    deletedAt: Date | null;
    organiserSettled: boolean;
    finalPriceCents: number;
    /** #4627: when the booking was created, for the JOURNAL comparison's R01 check; absent where unread. */
    createdAt?: Date;
  };
  payment: {
    id: string;
    source: PaymentSource;
    status: PaymentStatus;
    amountCents: number;
    creditAppliedCents: number;
    refundedAmountCents: number;
    changeFeeCents: number;
    additionalAmountCents: number;
    additionalPaymentStatus: string | null;
    /** #3632's settlement evidence (`INTERNET_BANKING_SETTLEMENT_EVIDENCE_SELECT`). */
    xeroInvoiceId: string | null;
    manuallyMarkedPaidAt: Date | null;
  } | null;
  /**
   * #5950: the cents of the booking's invoice its one credit note is proved to
   * have cleared because nobody had paid it (`readUnpaidInvoiceClearedCents`).
   * Null where the stored records do not prove it; absent where not read.
   */
  unpaidInvoiceClearedCents?: number | null;
  transactions: ReadonlyArray<{
    id: string;
    kind: PaymentTransactionKind;
    status: PaymentStatus;
    source: PaymentSource;
    xeroInvoiceId: string | null;
    amountCents: number;
    refundedAmountCents: number;
    reason: string | null;
    withdrawnAt: Date | null;
    createdAt: Date;
    /** #4132: the ledger's tiebreak, so "the latest" row of a kind is the one inserted last. */
    insertionSeq: number;
  }>;
  refunds: ReadonlyArray<{
    id: string;
    status: string;
    amountCents: number;
    paymentTransactionId: string | null;
  }>;
  /** Every `MemberCredit` row applied to or minted from the booking (`member-credit-booking-rows.ts`). */
  credits: ReadonlyArray<{
    id: string;
    type: CreditType;
    amountCents: number;
    sourceBookingId: string | null;
    appliedToBookingId: string | null;
    restoredFromBookingId: string | null;
    description: string;
    xeroCreditNoteId: string | null;
    /** #5204: the overpayment or prepayment that stamps a row no note covers (`UNSTAMPED_APPLIED_CREDIT`). */
    xeroCashCreditId: string | null;
  }>;
  tasks: ReadonlyArray<{
    id: string;
    kind: ManualRefundTaskKind | null;
    status: ManualRefundTaskStatus;
    amountCents: number | null;
    settlementDirection: ManualRefundTaskDirection | null;
    paymentId: string | null;
    lateCaptureApprovalIntentId: string | null;
    /** Marks an edit's or a refund request's hand-back (`isNonCancellationHandBackTask`, #3827). */
    occurrenceKey: string | null;
    /** #4848: a NULL kind is a late capture only when this is a frozen sentence (`isLateCaptureHandBackTask`). */
    reason: string;
    /** #4516 review M2: with `amountCents`, what a "Paid another way" close kept (`paidAnotherWayUnpaidCents`). */
    raisedAmountCents?: number | null;
    /** #5355: a hand-back dismissed as declined (`CLUB_KEEPS`) kept its whole amount, closed out under its id; an approved appeal's (#5740) kept nothing. */
    dismissalOutcome?: ManualRefundTaskDismissalOutcome | null;
    /** ALP-1136: what a late transfer's receipt held before it was set to 0, because the money never arrived. */
    neverArrivedReceiptCents?: number | null;
    /** #4391: names the refund request a voided note's re-confirmation is for. */
    reviewContext?: unknown;
  }>;
  modifications: ReadonlyArray<{
    id: string;
    modificationType: string;
    priceDiffCents: number;
    changeFeeCents: number;
    createdAt: Date;
    /**
     * A review closure's `PRICE_REBASE` row: the task it re-priced for and the
     * signed movement of the final price it recorded (`newData`). Null on any
     * other row.
     */
    reviewRebase: { taskId: string; movementCents: number } | null;
  }>;
  recoveryOperations: ReadonlyArray<{
    type: PaymentRecoveryOperationType;
    status: PaymentRecoveryOperationStatus;
    /** With `nextRetryAt`, whether a FAILED row is still retried (`isPaymentRecoveryOperationInFlight`). */
    attempts: number;
    nextRetryAt: Date | null;
    amountCents: number;
    /** #4117: the frozen plan, whose slices marked made are not in flight (`cardRefundOperationUnmadeCents`). */
    allocationPlan?: unknown;
    idempotencyKey: string;
    paymentId: string;
    paymentIntentId: string;
    /** With `createdAt`, which of a group joiner's debts is their oldest (`cardPaymentNamedByDebts`). */
    id: string;
    createdAt: Date;
  }>;
  /**
   * The paid path's CANCELLED event snapshot (`writePaidCancellationEvent`):
   * the refund it decided and, since #3611, the kept figure it froze for the
   * ledger. Null where there is none.
   */
  cancellation: {
    refundMethod: string | null;
    settledAmountCents: number | null;
    keptCents: number | null;
    /**
     * #4147: a capacity race's cancel (`cancelledBecause`, #4125) - what was
     * paid and what was retained, as its snapshot froze them. Its
     * `settledAmountCents` is the refund PLAN's total, not what is due back.
     * Absent on any other cancel, and on a capacity race written before #4125.
     */
    capacityRace?: { paidAmountCents: number; retainedAmountCents: number };
  } | null;
  /**
   * #4120: the booking's APPROVED refund appeals, each with what it has
   * refunded so far as the refund-requests screen reads it
   * (`readApprovedAppealOutcomes`, `approvedAppealRefundedCents`) - by card or
   * by its own completed hand-back. A declined or pending request is not here.
   * `recoveryKeys` (ALP-1200): every card refund row that is the appeal's, a
   * refund that failed later or a debt carried on included, so none in flight is
   * read as the cancellation's.
   */
  appeals: ReadonlyArray<{ id: string; refundedCents: number; recoveryKeys?: readonly string[] }>;
  /**
   * ALP-1230 (`INV-PAY-196`): the cents of a refund the app holds until an officer answers: owed, and on no task yet.
   * Never an appeal: once approved, its task is read as the cancellation's own. Absent where none waits.
   */
  heldRefundCents?: number;
  /**
   * #3854: for a child its group organiser settled, the group's settlement —
   * what its `GROUP_SETTLEMENT` lines were posted from — and whether the
   * group's one pre-#3653 refund-plan retry is still in flight. Null on any
   * other booking.
   */
  groupSettlement: {
    id: string;
    source: PaymentSource;
    status: PaymentStatus;
    /** What the settlement collected: its children's shares must add up to it. */
    amountCents: number;
    stripePaymentIntentId: string | null;
    refundPlan: unknown;
    refundRecoveryInFlight: boolean;
    /** #4851: the plan's one refund row was closed on Stuck States as paid by bank (`legacyGroupRefundPaidByBank`). */
    refundPaidByBank: boolean;
  } | null;
  /**
   * #3854 F1: what the group child planner needs to plan, in memory, the lines
   * the back-post would post on a child with none — read only for a child that
   * would otherwise be `GROUP_SETTLEMENT_OFF_LEDGER` (`isGroupSettlementOffLedger`),
   * from the same snapshot. Null on every other booking.
   */
  groupChild: {
    /** The night rows the confirmation is planned from (`planConfirmationChargeLines`). */
    pricing: ConfirmationPostingBooking;
    /** Every child of the organiser's booking that the organiser settled, this one included. */
    siblings: GroupChildSibling[];
    /** Cancelled with no paid-path CANCELLED snapshot: the organiser cancel's kept figure applies. */
    cancelledWithoutSnapshot: boolean;
    /** The kept figure the CANCELLED snapshot gives, as the back-post reads it; null where it gives none. */
    snapshotKept: { keptCents: number; policyKeptCents?: number } | null;
  } | null;
  lines: readonly CensusLedgerLine[];
  /**
   * #4627: what the member-money journal holds of this booking's charges
   * (`readBookingJournalCharges`), for the JOURNAL comparison; absent where the
   * reader did not ask.
   */
  journal?: BookingJournalCharges | null;
  /**
   * #5185 (M4d): what the journal holds of this booking's hand-backs and refund
   * debts (`readBookingHandBackJournal`), for the hand-back classes and report
   * v3; read only for a booking whose R01 is in the journal, absent otherwise.
   */
  handBacks?: BookingHandBackJournal | null;
  /** #5668: its refund debts below zero or out of balance between their members (`readUnbalancedRefundFindings`), read with `handBacks`. */
  unbalancedRefunds?: readonly UnbalancedRefundFinding[];
};
