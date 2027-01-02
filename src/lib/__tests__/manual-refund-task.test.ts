import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BookingEventType,
  ManualRefundTaskKind,
  ManualRefundTaskStatus,
  PaymentSource,
} from "@prisma/client";

/**
 * B5 (#2262) guard 4 — the cash hand-back task.
 *
 * A cancelled cash-settled booking has no card charge to reverse and no Xero
 * invoice to credit, so the cancellation raises a durable task rather than a
 * silent $0 refund. Completing the task is the ONLY moment the ledger records
 * that money went back.
 */

const mocks = vi.hoisted(() => ({
  // #4287: whether a cancellation hand-back's note stands on its own record; the payment's canonical note by default.
  cancellationHandBackNotedOnItsOwnRecord: vi.fn().mockResolvedValue(false),
  transaction: vi.fn(),
  executeRaw: vi.fn().mockResolvedValue(0),
  manualRefundTaskFindUnique: vi.fn(),
  manualRefundTaskUpdateMany: vi.fn(),
  memberCreditFindUnique: vi.fn(),
  memberCreditFindMany: vi.fn(),
  // #3191: the guest strand the per-night repair reads and writes, on the same
  // transaction as the claim.
  bookingGuestFindUnique: vi.fn(),
  bookingGuestFindMany: vi.fn(),
  bookingGuestUpdateMany: vi.fn(),
  bookingGuestNightUpdateMany: vi.fn(),
  // #3219: the booking's own headline totals, re-based from those strands in the
  // same transaction.
  bookingFindUnique: vi.fn(),
  bookingUpdateMany: vi.fn(),
  bookingModificationCreate: vi.fn(),
  applyLocalRefundAllocation: vi.fn<(...args: unknown[]) => Promise<{ transactionId: string; cents: number }[]>>(async () => []), // #4516 (M4d): the receipts it consumed
  // ALP-1136: a late transfer's receipt, and setting it to 0.
  findNeverArrivedReceipt: vi.fn(),
  takeNeverArrivedReceiptOut: vi.fn(),
  /** The payment has no other open task, unless a test names their receipts. */
  receiptsOfOtherUnpaidTasks: vi.fn(async (): Promise<string[] | undefined> => undefined),
  refuseIfOlderServerSettledSameMoney: vi.fn(),
  rereadInvoiceOfNeverArrivedTask: vi.fn(),
  queueNeverArrivedReread: vi.fn(),
  createAuditLog: vi.fn(),
  recordBookingEvent: vi.fn(),
  // #3032: the two canonical settlement paths a confirmed review amount is
  // routed down. Mocked rather than exercised here - each has its own suite -
  // so these tests assert WHICH path was taken and with what, which is the
  // decision this module owns.
  createBookingModificationCredit: vi.fn(),
  // #3791: the one give-back of applied credit (the clamp's), which a
  // credit-paid booking's share takes. Its rows and its Xero step are
  // `member-credit.test.ts`'s; here it asks the route's real `giveBackCentsOf`
  // against the applied credit a case sets (none by default) and gives that back.
  giveBackAppliedCredit: vi.fn(),
  lockMemberCreditLedger: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  // ALP-1004: the edit review's owner credit key, ordered before the by-hand cap's Payment row.
  lockBookingOwnerCreditLedger: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  appliedCredit: { cents: 0, payment: null as null | { id: string; creditAppliedCents: number } },
  // #3791: the booking as the give-back reads it, under the ledger lock.
  bookingFindUniqueOrThrow: vi.fn(),
  paymentUpdate: vi.fn(),
  bookingEventFindFirst: vi.fn(),
  manualRefundTaskFindMany: vi.fn(),
  paymentRecoveryOperationAggregate: vi.fn(),
  // #3032: the card route is no longer one opaque helper. The completion freezes
  // the allocation and persists the refund DEBT inside its own transaction, then
  // executes exactly those slices after the commit - booking-cancel's #1349
  // pattern - so the four steps are mocked separately and their ORDER is what
  // several of the tests below assert.
  planStripeRefundAllocation: vi.fn(),
  refundPaymentTransactions: vi.fn(),
  enqueueEditFinancialReviewRefundRecovery: vi.fn(),
  markEditFinancialReviewRefundRecoverySucceeded: vi.fn(),
  queueXeroBookingEditSettlement: vi.fn(),
  // `INV-PAY-101` (#3529): the bank-transfer refund note a completed
  // cancellation hand-back raises, which no edit-settlement dispatch covers.
  enqueueXeroRefundCreditNoteOperation: vi.fn(),
  enqueueXeroRefundRequestCreditNoteOperation: vi.fn(),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(),
  // #3639: the treasurer-approved late-capture refund - its capture row, its
  // refund debt, the happy-path close, the Xero correction and its audit entry.
  paymentTransactionFindUnique: vi.fn(),
  paymentTransactionFindMany: vi.fn(),
  // #4103: the refusals recorded on the payment, which move the approval's key on.
  paymentRefundFindMany: vi.fn().mockResolvedValue([]),
  // #4097: the card refund shortfall's preflight - the Payment row, and the cancel's card refund row.
  lockPaymentForRefundedTotal: vi.fn().mockResolvedValue(undefined),
  // #4516 (owner decision, 15 Nov 2026): the card disputes on a hand-back's booking, read under the dismissal's locks.
  stripeDisputeFindMany: vi.fn<(...args: unknown[]) => Promise<{ bookingId: string; stripeDisputeId: string; status: string; amountCents: number }[]>>(async () => []),
  readSupersededCaptureHeldBack: vi.fn<(...args: unknown[]) => Promise<{ byTransaction: Map<string, number>; totalCents: number }>>(async () => ({ byTransaction: new Map(), totalCents: 0 })),
  paymentRecoveryOperationFindUnique: vi.fn().mockResolvedValue(null),
  // #4104 review (MM3): the payment's card refunds Stripe failed later, owed by rows of their own.
  failedLaterRecoveryRows: vi.fn((): unknown[] => []),
  // #4154: a capacity race's own card refund rows, answered only to a query that asks for them.
  capacityRaceRecoveryRows: vi.fn((): unknown[] => []),
  // #4154 review (M1): what Stripe says a race's charge refunded, read before the transaction; and the charge's refund rows.
  capacityRaceStripeRead: vi.fn(async (): Promise<unknown> => null),
  recordedRefundsForTransaction: vi.fn(async () => 0),
  // #4159 round 4: the payment's Xero refund-note coverage, none unless a case says so.
  noteCoverage: vi.fn(async () => 0),
  paymentFindUnique: vi.fn(),
  paymentTransactionCount: vi.fn(async () => 0),
  // #3949 review M1: the Xero-by-hand alert a group child's refund to the organiser sends after the commit.
  sendAdminXeroSyncErrorAlert: vi.fn(async () => ({})),
  // #3827 (`INV-PAY-117`): the by-hand review route's pre-claim cap reads the
  // payment and the open hand-backs on the completion's own transaction.
  txPaymentFindUnique: vi.fn(),
  manualRefundTaskAggregate: vi.fn(),
  enqueueLateCaptureApprovalRefundRecovery: vi.fn(),
  markLateCaptureApprovalRefundRecoverySucceeded: vi.fn(),
  queueLateCaptureRefundCreditNote: vi.fn(),
  logAudit: vi.fn(),
  planKeptLateCaptureXeroRecord: vi.fn(),
  finishKeptLateCaptureXeroRecord: vi.fn(),
  settleKeptLateCaptureRecordOnApproval: vi.fn(),
  // #5061 follow-up (`INV-PAY-154`): the dispute hold on the payment an account credit is allocated against.
  paymentDisputedCaptureCents: vi.fn(),
}));

// #3599: the credit rows' ledger lines are posted by one sync, proved in its own
// suites and against Postgres; this suite tests what it always tested.
// #3582: an edit's and a review closure's ledger lines are posted by one sync,
// proved in its own suites and against Postgres; this suite tests what it
// always tested.
// #4516 (M4c): R05 posts on PostgreSQL (`member-money-refunds.realdb.test.ts`), not on this fake store.
// #5290: whether Stripe holds a record of the payment is read from the ledger this fake store does not model;
// every card payment here has one. The no-record route is proved on PostgreSQL (`modification-refund-prepersist`).
vi.mock("@/lib/late-cash-never-arrived", () => ({
  findNeverArrivedReceipt: mocks.findNeverArrivedReceipt,
  takeNeverArrivedReceiptOut: mocks.takeNeverArrivedReceiptOut,
  receiptsOfOtherUnpaidTasks: mocks.receiptsOfOtherUnpaidTasks,
  refuseIfOlderServerSettledSameMoney: mocks.refuseIfOlderServerSettledSameMoney,
}));
vi.mock("@/lib/late-cash-reread", () => ({ rereadInvoiceOfNeverArrivedTask: mocks.rereadInvoiceOfNeverArrivedTask, queueNeverArrivedReread: mocks.queueNeverArrivedReread }));
vi.mock("@/lib/refundable-card-intent", () => ({
  readRefundableCardIntentId: vi.fn(async () => "pi_recorded"),
  paymentHasRefundableCardIntent: vi.fn(async () => true),
  bookingHasCardToRefund: vi.fn(async (_store: unknown, booking: { payment: { source: string } | null }) => booking.payment?.source === "STRIPE"),
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postUnjournaledBookingCreditApplications: vi.fn(async () => {}),
  postMemberCreditGrant: vi.fn(async () => null),
  postRefundObligation: vi.fn(async () => null),
  withdrawRefundObligation: vi.fn(async () => false),
  closeKeptCaptureReturn: vi.fn(async () => false),
  // #4516 (M4d): R14 and the keep's reversal write the journal, not this fake store.
  postHandBackPayment: vi.fn(async () => 0),
  postBookingReceipts: vi.fn(async () => 0), // #5290: the completion's receipt catch-up, journal-only
  postKeptCapture: vi.fn(async () => false),
  reverseKeptCapture: vi.fn(async () => false),
  postHandBackCloseOut: vi.fn(async () => "posted"), // #5355: a declined hand-back's close-out
}));

vi.mock("@/lib/booking-ledger-modification-sync", () => ({
  postModificationLedgerLines: vi.fn().mockResolvedValue(undefined),
  postReviewClosureLedgerLines: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/booking-ledger-credit-sync", () => ({
  syncBookingLedgerCredits: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/booking-ledger-hand-back", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-ledger-hand-back")),
  postHandBackLedgerLine: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  paymentDisputedCaptureCents: (...a: unknown[]) => mocks.paymentDisputedCaptureCents(...(a as [])),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: (...a: unknown[]) => mocks.sendAdminXeroSyncErrorAlert(...(a as [])) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: (...a: unknown[]) => mocks.transaction(...a),
    payment: { findUnique: (...a: unknown[]) => mocks.paymentFindUnique(...a) },
    // #3949 review M1: the Xero-by-hand alert names the joiner and organiser when it can read them.
    booking: { findUnique: async () => null },
    groupBooking: { findUnique: async () => null },
    paymentRecoveryOperation: {
      updateMany: (...a: unknown[]) =>
        mocks.markLateCaptureApprovalRefundRecoverySucceeded(...a),
    },
  },
}));
// #3635: what a keep records in Xero is `late-capture-kept-xero.test.ts`'s;
// here, only WHEN the door asks for it.
vi.mock("@/lib/late-capture-kept-xero", () => ({
  planKeptLateCaptureXeroRecord: (...a: unknown[]) =>
    mocks.planKeptLateCaptureXeroRecord(...a),
  finishKeptLateCaptureXeroRecord: (...a: unknown[]) =>
    mocks.finishKeptLateCaptureXeroRecord(...a),
  // #4516 (M4d): what of the keep a document already bills (`kept-capture-billed-cents.test.ts`).
  keptCaptureBilledCents: vi.fn(async () => 0),
}));
vi.mock("@/lib/xero-kept-late-capture-invoice", () => ({
  settleKeptLateCaptureRecordOnApproval: (...a: unknown[]) =>
    mocks.settleKeptLateCaptureRecordOnApproval(...a),
}));
vi.mock("@/lib/late-capture-refund-credit-note", () => ({
  finishApprovedLateCaptureRefund: (...a: unknown[]) =>
    mocks.queueLateCaptureRefundCreditNote(...a),
}));
vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: (...args: unknown[]) => mocks.readSupersededCaptureHeldBack(...args),
}));
// ALP-1033: no open card refund row owes a charge of these payments; the card plan's hold-back is the superseded one alone.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
  (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  // #4097: the card plan's own predicate, real, so the non-card charges are its complement.
  isStripeTransaction: ((await importOriginal()) as typeof import("@/lib/payment-transactions")).isStripeTransaction,
  // ALP-1047: the late capture's approval sizes the capture's free cents with the real planner.
  planCardRefundFromLedger: ((await importOriginal()) as typeof import("@/lib/payment-transactions")).planCardRefundFromLedger,
  applyLocalRefundAllocation: (...a: unknown[]) =>
    mocks.applyLocalRefundAllocation(...a),
  lockPaymentForRefundedTotal: (...a: unknown[]) => mocks.lockPaymentForRefundedTotal(...a),
  sumRecordedRefundsForTransaction: (...a: unknown[]) => mocks.recordedRefundsForTransaction(...(a as [])),
  sumRecordedRefundsForPayment: async () => 0,
  planStripeRefundAllocation: (...a: unknown[]) =>
    mocks.planStripeRefundAllocation(...a),
  refundPaymentTransactions: (...a: unknown[]) =>
    mocks.refundPaymentTransactions(...a),
  // The real class, re-declared: the module under test compares with
  // `instanceof` against this same mocked module, so the identity matches.
  RefundAllocationRacedError: class RefundAllocationRacedError extends Error {},
  isCapturedTransactionStatus: (status: string) =>
    ["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(status),
}));
// #4159 round 3: a race's completion reads the payment's Xero note coverage first - none here; the correction suite owns it.
vi.mock("@/lib/xero-resolved-in-xero-fences", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  readResolvedRefundCreditNoteCoverage: async () => ({ coveredCents: 0, correlationKeys: [], operationIds: [], unreadableOperationIds: [], countedRows: [] }),
  sumRefundCreditNoteCoverageCents: async () => mocks.noteCoverage(),
}));
vi.mock("@/lib/capacity-race-refunded-total-correction", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  readCapacityRaceStripeRefundedForTask: (...a: unknown[]) => mocks.capacityRaceStripeRead(...(a as [])),
}));
vi.mock("@/lib/payment-recovery", () => ({
  // #3835: the status sets the card cap's debt read routes through - the real ones.
  CLAIMABLE_PAYMENT_RECOVERY_STATUSES: ["PENDING", "FAILED"],
  NON_TERMINAL_PAYMENT_RECOVERY_STATUSES: ["PENDING", "PROCESSING", "FAILED"],
  // Pure and shared with the recovery replay (#1507), so it is reproduced rather
  // than stubbed - a test that let the metadata drift would pass while a real
  // replay hit `idempotency_error`.
  buildBookingModificationRefundMetadata: (bookingId: string, reason: string) => ({
    bookingId,
    reason,
  }),
  enqueueEditFinancialReviewRefundRecovery: (...a: unknown[]) =>
    mocks.enqueueEditFinancialReviewRefundRecovery(...a),
  markEditFinancialReviewRefundRecoverySucceeded: (...a: unknown[]) =>
    mocks.markEditFinancialReviewRefundRecoverySucceeded(...a),
  enqueueLateCaptureApprovalRefundRecovery: (...a: unknown[]) =>
    mocks.enqueueLateCaptureApprovalRefundRecovery(...a),
}));
vi.mock("@/lib/xero-booking-edit-settlement", () => ({
  queueXeroBookingEditSettlement: (...a: unknown[]) =>
    mocks.queueXeroBookingEditSettlement(...a),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroRefundCreditNoteOperation: (...a: unknown[]) =>
    mocks.enqueueXeroRefundCreditNoteOperation(...a),
  kickQueuedXeroOutboxOperationsIfConnected: (...a: unknown[]) =>
    mocks.kickQueuedXeroOutboxOperationsIfConnected(...a),
  // #4516 (M4d): a keep takes its change anchor before it posts.
  lockSupplementaryInvoiceAnchor: vi.fn(async () => undefined),
}));
vi.mock("@/lib/bank-hand-back-refund-note", () => ({
  cancellationHandBackNotedOnItsOwnRecord: (...a: unknown[]) => mocks.cancellationHandBackNotedOnItsOwnRecord(...a),
}));
vi.mock("@/lib/xero-refund-request-credit-note-outbox", () => ({
  enqueueXeroRefundRequestCreditNoteOperation: (...a: unknown[]) =>
    mocks.enqueueXeroRefundRequestCreditNoteOperation(...a),
}));
vi.mock("@/lib/audit", () => ({
  createAuditLog: (...a: unknown[]) => mocks.createAuditLog(...a),
  logAudit: (...a: unknown[]) => mocks.logAudit(...a),
}));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: (...a: unknown[]) => mocks.recordBookingEvent(...a),
}));
vi.mock("@/lib/manual-booking-payment-error", () => ({
  ManualBookingPaymentError: class ManualBookingPaymentError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.name = "ManualBookingPaymentError";
      this.status = status;
    }
  },
}));
// #3791: the policy a netted share re-reads; the tier arithmetic stays real.
vi.mock("@/lib/cancellation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/cancellation")),
  loadCancellationPolicy: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("@/lib/member-credit", () => {
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  //
  // The CLASS has to be here too, and not as decoration. The module under test
  // branches on `error instanceof SchoolHasNoCreditAccountError` to tell a
  // school's missing account from any other allocation failure, so a factory
  // that stubs only the function leaves that import undefined and vitest kills
  // the whole file at import time. Throwing a bare `Error` instead would be
  // worse than the crash: the branch would silently stop matching and every
  // other failure would start reading as an operator input error, which is the
  // exact confusion the test below exists to forbid.
  //
  // Declared INSIDE the factory, because `vi.mock` is hoisted to the top of the
  // file and a class declared beside it is not initialised yet when it runs.
  // `ApiError` in the real module; a plain `Error` carrying the same `status`
  // here, because this suite asserts on the BRANCH rather than the rendering.
  class SchoolHasNoCreditAccountError extends Error {
    status = 400;
    constructor() {
      super("This booking belongs to a school, which has no account to credit.");
      this.name = "SchoolHasNoCreditAccountError";
    }
  }
  return {
    // #4517 M5b review M1: the edit review's owner key before its claim and any Payment row.
    lockBookingOwnerCreditLedger: (...a: unknown[]) => mocks.lockBookingOwnerCreditLedger(...a),
    createBookingModificationCredit: (...a: unknown[]) =>
      mocks.createBookingModificationCredit(...a),
    giveBackAppliedCredit: (...a: unknown[]) => mocks.giveBackAppliedCredit(...a),
    // #5171 review: the owner's member key the card arm takes before the Payment row.
    lockMemberCreditLedger: (...a: unknown[]) => mocks.lockMemberCreditLedger(...a),
    // #3835: the applied rows a cancelled booking's netting reads - none here.
    deriveBookingAppliedCreditCents: async () => mocks.appliedCredit.cents,
    SchoolHasNoCreditAccountError,
    requireMemberCreditRecipient: (memberId: string | null) => {
      if (!memberId) throw new SchoolHasNoCreditAccountError();
      return memberId;
    },
  };
});

import { dismissHandBackWithReason } from "@/lib/manual-refund-task-dismiss-reason";
import { resolveManualRefundTask, TASK_CHANGED_WHILE_CLOSING_MESSAGE } from "@/lib/manual-refund-task-resolution";
import { chooseEditReviewSettlementRoute } from "@/lib/edit-financial-review-settlement";
import { HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES, SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE } from "@/lib/manual-refund-task-settlement-refusal";
import { readHandBackAllocationHeldBack, readUnrowedReservedCentsOnCharge } from "@/lib/card-plan-held-back";
import { LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE } from "@/lib/late-capture-refund-approval";
import { CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE } from "@/lib/cancel-card-refund-shortfall-settle";
import { closeKeptCaptureReturn, postHandBackCloseOut, postHandBackPayment, postRefundObligation, withdrawRefundObligation } from "@/lib/member-money/doors";
import { MemberMoneyPlanError } from "@/lib/member-money";
import { APPEAL_DECLINED_DEBT_DIFFERS, HAND_BACK_CLUB_KEEPS_DEBT_DIFFERS, HAND_BACK_CLUB_KEEPS_NOT_OFFERED, HAND_BACK_DISMISS_REASON_NOT_THIS_TASK, HAND_BACK_DISMISS_REASON_REQUIRED } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { EDIT_REFUND_HAND_BACK_DISMISS_AFTER_CANCEL_MESSAGE } from "@/lib/manual-refund-task-settlement-rules";
import { DISPUTED_HAND_BACK_LOST_NOT_PAYABLE, DISPUTED_HAND_BACK_PARTLY_LOST_REFUSAL, DISPUTED_HAND_BACK_REDUCE_BEFORE_PAYING, DISPUTED_HAND_BACK_REDUCED_REFUSAL, DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE, editRefundHandBackDismissAfterCancelMessage } from "@/lib/manual-refund-task-copy";
import { GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE, REVIEW_CREDIT_DISPUTED_MESSAGE } from "@/lib/edit-financial-review-refund-refusals";
import { GROUP_ORGANISER_HAND_BACK_DISMISS_MESSAGE } from "@/lib/group-organiser-hand-back-rules";
import { completionMessage } from "@/lib/manual-refund-task-copy";
import { loadCancellationPolicy } from "@/lib/cancellation";
import logger from "@/lib/logger";
import { postHandBackLedgerLine } from "@/lib/booking-ledger-hand-back";
import { postReviewClosureLedgerLines } from "@/lib/booking-ledger-modification-sync";
// The MOCKED class — the same constructor the module under test compares
// against, so the branch is exercised rather than approximated.
import { SchoolHasNoCreditAccountError } from "@/lib/member-credit";
import { XeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { requireCalendarDate } from "@/lib/club-time";
// NOT mocked: the Stripe key prefix is the exactly-once boundary this suite is
// about, so it is asserted against the real builder rather than a stub that
// could agree with a wrong caller.
import { bookingCancelCardRefundRecoveryWhere, buildEditFinancialReviewRefundStripeKeyPrefix } from "@/lib/payment-recovery-keys";
import { deletedBookingModificationRefundReason } from "@/lib/deleted-booking-modification-payment";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { requireClubTimeZone } from "@/lib/club-time/zone";
import { REVIEW_CANCELLATION_ORGANISER_PAID_BY_BANK_MESSAGE, REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE, REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE } from "@/lib/edit-financial-review-refund-refusals";

const tx = {
  xeroSyncOperation: {
    findMany: vi.fn(async (): Promise<{ id: string }[]> => []),
    updateMany: vi.fn(async () => ({ count: 1 })),
  },
  // #3582: an edit review's completion takes lock(1) first, before its claim.
  $executeRaw: (...a: unknown[]) => mocks.executeRaw(...a),
  // #3639: the late capture a treasurer-approval task refunds, read before the claim.
  paymentTransaction: {
    findUnique: (...a: unknown[]) => mocks.paymentTransactionFindUnique(...a),
    // #3639: the #2700 hand-back's capture, found by its frozen reason sentence.
    findMany: (...a: unknown[]) => mocks.paymentTransactionFindMany(...a),
    // #3949: a group child's mirror route is taken only where no transaction backs the payment.
    count: (...a: unknown[]) => mocks.paymentTransactionCount(...(a as [])),
  },
  paymentRefund: { findMany: (...a: unknown[]) => mocks.paymentRefundFindMany(...a) },
  stripeDispute: { findMany: (...a: unknown[]) => mocks.stripeDisputeFindMany(...a) },
  refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
  manualRefundTask: {
    findUnique: (...a: unknown[]) => mocks.manualRefundTaskFindUnique(...a),
    updateMany: (...a: unknown[]) => mocks.manualRefundTaskUpdateMany(...a),
    aggregate: (...a: unknown[]) => mocks.manualRefundTaskAggregate(...a),
    // #3835: the sibling reviews a cancelled booking's captured share nets across.
    findMany: (...a: unknown[]) => mocks.manualRefundTaskFindMany(...a),
  },
  // #3835: what those siblings sent back to the card.
  paymentRecoveryOperation: {
    aggregate: (...a: unknown[]) => mocks.paymentRecoveryOperationAggregate(...a),
    // #3924 round 4 (M7): the siblings' refund debts, read row by row so a
    // paid-another-way close for less counts only what it paid back.
    // #4097, #4104 review (MM3): the shortfall's preflight reads the cancel's card
    // refund row and the payment's failed-later rows in one query (`where.OR`).
    findMany: vi.fn(async (args?: { where?: { OR?: Array<{ paymentId?: string; bookingId?: string; idempotencyKey?: unknown; OR?: Array<{ idempotencyKey?: unknown }> }> } }) => {
      if (!args?.where?.OR) return [];
      // Read through any LIKE escaping (#4158's `exactPrefix`), so an arm is recognised however it is spelled.
      const prefixOf = (key: unknown) => String((key as { startsWith?: string } | undefined)?.startsWith ?? "").replace(/\\(.)/g, "$1");
      // #4147/#4154: the booking's own cancel rows are ONE arm (`bookingCancelCardRefundRecoveryWhere`), nesting the member
      // cancel's key and the capacity race's prefix; each is answered only when the query asks for it.
      const ownArm = args.where.OR.find((arm) => arm.bookingId === "booking-1" && Array.isArray(arm.OR));
      const asksCancel = ownArm?.OR?.some((each) => each.idempotencyKey === "booking_cancel_refund_recovery_booking-1") ?? false;
      const asksCapacityRace = ownArm?.OR?.some((each) => prefixOf(each.idempotencyKey) === "capacity_claim_failed_refund_recovery_booking-1_") ?? false;
      const asksFailedLater = args.where.OR.some(
        (arm) => arm.paymentId === "payment-1" && prefixOf(arm.idempotencyKey) === "card_refund_failed_later_",
      );
      const cancelRow = asksCancel ? await mocks.paymentRecoveryOperationFindUnique(args) : null;
      const keyed = (rows: unknown[], idempotencyKey: string) => rows.map((row) => ({ idempotencyKey, ...(row as object) }));
      return [
        ...(cancelRow ? keyed([cancelRow], "booking_cancel_refund_recovery_booking-1") : []),
        ...(asksCapacityRace ? keyed(mocks.capacityRaceRecoveryRows(), "capacity_claim_failed_refund_recovery_booking-1_pi_race") : []),
        ...(asksFailedLater ? keyed(mocks.failedLaterRecoveryRows(), "card_refund_failed_later_re_1") : []),
      ];
    }),
    findUnique: (...a: unknown[]) => mocks.paymentRecoveryOperationFindUnique(...a),
  },
  // #3032: the anchor-taken check (owner decision D-3032-1) reads this inside
  // the same transaction, before the claim.
  memberCredit: {
    findUnique: (...a: unknown[]) => mocks.memberCreditFindUnique(...a),
    // #3372: the cancellation-restore query (`cancellationCreditRestoreWhere`).
    findMany: (...a: unknown[]) => mocks.memberCreditFindMany(...a),
    aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }),
  },
  // #3191: the strand whose blank nights a settle may fill in.
  bookingGuest: {
    findUnique: (...a: unknown[]) => mocks.bookingGuestFindUnique(...a),
    // #3498: the settle path reads EVERY strand the item names, so it reads the
    // list rather than one guest. The default below answers from the same
    // fixture `bookingGuestFindUnique` does, so every existing case here keeps
    // describing the single-strand review it was written for.
    findMany: (...a: unknown[]) => mocks.bookingGuestFindMany(...a),
    updateMany: (...a: unknown[]) => mocks.bookingGuestUpdateMany(...a),
  },
  bookingGuestNight: {
    updateMany: (...a: unknown[]) => mocks.bookingGuestNightUpdateMany(...a),
    findMany: vi.fn().mockResolvedValue([]),
  },
  // #3276: the re-base records the promotion build-up over the strands' nights.
  bookingGuestNightAdjustment: {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  promoRedemption: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
  // #3219: the booking whose four money columns move with the strands.
  booking: {
    findUnique: (...a: unknown[]) => mocks.bookingFindUnique(...a),
    findUniqueOrThrow: (...a: unknown[]) => mocks.bookingFindUniqueOrThrow(...a),
    updateMany: (...a: unknown[]) => mocks.bookingUpdateMany(...a),
  },
  // #3791: the mirror a give-back lowers.
  payment: {
    update: (...a: unknown[]) => mocks.paymentUpdate(...a),
    // ALP-1004: a read selecting the card refund rows gets them, as Prisma returns a selected relation (none unless given).
    findUnique: async (...a: unknown[]) => {
      const row = await mocks.txPaymentFindUnique(...a);
      const wantsRecovery = (a[0] as { select?: { recoveryOperations?: unknown } } | undefined)?.select?.recoveryOperations;
      return row && wantsRecovery && !("recoveryOperations" in row) ? { ...row, dashboardRefundAnswers: [], recoveryOperations: [] } : row;
    },
    // #3949: the group child's mirror, re-read under its row lock before the write.
    findUniqueOrThrow: (...a: unknown[]) => mocks.txPaymentFindUnique(...a),
    // #3980 review round 2 F4: a re-price claims the closure's unlinked invoice.
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
  },
  // #3219: the booking's OWN history, which is where a re-base has to be
  // readable from - D1 lets a later cancellation refund less than the member
  // paid, so "why did I only get $120 back?" is answered here.
  bookingModification: {
    create: (...a: unknown[]) => mocks.bookingModificationCreate(...a),
    // #3791: the review re-prices a later review's unpaid limit reads.
    findMany: vi.fn().mockResolvedValue([]),
    // #3809's marker (`bookingReducedThroughCreditGiveBack`): none here.
    findFirst: vi.fn().mockResolvedValue(null),
  },
  // #3791: what a netted or limited give-back reads of earlier reviews and
  // the cancellation - none of either unless a case installs some.
  bookingEvent: { findFirst: (...a: unknown[]) => mocks.bookingEventFindFirst(...a) },
  // #3949 review round 3: whether the organiser's group cancel is mid-way (no group by default).
  groupBooking: { findUnique: vi.fn(async () => null) },
};

/**
 * #3219: the booking as this transaction can see it, with its headline totals
 * FROZEN where a parked edit left them and its strands saying something else.
 *
 * `guest-1` is read back at whatever value the strand write has just put there,
 * which is what makes the re-base a recomputation of the rows this transaction
 * wrote rather than an arithmetic on a stored number. It is also what pins the
 * ORDER: read the booking before the strand write and `guest-1` comes back at
 * its pre-repair value, so the sums below stop matching.
 *
 * `guest-2` is a second strand this settle never touches. Without it the
 * headline would equal one strand's total and a writer that copied the strand
 * instead of summing the booking would pass.
 */
function frozenBooking(overrides?: Record<string, unknown>) {
  const written = mocks.bookingGuestUpdateMany.mock.calls.at(-1)?.[0] as
    | { data: { priceCents: number } }
    | undefined;
  const guestOneTotal = written?.data.priceCents ?? 10_000;
  return {
    id: "booking-1",
    memberId: "member-1",
    lodgeId: null,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    checkOut: new Date("2026-08-03T00:00:00.000Z"),
    totalPriceCents: 24_000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    finalPriceCents: 24_000,
    // No promotion on the default booking, so `recalculateBookingPromo` answers
    // zero without reading anything. The promotion cases install their own.
    promoRedemptions: [],
    nightAdjustments: [],
    guests: [
      {
        id: "guest-1",
        priceCents: guestOneTotal,
        memberId: "member-1",
        isMember: true,
        stayStart: null,
        stayEnd: null,
        // The strand's rows AS THIS TRANSACTION HAS JUST LEFT THEM: the night
        // that always carried $40.00, and the one the officer has just priced.
        // They reconcile to the strand's total by construction, which is what
        // `INV-MOD-028` requires before the booking may be re-priced from them.
        nights: [
          {
            id: "guest-1-night-1",
            stayDate: new Date("2026-08-01T00:00:00.000Z"),
            priceCents: 4_000,
            priceSource: "SOLD",
          },
          {
            id: "guest-1-night-2",
            stayDate: new Date("2026-08-02T00:00:00.000Z"),
            priceCents: guestOneTotal - 4_000,
            priceSource: "SOLD",
          },
        ],
      },
      {
        id: "guest-2",
        priceCents: 8_000,
        memberId: null,
        isMember: false,
        stayStart: null,
        stayEnd: null,
        nights: [
          {
            id: "guest-2-night-1",
            stayDate: new Date("2026-08-01T00:00:00.000Z"),
            priceCents: 4_000,
            priceSource: "SOLD",
          },
          {
            id: "guest-2-night-2",
            stayDate: new Date("2026-08-02T00:00:00.000Z"),
            priceCents: 4_000,
            priceSource: "SOLD",
          },
        ],
      },
    ],
    ...overrides,
  };
}

/**
 * #3219 D2: install a strand that HAS a blank night, so this review's price
 * boxes are offered and the officer must fill them in.
 *
 * The default fixture below is a strand with NO blanks, because D2 makes an
 * unfilled box a refusal: a review with boxes cannot be closed without them, so
 * every case here that legitimately closes with `recordedNightPrices: null` is
 * one whose boxes are not offered at all.
 */
function offerUnpricedNight() {
  mocks.bookingGuestFindUnique.mockResolvedValue({
    id: "guest-1",
    priceCents: 10_000,
    nights: [
      { stayDate: new Date("2026-08-01T00:00:00.000Z"), priceCents: 4_000 },
      { stayDate: new Date("2026-08-02T00:00:00.000Z"), priceCents: null },
    ],
  });
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.readSupersededCaptureHeldBack.mockResolvedValue({ byTransaction: new Map(), totalCents: 0 });
    mocks.paymentDisputedCaptureCents.mockResolvedValue({ cents: 0, disputes: [] });
    mocks.appliedCredit.cents = 0;
  mocks.appliedCredit.payment = null;
  mocks.giveBackAppliedCredit.mockImplementation(
    async ({ giveBackCentsOf }: { giveBackCentsOf: (applied: number, payment: unknown) => Promise<number> }) => {
      const { cents, payment } = mocks.appliedCredit;
      const givenBackCents = Math.max(0, Math.min(cents, await giveBackCentsOf(cents, payment)));
      return { appliedCreditCents: cents, givenBackCents, payment };
    },
  );
  mocks.bookingFindUniqueOrThrow.mockResolvedValue({
    status: "PAID",
    finalPriceCents: 24_000,
    checkIn: new Date("2026-08-01T00:00:00.000Z"),
    lodgeId: "lodge-1",
  });
  mocks.paymentUpdate.mockResolvedValue({});
  // #3827: plenty of unpromised cash unless a test says otherwise.
  mocks.txPaymentFindUnique.mockResolvedValue({
    id: "payment-1",
    status: "SUCCEEDED",
    amountCents: 50000,
    refundedAmountCents: 0,
  });
  mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: null } });
  mocks.bookingEventFindFirst.mockResolvedValue(null);
  mocks.manualRefundTaskFindMany.mockResolvedValue([]);
  mocks.noteCoverage.mockResolvedValue(0);
  mocks.paymentRecoveryOperationAggregate.mockResolvedValue({ _sum: { amountCents: null } });
  mocks.planKeptLateCaptureXeroRecord.mockResolvedValue({ kind: "none" });
  mocks.finishKeptLateCaptureXeroRecord.mockResolvedValue(undefined);
  mocks.settleKeptLateCaptureRecordOnApproval.mockResolvedValue(undefined);
  mocks.transaction.mockImplementation(
    async (fn: (store: typeof tx) => Promise<unknown>) => fn(tx)
  );
  mocks.manualRefundTaskFindUnique.mockResolvedValue({
    id: "task-1",
    bookingId: "booking-1",
    paymentId: "payment-1",
    amountCents: 9000,
    raisedAmountCents: 9000,
    kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
    status: ManualRefundTaskStatus.OPEN,
    // #3032: the completion reads the booking's own status and its primary Xero
    // invoice id so it can queue the credit note. A legacy hand-back carries
    // neither route nor anchor, so nothing is queued for it - which is what the
    // legacy test below pins.
    booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: null },
  });
  mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });
  mocks.stripeDisputeFindMany.mockResolvedValue([]); // #4516: no card dispute unless a case records one
  // The anchor is free unless a test says otherwise.
  mocks.memberCreditFindUnique.mockResolvedValue(null);
  mocks.memberCreditFindMany.mockResolvedValue([]);
  // #3032 card-route defaults: plenty of captured headroom, one slice, and a
  // refund that issues. Every case that cares overrides one of these.
  mocks.planStripeRefundAllocation.mockResolvedValue({
    slices: [{ paymentTransactionId: "txn-1", amountCents: 7300 }],
    plannedAmountCents: 7300,
    totalRefundableCents: 50000,
  });
  mocks.refundPaymentTransactions.mockResolvedValue({
    refunds: [{ paymentIntentId: "pi_1", refundId: "re_test", amountCents: 7300 }],
    totalRefundedAmountCents: 7300,
  });
  mocks.enqueueEditFinancialReviewRefundRecovery.mockResolvedValue({ id: "rec-1" });
  mocks.markEditFinancialReviewRefundRecoverySucceeded.mockResolvedValue({ count: 1 });
  // The real dispatcher answers with the classification PLUS what the accounting
  // ask did about it (#3170 fix round, F2). Every fixture here is a REFUND, which
  // queues a credit note rather than a supplementary invoice.
  mocks.queueXeroBookingEditSettlement.mockResolvedValue({
    supplementaryInvoice: "none",
  });
  mocks.enqueueXeroRefundCreditNoteOperation.mockResolvedValue({
    queueOperationId: "op-refund-1",
    message: "queued",
  });
  mocks.enqueueXeroRefundRequestCreditNoteOperation.mockResolvedValue({
    queueOperationId: "op-request-note-1",
    message: "queued",
  });
  mocks.kickQueuedXeroOutboxOperationsIfConnected.mockResolvedValue(null);
  /*
    #3219 D2: by default the strand is FULLY PRICED, so this review offers no
    price boxes and closes exactly as it always did. That is the majority case
    here and it is why most of these tests still send `recordedNightPrices:
    null`. A case that needs the boxes calls `offerUnpricedNight()`, and is then
    bound by D2: it may not close them blank.
  */
  mocks.bookingGuestFindUnique.mockResolvedValue({
    id: "guest-1",
    priceCents: 10_000,
    nights: [
      { stayDate: new Date("2026-08-01T00:00:00.000Z"), priceCents: 4_000 },
      { stayDate: new Date("2026-08-02T00:00:00.000Z"), priceCents: 6_000 },
    ],
  });
  mocks.bookingGuestFindMany.mockImplementation(async () => {
    const guest = await mocks.bookingGuestFindUnique();
    return guest ? [guest] : [];
  });
  mocks.bookingGuestUpdateMany.mockResolvedValue({ count: 1 });
  mocks.bookingGuestNightUpdateMany.mockResolvedValue({ count: 1 });
  // #3219: read fresh on every call so it reflects the strand write this
  // transaction has just made.
  mocks.bookingFindUnique.mockImplementation(async () => frozenBooking());
  mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
  mocks.bookingModificationCreate.mockResolvedValue({ id: "mod-rebase-1" });
});

describe("resolveManualRefundTask", () => {
  it("releases only the organiser notes bound to the completed hand-back, after claiming the task", async () => {
    tx.xeroSyncOperation.findMany.mockResolvedValueOnce([{ id: "extra-refund" }, { id: "share-refund" }]);
    await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(tx.xeroSyncOperation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {
      queueType: "ORGANISER_EXTRA_ADJUSTMENT", status: "WAITING_PAYMENT", requestPayload: { path: ["handBackTaskId"], equals: "task-1" },
    } }));
    expect(tx.xeroSyncOperation.updateMany).toHaveBeenCalledExactlyOnceWith({ where: { id: { in: ["extra-refund", "share-refund"] }, status: "WAITING_PAYMENT" }, data: { status: "PENDING" } });
    expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(tx.xeroSyncOperation.updateMany.mock.invocationCallOrder[0]!);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("reads a live superseded capture after the claim and keeps its charge out of the hand-back (#4872)", async () => {
    const held = new Map([["txn-superseded", 6_500]]);
    mocks.readSupersededCaptureHeldBack.mockResolvedValueOnce({ byTransaction: held, totalCents: 6_500 });
    mocks.receiptsOfOtherUnpaidTasks.mockResolvedValueOnce(["txn-late"]);

    await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);

    expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.readSupersededCaptureHeldBack.mock.invocationCallOrder[0]!);
    expect(mocks.readSupersededCaptureHeldBack.mock.invocationCallOrder[0]).toBeLessThan(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]!);
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder.at(-1)).toBeLessThan(mocks.readSupersededCaptureHeldBack.mock.invocationCallOrder[0]!);
    // ALP-1136: and goes last on the receipts other open tasks were raised with.
    expect(mocks.receiptsOfOtherUnpaidTasks).toHaveBeenCalledExactlyOnceWith(tx, { taskId: "task-1", paymentId: "payment-1" });
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ deferTransactionIds: ["txn-late"] }));
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({
      paymentId: "payment-1",
      amountCents: 9000,
      heldBackByTransaction: held,
    }));
  });

  // ALP-1061 (`INV-PAY-129`, `INV-PAY-150`): a cancellation's own hand-back is completed under lock(1), so its allocation
  // leaves alone the cash open card refund rows owe, as the cancel that sized it did; not only a card shortfall part.
  // MUTATION: pass `Boolean(settlementRoute.cardShortfall)` in place of `holdsGlobalLock` as the flag and this reads `false`.
  it("ALP-1061: a cancellation's own hand-back marked paid back allocates past the cash open card refund rows owe", async () => {
    const held = new Map([["txn-card", 5_000]]);
    vi.mocked(readHandBackAllocationHeldBack).mockResolvedValueOnce({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: held, owedHeldCents: 5_000 });

    await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);

    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
    expect(readHandBackAllocationHeldBack).toHaveBeenCalledExactlyOnceWith(tx, "payment-1", true);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", amountCents: 9000, heldBackByTransaction: held }));
  });

  // MUTATION: drop the local-allocation arm of `settlementWriteRefusal` and these are told the amount was never captured
  // (400). Review F2, F3: each names the way out its own task has, never a wait (`dismissOffersRaisedInError`).
  describe("ALP-1061: refused for want of the cash an open card refund row owes, it names that refund and the task's way out", () => {
    const owedRefusal = async () => {
      vi.mocked(readHandBackAllocationHeldBack).mockResolvedValueOnce({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: new Map([["txn-card", 5_000]]), owedHeldCents: 5_000 });
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));
    };
    const complete = (confirmedAmountCents: number | null = null, note: string | null = null) => resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note, actingMemberId: "admin-1", confirmedAmountCents, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);

    // MUTATION: name "treasurer" for every hand-back in the completion and this one is never told to dismiss it.
    it("a cancellation's own hand-back: dismiss it as raised in error if that card refund already pays it", async () => {
      await owedRefusal();
      await expect(complete()).rejects.toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES["dismiss-as-raised-in-error"] });
      expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    });

    // Its amount is fixed and its Dismiss refused once the booking is cancelled (`INV-PAY-117`), so the treasurer.
    // MUTATION: drop the booking's cancelled status from the `dismissOffersRaisedInError` call and this is told to dismiss.
    it("an edit's refund on a cancelled booking: the treasurer, never a Dismiss that is refused", async () => {
      mocks.manualRefundTaskFindUnique.mockResolvedValue({ ...(await mocks.manualRefundTaskFindUnique()), amountCents: 5000, raisedAmountCents: 5000, occurrenceKey: "edit-refund-hand-back:mod-1" });
      await owedRefusal();
      await expect(complete()).rejects.toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES.treasurer });
    });

    // An edit review prices its own amount, so it is told to lower it, as its account credit is.
    // MUTATION: drop the `isEditReview` arm and an edit review is told to dismiss itself as raised in error.
    it("an edit review settled by hand: lower the amount and complete it again", async () => {
      mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
      await owedRefusal();
      await expect(complete(9000, "Priced from the June invoice: two nights at $45.")).rejects.toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES["lower-the-amount"] });
    });
  });

  it("rolls the hand-back back when the hold-back leaves too little to allocate (#4872)", async () => {
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund exceeds captured amount"));

    await expect(resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST)).rejects.toThrow(/exceeds captured/);
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("tells the officer a replaced card payment's refund is still in progress, not that the money was never captured (#4872 review)", async () => {
    const completeIt = () => resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
    mocks.readSupersededCaptureHeldBack.mockResolvedValueOnce({ byTransaction: new Map([["txn-superseded", 6_500]]), totalCents: 6_500 });
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

    await expect(completeIt()).rejects.toMatchObject({
      message: "Part of this payment is still being refunded on a card payment that was replaced. Try again once that refund has completed.",
      status: 409,
    });
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();

    // CONTROL: with no hold-back the same refusal still says the amount is too high.
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));
    await expect(completeIt()).rejects.toThrow(/more than was ever captured/);
  });

  it("dismissal never releases organiser refund notes for money that was not handed back", async () => {
    // #4516: organiser-extra raced cash still dismisses; a journal hand-back's dismissal is refused below.
    mocks.manualRefundTaskFindUnique.mockResolvedValue({ ...(await mocks.manualRefundTaskFindUnique()), occurrenceKey: "edit-refund-hand-back:organiser-extra-mod-1", booking: { memberId: "member-1", lodgeId: "lodge-1", status: "PAID", payment: null } });
    await resolveManualRefundTask({ taskId: "task-1", resolution: "dismissed", note: "Not transferred", actingMemberId: "admin-1", recordedNightPrices: null }, CLUB_FORMAT_TEST);
    expect(tx.xeroSyncOperation.findMany).not.toHaveBeenCalled();
    expect(tx.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
  });

  it("completing writes the ledger allocation and the REFUNDED booking event — that is when the money is recorded as returned", async () => {
    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "cash handed back",
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-1",
      amountCents: 9000,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        type: "REFUNDED",
        amountCents: 9000,
        reason: "manual_refund_completed",
      })
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.manual-refund-task.complete",
        category: "payment",
      }),
      tx
    );
  });

  it("#5355 (owner decisions, 14 and 15 Nov 2026): a cash hand-back's dismissal with no reason is refused (400) and writes nothing", async () => {
    await expect(resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "member asked us to keep it",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    expect(vi.mocked(postHandBackPayment)).not.toHaveBeenCalled();
  });

  // #5355 (owner decisions, 14 and 15 Nov 2026): a real bank or cash hand-back the journal holds as a debt is dismissed
  // only with the reason it records (`withDismissReason`). MUTATION: dropping the reason check in `withDismissReason`
  // fails every "refuses" case here, because the claim then writes DISMISSED. Owner decision, 15 Nov 2026: a card
  // shortfall's part to check keeps its plain dismissal; MUTATION: asking it a reason fails the "dismisses" cases.
  describe("#4516, #5355: a real bank or cash hand-back's dismissal needs its reason, a part to check and every other kind keep their dismissal", () => {
    const dismissTask = (dismissReason: "club-keeps" | "raised-in-error" | "never-arrived" | null = null) => resolveManualRefundTask({
      taskId: "task-1", resolution: "dismissed", note: "member said keep it", actingMemberId: "admin-1", recordedNightPrices: null, dismissReason,
    }, CLUB_FORMAT_TEST);
    const withFacts = async (facts: Record<string, unknown>) =>
      mocks.manualRefundTaskFindUnique.mockResolvedValue({ ...(await mocks.manualRefundTaskFindUnique()), ...facts });

    it.each([
      ["a cash cancellation's hand-back", { occurrenceKey: null }],
      ["a legacy row with no kind", { kind: null, occurrenceKey: null, reason: "Booking booking-1 cancelled" }],
      ["a card shortfall's bank part", { occurrenceKey: "cancel-card-shortfall:booking-1" }],
      ["an edit hand-back on a live booking", { occurrenceKey: "edit-refund-hand-back:mod-1", booking: { memberId: "member-1", lodgeId: "lodge-1", status: "PAID", payment: null } }],
      ["a refund request's bank part", { occurrenceKey: "refund-request-hand-back:req-1" }],
    ])("refuses %s with no reason (400), before the claim, writing nothing", async (_label, facts) => {
      await withFacts(facts);

      await expect(dismissTask()).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      expect(vi.mocked(postRefundObligation)).not.toHaveBeenCalled();
      expect(vi.mocked(postHandBackPayment)).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it.each([
      ["organiser-extra raced cash", { occurrenceKey: "edit-refund-hand-back:organiser-extra-mod-1", booking: { memberId: "member-1", lodgeId: "lodge-1", status: "PAID", payment: null } }],
      ["a part-payment review", { partPaymentReviewPaymentId: "payment-1", amountCents: null, raisedAmountCents: null }],
    ])("CONTROL: still dismisses %s, withdrawing nothing", async (_label, facts) => {
      await withFacts(facts);

      await dismissTask();

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED }) }),
      );
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it.each([
      ["a card shortfall's part to check", { occurrenceKey: "cancel-card-shortfall:booking-1:check" }],
      ["a capacity race's part to check", { occurrenceKey: "cancel-card-shortfall:booking-1:capacity-race:pi_race:check" }],
    ])("#4516 (owner decision, 15 Nov 2026): dismisses %s, Payment row before the claim, then withdraws its R05 exactly", async (_label, facts) => {
      await withFacts(facts);

      await dismissTask();

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED }) }),
      );
      // lock(1), then the booking row, then the Payment row, then the claim: completion's order.
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      // MUTATION: deleting `withdrawDismissedCheckPartDebt` leaves the debt open on a closed task, and fails here.
      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
        bookingId: "booking-1", scope: "hand-back", id: "task-1", actorMemberId: "admin-1",
      }));
      expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(withdrawRefundObligation).mock.invocationCallOrder[0]!);
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: "booking-payment.manual-refund-task.dismiss" }), tx);
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(vi.mocked(postHandBackPayment)).not.toHaveBeenCalled();
    });

    it("#4516: a part to check whose claim is lost withdraws nothing", async () => {
      await withFacts({ occurrenceKey: "cancel-card-shortfall:booking-1:check" });
      mocks.manualRefundTaskUpdateMany.mockResolvedValueOnce({ count: 0 });

      await expect(dismissTask()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/changed while you were closing it/) });

      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    // #4516 (owner decision, 15 Nov 2026): a disputed card payment's hand-back (#5061) is dismissed only once every
    // dispute on its booking is lost. MUTATIONS: dropping the lost requirement fails the open, won and mixed cases;
    // refusing it again fails the lost case; reading the disputes before the Payment row fails the order assertion.
    const dispute = (status: string, id = "dp_1", amountCents = 9000, paymentId: string | null = "payment-1") => ({ bookingId: "booking-1", stripeDisputeId: id, status, amountCents, paymentId });

    it("#4516: dismisses a disputed card payment's hand-back once its dispute is lost: Payment row, then the disputes re-read, then the claim, then its R05 withdrawn", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST")]);

      await dismissTask();

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED }) }),
      );
      expect(mocks.stripeDisputeFindMany).toHaveBeenCalledTimes(1);
      expect(mocks.stripeDisputeFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: { in: ["booking-1"] } } }));
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeLessThan(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!);
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.stripeDisputeFindMany.mock.invocationCallOrder[0]!);
      expect(mocks.stripeDisputeFindMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
        bookingId: "booking-1", scope: "hand-back", id: "task-1", actorMemberId: "admin-1",
      }));
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it.each([
      ["open", [dispute("OPEN")], /while the card payment's dispute is open: the club may still owe it/],
      ["won", [dispute("WON")], /the card payment's dispute was won, so the club still owes it/],
      ["closed with no funds taken", [dispute("CLOSED_OTHER")], /the card payment's dispute was closed with no funds taken, so the club still owes it/],
      ["lost on one charge, open on another", [dispute("LOST", "dp_1"), dispute("OPEN", "dp_2")], /while the card payment's dispute is open/],
      // Review (High): the lost cents must cover the $90.00 task; the cardholder has only what the bank took back.
      ["lost for less than the refund", [dispute("LOST", "dp_1", 5000)], /the lost card dispute covered only part of it/],
      ["lost for less, won on the rest", [dispute("LOST", "dp_1", 5000), dispute("WON", "dp_2", 4000)], /the lost card dispute covered only part of it/],
    ])("#4516: refuses a disputed card payment's hand-back while its dispute is %s, before the claim, writing nothing", async (_label, disputes, message) => {
      mocks.stripeDisputeFindMany.mockResolvedValue(disputes);

      await expect(dismissTask()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(message) });

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it("#4516 (review): a lost group-settlement dispute filed on the booking (no payment) is not this task's: it asks the reason", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST", "dp_settlement", 100_000, null)]);

      await expect(dismissTask()).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it("#4516 (owner decision, 15 Nov 2026, comment 6893252570): lost for part, Dismiss is refused and says to reduce it instead", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST", "dp_1", 3000)]);

      await expect(dismissTask()).rejects.toMatchObject({ status: 409, message: DISPUTED_HAND_BACK_PARTLY_LOST_REFUSAL });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("#4516: once a lost dispute has reduced it, Dismiss is refused and says the rest is still owed", async () => {
      await withFacts({ amountCents: 6000, raisedAmountCents: 9000 });
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST", "dp_1", 3000)]);

      await expect(dismissTask()).rejects.toMatchObject({ status: 409, message: DISPUTED_HAND_BACK_REDUCED_REFUSAL });
    });

    it("#4516: reduced, then the rest lost too: it dismisses, withdrawing the debt's open rest (a reduced debt is no longer whole)", async () => {
      await withFacts({ amountCents: 6000, raisedAmountCents: 9000 });
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST", "dp_1", 3000), dispute("LOST", "dp_2", 6000)]);

      await dismissTask();

      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
        scope: "hand-back", id: "task-1", part: expect.objectContaining({ amountCents: "open", debtorRead: "booking-row" }),
      }));
    });

    it.each([
      ["lost for part (reduce it first)", [dispute("LOST", "dp_1", 3000)], DISPUTED_HAND_BACK_REDUCE_BEFORE_PAYING],
      ["lost for all of it (dismiss it instead)", [dispute("LOST", "dp_1", 9000)], DISPUTED_HAND_BACK_LOST_NOT_PAYABLE],
      // #4516 review (delta check): lost on one charge while another dispute on the same payment is still open.
      ["lost on one charge while another is still open (wait for it)", [dispute("LOST", "dp_1", 3000), dispute("OPEN", "dp_2", 2000)], DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE],
    ])("#4516 review: Mark paid is refused while a card dispute is %s, so the lost part is never paid twice", async (_label, disputes, message) => {
      mocks.stripeDisputeFindMany.mockResolvedValue(disputes);
      await expect(resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST))
        .rejects.toMatchObject({ status: 409, message });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it("CONTROL: while the dispute is open, Mark paid is allowed (the club may still owe it)", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("OPEN")]);
      await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.COMPLETED }) }));
    });

    it("#4516: a lost dispute covering the refund dismisses even beside a won one on another charge", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("WON", "dp_1", 1000), dispute("LOST", "dp_2", 9000)]);

      await dismissTask();

      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledTimes(1);
    });

    // #4516 (owner decision, 18 Nov 2026, comment 6951152823): a dispute-held edit's hand-back (#5151) follows the same
    // rule as a cancellation's. MUTATIONS: narrowing the rule back to cancellations fails every case below.
    const EDIT = { occurrenceKey: "edit-refund-hand-back:mod-1", booking: { memberId: "member-1", lodgeId: "lodge-1", status: "PAID", payment: null } };
    const APPEAL = { occurrenceKey: "refund-request-hand-back:req-1" };

    it("#4516 (owner, 18 Nov 2026): an edit's hand-back whose lost dispute covers it dismisses: Payment row, disputes, claim, R05 withdrawn", async () => {
      await withFacts(EDIT);
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST")]);

      await dismissTask();

      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.stripeDisputeFindMany.mock.invocationCallOrder[0]!);
      expect(mocks.stripeDisputeFindMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({ scope: "hand-back", id: "task-1" }));
    });

    it.each([
      ["open", [dispute("OPEN")], /while the card payment's dispute is open/],
      ["won", [dispute("WON")], /the card payment's dispute was won, so the club still owes it/],
      ["lost for part", [dispute("LOST", "dp_1", 3000)], DISPUTED_HAND_BACK_PARTLY_LOST_REFUSAL],
    ])("#4516 (owner, 18 Nov 2026): an edit's hand-back refuses Dismiss while its dispute is %s, writing nothing", async (_label, disputes, message) => {
      await withFacts(EDIT);
      mocks.stripeDisputeFindMany.mockResolvedValue(disputes);

      await expect(dismissTask()).rejects.toMatchObject({ status: 409, message: typeof message === "string" ? message : expect.stringMatching(message) });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it.each([
      ["lost for part (reduce it first)", [dispute("LOST", "dp_1", 3000)], DISPUTED_HAND_BACK_REDUCE_BEFORE_PAYING],
      ["lost for all of it (dismiss it instead)", [dispute("LOST", "dp_1", 9000)], DISPUTED_HAND_BACK_LOST_NOT_PAYABLE],
      ["lost on one charge while another is still open", [dispute("LOST", "dp_1", 3000), dispute("OPEN", "dp_2", 2000)], DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE],
    ])("#4516 (owner, 18 Nov 2026): Mark paid on an edit's hand-back is refused while its dispute is %s", async (_label, disputes, message) => {
      await withFacts(EDIT);
      mocks.stripeDisputeFindMany.mockResolvedValue(disputes);
      await expect(resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST))
        .rejects.toMatchObject({ status: 409, message });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("#4516 (owner, 18 Nov 2026): a won dispute leaves an edit's hand-back payable", async () => {
      await withFacts(EDIT);
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("WON")]);
      await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.COMPLETED }) }));
    });

    it("#4516 (owner, 18 Nov 2026): a lost dispute dismisses an edit's hand-back even after the booking was cancelled (the money went back through the bank)", async () => {
      await withFacts({ ...EDIT, booking: { ...EDIT.booking, status: "CANCELLED" } });
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST")]);

      await dismissTask();

      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledTimes(1);
    });

    it("CONTROL: an edit's hand-back with no dispute asks the four-way reason", async () => {
      await withFacts(EDIT);
      await expect(dismissTask()).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("#5355: a reason on a disputed card payment's hand-back (INV-PAY-157's own rules) is refused, writing nothing", async () => {
      mocks.stripeDisputeFindMany.mockResolvedValue([dispute("LOST")]);
      await expect(dismissTask("raised-in-error")).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_NOT_THIS_TASK });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it("#5355: a reason on a card shortfall's part to check is refused: it keeps its plain Dismiss", async () => {
      await withFacts({ occurrenceKey: "cancel-card-shortfall:booking-1:check" });
      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_NOT_THIS_TASK });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    // #5355 (owner decision, 14 Nov 2026): "the member declined, so the club keeps it" is a close-out, posted only after
    // a won claim, with the outcome written in that same claim. MUTATION: posting before the claim fails the order
    // assertion; dropping the outcome from the claim fails the data assertion.
    it.each([
      ["a cash cancellation's hand-back", { occurrenceKey: null }],
      ["a card shortfall's bank part", { occurrenceKey: "cancel-card-shortfall:booking-1" }],
    ])("#5355: member declined on %s: lock(1), booking row, Payment row, claim with CLUB_KEEPS, then the close-out", async (_label, facts) => {
      await withFacts(facts);

      await dismissTask("club-keeps");

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "task-1", status: ManualRefundTaskStatus.OPEN },
        data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED, dismissalOutcome: "CLUB_KEEPS" }),
      }));
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      expect(vi.mocked(postHandBackCloseOut)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
        bookingId: "booking-1", taskId: "task-1", paymentId: "payment-1", amountCents: 9000, actorMemberId: "admin-1",
      }));
      expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(postHandBackCloseOut).mock.invocationCallOrder[0]!);
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        action: "booking-payment.manual-refund-task.dismiss", metadata: expect.objectContaining({ dismissReason: "club-keeps" }),
      }), tx);
    });

    // Review: a debt whose open cents drifted from the task's amount is kept at neither figure. MUTATION: ignoring the
    // close-out's answer lets the dismissal commit.
    it("#5355: member declined is refused (409) when the books' open debt differs from the task's amount", async () => {
      await withFacts({ occurrenceKey: null });
      vi.mocked(postHandBackCloseOut).mockResolvedValueOnce("debt-differs");

      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 409, message: HAND_BACK_CLUB_KEEPS_DEBT_DIFFERS });
    });

    // Review LOW 4: each exclusion says its own reason: an edit's is the owner's Q3, and a task with no amount is told
    // so, never that an edit promised it.
    it.each([
      ["an edit hand-back on a live booking (owner, Q3)", EDIT, HAND_BACK_CLUB_KEEPS_NOT_OFFERED.edit],
      ["a cancellation's hand-back with no amount", { occurrenceKey: null, amountCents: null }, HAND_BACK_CLUB_KEEPS_NOT_OFFERED["no-amount"]],
      ["an appeal's bank part with no amount", { ...APPEAL, amountCents: null }, HAND_BACK_CLUB_KEEPS_NOT_OFFERED["no-amount"]],
    ])("#5355: member declined is refused on %s, before the claim, writing nothing", async (_label, facts, message) => {
      await withFacts(facts);

      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 409, message });

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(vi.mocked(postHandBackCloseOut)).not.toHaveBeenCalled();
    });

    // #5740 (owner decision, 26 Dec 2026): the member declining an approved appeal's bank part cancels the refund: its
    // goodwill and its debt are withdrawn together, and nothing is closed out to booking revenue. MUTATION: sending it
    // to the close-out, or naming a `part` (which can leave the goodwill standing), fails here.
    it("#5740: member declined on an appeal's bank part withdraws its debt whole after the claim, with CLUB_KEEPS in it", async () => {
      await withFacts(APPEAL);

      const resolved = await dismissTask("club-keeps");

      expect(resolved).toMatchObject({ refundRequestHandBack: true });
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: "task-1", status: ManualRefundTaskStatus.OPEN },
        data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED, dismissalOutcome: "CLUB_KEEPS" }),
      }));
      expect(vi.mocked(postHandBackCloseOut)).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), {
        bookingId: "booking-1", scope: "hand-back", id: "task-1", actorMemberId: "admin-1", senderKeyPrefix: "hand-back-dismiss:task-1",
        reason: expect.stringMatching(/member declined/),
      });
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(withdrawRefundObligation).mock.invocationCallOrder[0]!);
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        summary: "Approved refund cancelled: the member declined it", metadata: expect.objectContaining({ dismissReason: "club-keeps" }),
      }), tx);
    });

    // Not reachable today (an open task has no R14), so it fails closed in words rather than as a 500.
    it("#5740: member declined on an appeal's part whose debt is already paid in part is refused (409) in plain words", async () => {
      await withFacts(APPEAL);
      vi.mocked(withdrawRefundObligation).mockRejectedValueOnce(new MemberMoneyPlanError(["already paid in part"]));

      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 409, message: APPEAL_DECLINED_DEBT_DIFFERS });
    });

    // CONTROL: only a declined appeal's refusal is translated, and only the journal's own refusal of it.
    it("#5740: any other failure of the withdrawal is not dressed up as a part payment", async () => {
      await withFacts(APPEAL);
      vi.mocked(withdrawRefundObligation).mockRejectedValueOnce(new Error("connection lost"));
      await expect(dismissTask("club-keeps")).rejects.toThrow("connection lost");
      vi.mocked(withdrawRefundObligation).mockRejectedValueOnce(new MemberMoneyPlanError(["already paid in part"]));
      await expect(dismissTask("raised-in-error")).rejects.toBeInstanceOf(MemberMoneyPlanError);
    });

    it("#5740: a lost claim on an appeal's bank part withdraws nothing", async () => {
      await withFacts(APPEAL);
      mocks.manualRefundTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 409 });
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it.each([
      ["a cash cancellation's hand-back", { occurrenceKey: null }],
      ["an edit hand-back on a live booking", EDIT],
      ["a refund request's bank part", { occurrenceKey: "refund-request-hand-back:req-1" }],
    ])("#5355: raised in error on %s withdraws the debt exactly after the claim, with RAISED_IN_ERROR in it", async (_label, facts) => {
      await withFacts(facts);

      await dismissTask("raised-in-error");

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED, dismissalOutcome: "RAISED_IN_ERROR" }),
      }));
      expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({
        scope: "hand-back", id: "task-1", part: expect.objectContaining({ amountCents: "open" }), reason: expect.stringMatching(/raised in error/),
      }));
      expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(withdrawRefundObligation).mock.invocationCallOrder[0]!);
      // lock(1), booking row, then its Payment row before the claim, for every kind (an appeal's part took none before #5355).
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
      expect(vi.mocked(postHandBackCloseOut)).not.toHaveBeenCalled();
    });

    // ALP-1136 (`INV-PAY-188`): the money never arrived. The receipt itself is `late-cash-never-arrived.test.ts`'s.
    describe("a late bank transfer whose money never arrived", () => {
      const LATE = { occurrenceKey: "later-cash-hand-back:payment-1:30000", lateCashXeroPaymentIds: ["xero-1"], lateCashReceiptId: "receipt-2" };

      it("records the receipt's cents in the claim, withdraws the debt, takes the receipt out and stores the reading of its invoice, then reads it", async () => {
        await withFacts(LATE);
        mocks.findNeverArrivedReceipt.mockResolvedValue({ receiptId: "receipt-2", cents: 18_000 });
        const queued = { taskId: "task-1", eventId: "event-1" };
        mocks.queueNeverArrivedReread.mockResolvedValue(queued);
        mocks.rereadInvoiceOfNeverArrivedTask.mockResolvedValue("retrying");

        await expect(dismissTask("never-arrived")).resolves.toMatchObject({ invoiceReread: "retrying" });

        expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED, dismissalOutcome: "RAISED_IN_ERROR", neverArrivedReceiptCents: 18_000, lateCashReceiptId: "receipt-2" }),
        }));
        expect(vi.mocked(withdrawRefundObligation)).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({ id: "task-1", reason: expect.stringMatching(/never arrived/) }));
        expect(mocks.takeNeverArrivedReceiptOut).toHaveBeenCalledExactlyOnceWith(tx, expect.anything(), expect.objectContaining({ receipt: { receiptId: "receipt-2", cents: 18_000 } }));
        // Stored in the close's own transaction, so a restart before the reading loses nothing; read only after it.
        expect(mocks.queueNeverArrivedReread).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ id: "task-1", paymentId: expect.any(String), lateCashXeroPaymentIds: ["xero-1"] }));
        expect(mocks.rereadInvoiceOfNeverArrivedTask).toHaveBeenCalledExactlyOnceWith(queued);
        const order = [mocks.lockPaymentForRefundedTotal, mocks.findNeverArrivedReceipt, mocks.manualRefundTaskUpdateMany, vi.mocked(withdrawRefundObligation), mocks.takeNeverArrivedReceiptOut, mocks.queueNeverArrivedReread, mocks.rereadInvoiceOfNeverArrivedTask]
          .map((step) => step.mock.invocationCallOrder[0]!);
        expect(order).toEqual([...order].sort((a, b) => a - b));
      });

      it("a refusal leaves the task open; a lost claim leaves the receipt; neither reads the invoice", async () => {
        await withFacts(LATE);
        mocks.findNeverArrivedReceipt.mockRejectedValueOnce(new Error("paid back"));
        await expect(dismissTask("never-arrived")).rejects.toThrow("paid back");
        expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();

        mocks.findNeverArrivedReceipt.mockResolvedValue({ receiptId: "receipt-2", cents: 18_000 });
        mocks.manualRefundTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
        await expect(dismissTask("never-arrived")).rejects.toMatchObject({ status: 409 });
        expect(mocks.takeNeverArrivedReceiptOut).not.toHaveBeenCalled();
        expect(mocks.queueNeverArrivedReread).not.toHaveBeenCalled();
        expect(mocks.rereadInvoiceOfNeverArrivedTask).not.toHaveBeenCalled();
        expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      });

      it("CONTROL: closed as raised in error, its receipt is never touched and its invoice is not read", async () => {
        await withFacts(LATE);
        await expect(dismissTask("raised-in-error")).resolves.toMatchObject({ invoiceReread: null });
        expect(mocks.findNeverArrivedReceipt).not.toHaveBeenCalled();
        expect(mocks.takeNeverArrivedReceiptOut).not.toHaveBeenCalled();
        expect(mocks.queueNeverArrivedReread).not.toHaveBeenCalled();
        expect(mocks.rereadInvoiceOfNeverArrivedTask).not.toHaveBeenCalled();
        // Closing is the way out of the refusal below, so no close asks it.
        expect(mocks.refuseIfOlderServerSettledSameMoney).not.toHaveBeenCalled();
      });

      it("MUTATION: Mark paid is refused, before its claim, when an older server paid what may be the same transfer", async () => {
        await withFacts(LATE);
        mocks.refuseIfOlderServerSettledSameMoney.mockRejectedValueOnce(Object.assign(new Error("paid by an older server"), { status: 409 }));
        const markPaid = () => resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);
        await expect(markPaid()).rejects.toMatchObject({ status: 409, message: "paid by an older server" });
        expect(mocks.refuseIfOlderServerSettledSameMoney).toHaveBeenCalledExactlyOnceWith(tx, expect.objectContaining({ id: "task-1", occurrenceKey: LATE.occurrenceKey, lateCashXeroPaymentIds: ["xero-1"] }));
        expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
        expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      });
    });

    it("#5355 (INV-PAY-117): raised in error on a cancelled booking's edit refund keeps the after-cancel refusal", async () => {
      await withFacts({ ...EDIT, booking: { ...EDIT.booking, status: "CANCELLED" } });
      await expect(dismissTask("raised-in-error")).rejects.toMatchObject({ status: 409 });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
    });

    it("#5355: a lost claim posts no close-out and no withdrawal", async () => {
      mocks.manualRefundTaskUpdateMany.mockResolvedValueOnce({ count: 0 });
      await expect(dismissTask("club-keeps")).rejects.toMatchObject({ status: 409 });
      expect(vi.mocked(postHandBackCloseOut)).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it("#5355: paid another way is the Mark paid completion, its reason audited; refused on a task that asks none", async () => {
      await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: "paid at the lodge", actingMemberId: "admin-1", confirmedAmountCents: null,
        direction: null, recordedNightPrices: null, handedBackInCash: true, dismissReason: "paid-another-way" }, CLUB_FORMAT_TEST);
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.COMPLETED }) }));
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        action: "booking-payment.manual-refund-task.complete", metadata: expect.objectContaining({ dismissReason: "paid-another-way" }),
      }), tx);

      vi.clearAllMocks();
      await withFacts({ occurrenceKey: "cancel-card-shortfall:booking-1:check" });
      await expect(resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: "x", actingMemberId: "admin-1", confirmedAmountCents: null,
        direction: null, recordedNightPrices: null, handedBackInCash: false, dismissReason: "paid-another-way" }, CLUB_FORMAT_TEST))
        .rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_NOT_THIS_TASK });
    });

    it("CONTROL: a completion of the same hand-back is not refused", async () => {
      await resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null }, CLUB_FORMAT_TEST);

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.COMPLETED }) }),
      );
    });
  });

  it("requires a note to dismiss, so the record still makes sense later", async () => {
    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "   ",
        actingMemberId: "admin-1",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("closes the OPEN -> terminal transition behind a status fence, so a double click cannot double-apply the allocation", async () => {
    mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "task-1", status: ManualRefundTaskStatus.OPEN },
      })
    );
  });

  it("409s on an already-closed task", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 9000,
      raisedAmountCents: 9000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.COMPLETED,
      booking: { memberId: "member-1" },
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
  });

  it("404s on a task that does not exist", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(null);

    await expect(
      resolveManualRefundTask({
        taskId: "nope",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 404 });
  });
});

/**
 * #3030 (epic #2797, owner decision D2): pricing and amending the amount AT
 * COMPLETION, and proving that a confirmation cannot apply twice.
 *
 * The state under test is the one the epic exists to create: an OPEN task whose
 * amount is genuinely unknown. What these tests must not let through is any path
 * that turns "not yet known" into a number nobody confirmed - whether that
 * number is a magic zero, a stale figure from a previous screen, or the same
 * confirmed figure applied a second time.
 */
function editReviewTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "task-1",
    bookingId: "booking-1",
    paymentId: "payment-1",
    amountCents: null,
    raisedAmountCents: null,
    kind: ManualRefundTaskKind.EDIT_FINANCIAL_REVIEW,
    status: ManualRefundTaskStatus.OPEN,
    // #3032: internet banking by default, so the base fixture keeps taking the
    // ledger-mirror route the pre-#3032 tests below assert. The Stripe cases opt
    // in explicitly.
    payment: { source: PaymentSource.INTERNET_BANKING },
    reviewContext: reviewContext(),
    booking: { memberId: "member-1", status: "PAID", payment: null },
    ...overrides,
  };
}

/**
 * #3835: a paid cancellation's CANCELLED event, as `writePaidCancellationEvent`
 * freezes it: $200 by card, nothing applied, unless a case says otherwise.
 */
function frozenCardCancellation({
  settledAmountCents,
  paidAmountCents = 20_000,
  appliedCreditCents = 0,
  creditRestoredCents = 0,
}: { settledAmountCents: number; paidAmountCents?: number; appliedCreditCents?: number; creditRestoredCents?: number }) {
  return {
    occurredAt: new Date("2026-07-01T00:00:00.000Z"),
    snapshot: {
      refundMethod: "card",
      paidAmountCents,
      settledAmountCents,
      changeFeeCents: 0,
      ledger: { appliedCreditCents, creditRestoredCents },
    },
  };
}

/**
 * #3032: a `reviewContext` the real parser accepts. It has to be the real shape,
 * not a stub - `resolveManualRefundTask` reads the anchor back through
 * `parseEditFinancialReviewContext`, which is a whole-object strict parse, so a
 * half-built blob would silently read as "no anchor" and every settlement test
 * would pass for the wrong reason.
 */
function reviewContext(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    occurrence: {
      bookingId: "booking-1",
      bookingGuestId: "guest-1",
      cause: "NO_STORED_NIGHT_PRICES",
      surrenderedNightDates: ["2026-08-01"],
      addedNightDates: [],
      storedEvidence: { guestTotalCents: null, nightPrices: [] },
    },
    guestMemberId: "member-1",
    bookingCheckIn: "2026-08-01",
    bookingCheckOut: "2026-08-04",
    bookingModificationId: "mod-1",
    ...overrides,
  };
}

describe("#3030 - pricing an unknown amount at completion", () => {
  it("prices an OPEN task that had no amount, writing the confirmed figure inside the same status-guarded claim as the status", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June invoice: two nights at $45.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 9000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // The amount and the terminal status are ONE write. That is what makes a
    // duplicate confirmation impossible: there is no window in which the task is
    // priced but not yet closed.
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN },
      data: expect.objectContaining({
        status: ManualRefundTaskStatus.COMPLETED,
        amountCents: 9000,
        completedByMemberId: "admin-1",
      }),
    });
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-1",
      amountCents: 9000,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    expect(result.amountCents).toBe(9000);
    expect(result.amountAmended).toBe(false);
  });

  it("#4840: takes the booking row after lock(1) and before the task re-read that reads the owner, so before the claim names the officer", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June invoice: two nights at $45.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 9000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // The claim's `completedByMemberId` takes KEY SHARE on the officer's Member row, and member merge
    // holds booking rows before its Member FOR UPDATE: so the booking row has to come first.
    const statements = mocks.executeRaw.mock.calls.map(([strings]) => (strings as TemplateStringsArray).join("?"));
    const bookingRow = statements.findIndex((sql) => sql.includes('FROM "Booking"') && sql.includes("FOR NO KEY UPDATE"));
    expect(statements[0]).toContain("pg_advisory_xact_lock(1)");
    expect(bookingRow).toBeGreaterThan(0);
    expect(statements.filter((sql) => sql.includes('FROM "Booking"'))).toHaveLength(1);
    const bookingRowAt = mocks.executeRaw.mock.invocationCallOrder[bookingRow]!;
    // Keyed from the head read (kind and booking id, both written once), and taken before the full
    // re-read, whose booking owner then decides the credit recipient under the lock (#4844 review F3).
    expect(mocks.manualRefundTaskFindUnique.mock.calls[0]![0]).toMatchObject({ select: { kind: true, bookingId: true } });
    expect(bookingRowAt).toBeGreaterThan(mocks.manualRefundTaskFindUnique.mock.invocationCallOrder[0]!);
    expect(bookingRowAt).toBeLessThan(mocks.manualRefundTaskFindUnique.mock.invocationCallOrder[1]!);
    expect(mocks.manualRefundTaskFindUnique.mock.calls[1]![0]).toMatchObject({ select: { booking: expect.anything() } });
    expect(bookingRowAt).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
    expect(bookingRowAt).toBeLessThan(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]!);
  });

  it("refuses to complete an unpriced task when the caller claims it already has its final amount - the unknown is NOT zero", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "closing it",
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("dismissing an unpriced task writes NO amount at all, rather than a zero another reader would take for a decision", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Reviewed against the 2024 ledger: nothing is owed.",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    const data = mocks.manualRefundTaskUpdateMany.mock.calls[0][0].data;
    expect(data.status).toBe(ManualRefundTaskStatus.DISMISSED);
    expect("amountCents" in data).toBe(false);
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("requires a note when completing a financial review, because the admin is pricing real money from evidence", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "  ",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4200,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a confirmed amount that is not non-negative whole cents", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    for (const bad of [-1, 12.5, Number.NaN]) {
      await expect(
        resolveManualRefundTask({
          taskId: "task-1",
          resolution: "completed",
          note: "priced",
          actingMemberId: "admin-1",
          confirmedAmountCents: bad,
          direction: "REFUND_TO_MEMBER",
          recordedNightPrices: null,
        }, CLUB_FORMAT_TEST)
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: settles a credit-only task as account credit, and never as a refund it did not make", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null })
    );

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Credited to the member account.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // There is nothing to allocate a refund against, and inventing a payment
    // link to satisfy the model is exactly what owner decision D2 removed.
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(result.amountCents).toBe(4500);
    // #3599: account credit posts through its credit row's own line, never as a hand-back.
    expect(vi.mocked(postHandBackLedgerLine)).not.toHaveBeenCalled();

    // #3032: the money now genuinely moves, down the canonical account-credit
    // path, keyed on the ORIGINAL edit's BookingModification (D-3032-1). Before
    // this issue the completion closed the task and moved nothing at all.
    expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
      "member-1",
      4500,
      "booking-1",
      "mod-1",
      undefined,
      tx,
      // The booking has no captured payment in this fixture, so there is nothing
      // to write a refund allocation against.
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );

    // CREDITED, not REFUNDED. `booking-narrative.ts` turns the first
    // REFUNDED/CREDITED event into the sentence the member reads, so calling
    // this a refund would tell them money went back to a card that was never
    // charged. Written AFTER the commit, where the money moved.
    expect(mocks.recordBookingEvent).toHaveBeenCalledTimes(1);
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        type: BookingEventType.CREDITED,
        amountCents: 4500,
      })
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.manual-refund-task.complete",
        metadata: expect.objectContaining({
          amountCents: 4500,
          settlementRoute: "account-credit",
          settlementBookingModificationId: "mod-1",
        }),
      }),
      tx
    );
  });

  describe("#3791: a credit-paid booking's share is its applied credit coming back", () => {
    const complete = (confirmedAmountCents = 5000) =>
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST);
    /** A booking paid entirely by account credit: $240 applied, nothing captured. */
    const creditPaid = (cents = 24_000) => {
      mocks.appliedCredit.cents = cents;
      mocks.appliedCredit.payment = { id: "payment-credit", creditAppliedCents: cents };
      mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask({ paymentId: null }));
    };

    it("MUTATION: gives the share back through the clamp's give-back, mints nothing beside it, and lowers the mirror", async () => {
      creditPaid();

      await complete();

      expect(mocks.giveBackAppliedCredit).toHaveBeenCalledWith(
        expect.objectContaining({ memberId: "member-1", bookingId: "booking-1", format: CLUB_FORMAT_TEST }),
        tx,
      );
      // Minting here as well is the double payment the issue is about.
      expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "payment-credit" },
        data: { creditAppliedCents: 19_000 },
      });
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: BookingEventType.CREDITED, amountCents: 5000 }),
      );
    });

    /** The credit-paid booking with an issued Xero invoice and nothing captured against it. */
    const invoiced = (cents = 24_000, status = "PAID") => {
      creditPaid(cents);
      mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask({
        paymentId: null,
        booking: {
          memberId: "member-1",
          status,
          payment: { id: "payment-credit", status: "SUCCEEDED", amountCents: 0, refundedAmountCents: 0, source: PaymentSource.INTERNET_BANKING, xeroInvoiceId: "inv-1" },
        },
      }));
    };
    const reviewNote = (settlementMethod: "card" | "credit", cents: number) =>
      expect.objectContaining({
        bookingModificationId: "mod-1",
        reviewTaskId: "task-1",
        hasIssuedXeroInvoice: true,
        settlementMethod,
        refundMethod: "account-credit",
        settlementAmountCents: cents,
        priceDiffCents: -cents,
      });

    it("MUTATION: gives the share back in Xero as the clamp's price reduction does - an invoice-ALLOCATED note for what was given back, no account note", async () => {
      invoiced();

      await complete();

      // "card" is the classifier's switch to the invoice-applied note, scoped to
      // this task; the deallocation itself is the give-back's (member-credit.test.ts).
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledTimes(1);
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("card", 5000));
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("settled by hand with no BookingModification anchor"),
      );
    });

    it("MUTATION: on an UNPAID bank-transfer booking part-paid by credit, the invoice owes exactly what the app does once Xero has both effects", async () => {
      // $240 invoiced, $60 credit allocated against it, $180 to pay by bank
      // transfer. The review re-prices to $180 and settles a $60 share.
      const appliedCents = 6_000;
      invoiced(appliedCents, "PAYMENT_PENDING");
      // Read after the re-price, as the give-back reads it.
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "PAYMENT_PENDING", finalPriceCents: 18_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });

      await complete(6_000);

      const givenBackCents = appliedCents - (mocks.paymentUpdate.mock.calls[0]?.[0] as { data: { creditAppliedCents: number } }).data.creditAppliedCents;
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("card", givenBackCents));
      // Xero: the invoice, less the credit still allocated after the give-back's
      // deallocation, less the allocated note. The app: the re-priced booking,
      // less the credit still applied.
      const xeroDueCents = 24_000 - (appliedCents - givenBackCents) - givenBackCents;
      const appDueCents = 18_000 - (appliedCents - givenBackCents);
      expect(xeroDueCents).toBe(appDueCents);
    });

    it("MUTATION: the reviewer's unpaid example: the allocated note covers the whole re-price, the deallocation the share, and a later unpaid cancel clears to nothing", async () => {
      // $240 invoiced, $80 credit allocated, re-priced to $180, a $30 share.
      const appliedCents = 8_000;
      invoiced(appliedCents, "PAYMENT_PENDING");
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "PAYMENT_PENDING", finalPriceCents: 18_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });

      await complete(3_000);

      const appliedAfterCents = (mocks.paymentUpdate.mock.calls[0]?.[0] as { data: { creditAppliedCents: number } }).data.creditAppliedCents;
      expect(appliedAfterCents).toBe(5_000);
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledTimes(1);
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("card", 6_000));
      const xeroDueCents = 24_000 - appliedAfterCents - 6_000;
      expect(xeroDueCents).toBe(18_000 - appliedAfterCents);
      // A later unpaid cancel's clearing note, by the cancel's own formula.
      const { unpaidInvoiceClearingAmountCents } = await import("@/lib/invoice-clearing-amount");
      const clearingCents = unpaidInvoiceClearingAmountCents({ finalPriceCents: 18_000, changeFeeCents: 0, xeroAllocatedAppliedCreditCents: appliedAfterCents, xeroAllocatedCashCreditCents: 0 });
      expect(xeroDueCents - clearingCents).toBe(0);
      // The note follows the re-price, so the invoice stays in line with it.
      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking-payment.review-closure.reprice", severity: "important" }),
        tx,
      );
    });

    it("MUTATION: warns the treasurer when what was credited is not what the re-price took off the price", async () => {
      invoiced();

      // $50 credited against a $60 re-price.
      await complete();

      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking-payment.review-closure.reprice", severity: "critical" }),
        tx,
      );
    });

    it("MUTATION: and does not, when the share credits exactly what the re-price removed", async () => {
      invoiced();

      await complete(6000);

      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking-payment.review-closure.reprice", severity: "important" }),
        tx,
      );
    });

    it("MUTATION: warns on a share with no re-price at all - its note takes money off an invoice the booking still prices in full", async () => {
      invoiced();
      mocks.bookingFindUnique.mockImplementation(async () => frozenBooking({ guests: [] }));

      await complete();

      expect(mocks.createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking-payment.review-closure.reprice", severity: "critical" }),
        tx,
      );
    });

    it("MUTATION: the mixed case raises BOTH notes on the one anchor: allocated for what was given back, unallocated for what was minted", async () => {
      invoiced(3000);
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "PAID", finalPriceCents: 3000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      mocks.bookingFindUnique.mockImplementation(async () => frozenBooking({ totalPriceCents: 3000, finalPriceCents: 3000 }));

      await complete();

      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledTimes(2);
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("card", 3000));
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("credit", 2000));
    });

    it("MUTATION: a cancelled booking's invoice is left as the cancellation left it, and given-back credit takes no note - it is minted one when spent, as the restore is", async () => {
      invoiced(20_000, "CANCELLED");
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "CANCELLED", finalPriceCents: 20_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      mocks.bookingEventFindFirst.mockResolvedValue({ snapshot: { ledger: { appliedCreditCents: 20_000 } } });
      mocks.memberCreditFindMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
        args.where.OR ? [{ amountCents: 8_000, createdAt: new Date("2026-07-01T00:00:00.000Z") }] : [],
      );
      vi.mocked(loadCancellationPolicy).mockResolvedValueOnce([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }]);

      await complete();

      // $25 given back, nothing minted: no document at all.
      expect(mocks.paymentUpdate).toHaveBeenCalled();
      expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    });

    it("MUTATION: and a cancelled booking's MINTED part still takes its unallocated note, for that part only", async () => {
      invoiced(1_000, "CANCELLED");
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "CANCELLED", finalPriceCents: 1_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      // Nothing restored: the $10 applied comes back whole, the other $40 is minted.
      mocks.bookingEventFindFirst.mockResolvedValue(null);

      await complete();

      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledTimes(1);
      expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(reviewNote("credit", 4_000));
    });

    it("MUTATION: mints only the part of the share the applied credit could not cover", async () => {
      creditPaid(3000);
      // Fully covered at its own price, so the unpaid limit does not apply.
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "PAID", finalPriceCents: 3000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      mocks.bookingFindUnique.mockImplementation(async () => frozenBooking({ totalPriceCents: 3000, finalPriceCents: 3000 }));

      await complete();

      expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
        "member-1", 2000, "booking-1", "mod-1", undefined, tx, undefined,
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: BookingEventType.CREDITED, amountCents: 5000 }),
      );
    });

    it("MUTATION: runs after the re-price, and on an UNPAID booking gives back only what the re-price removed", async () => {
      // $200 applied against the $240 the park froze: unpaid. The strands say
      // $180, so the re-price removes $60; an $80 share gives back $60 of
      // applied credit and mints the other $20.
      creditPaid(20_000);

      await complete(8000);

      expect(mocks.bookingUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.giveBackAppliedCredit.mock.invocationCallOrder[0],
      );
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "payment-credit" },
        data: { creditAppliedCents: 14_000 },
      });
      expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
        "member-1", 2000, "booking-1", "mod-1", undefined, tx, undefined,
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
    });

    it("MUTATION: on an UNPAID booking whose re-price declined, gives nothing back and mints the share as before", async () => {
      creditPaid(20_000);
      // No strands to re-price from: the re-base declines.
      mocks.bookingFindUnique.mockImplementation(async () => frozenBooking({ guests: [] }));

      await complete();

      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
        "member-1", 5000, "booking-1", "mod-1", undefined, tx, undefined,
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
    });

    it("MUTATION: a booking cancelled at 100% before the review has had the share back already: nothing credited, no CREDITED event, no Xero note", async () => {
      creditPaid(24_000);
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "CANCELLED", finalPriceCents: 24_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      // The cancellation's restore row, in full.
      mocks.memberCreditFindMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
        args.where.OR ? [{ amountCents: 24_000, createdAt: new Date("2026-07-01T00:00:00.000Z") }] : [],
      );
      mocks.bookingEventFindFirst.mockResolvedValue({ snapshot: { ledger: { appliedCreditCents: 24_000 } } });

      const result = await complete();

      expect(result.status).toBe(ManualRefundTaskStatus.COMPLETED);
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
      expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: BookingEventType.CREDITED }),
      );
      expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    });

    it("MUTATION: a booking cancelled at 50% less $20 before the review gets back only the $25 still owed, and the event says $25", async () => {
      creditPaid(20_000);
      mocks.bookingFindUniqueOrThrow.mockResolvedValue({
        status: "CANCELLED", finalPriceCents: 20_000, checkIn: new Date("2026-08-01T00:00:00.000Z"), lodgeId: "lodge-1",
      });
      mocks.memberCreditFindMany.mockImplementation(async (args: { where: Record<string, unknown> }) =>
        args.where.OR ? [{ amountCents: 8_000, createdAt: new Date("2026-07-01T00:00:00.000Z") }] : [],
      );
      mocks.bookingEventFindFirst.mockResolvedValue({ snapshot: { ledger: { appliedCreditCents: 20_000 } } });
      vi.mocked(loadCancellationPolicy).mockResolvedValueOnce([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }]);

      await complete();

      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "payment-credit" },
        data: { creditAppliedCents: 17_500 },
      });
      expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: BookingEventType.CREDITED, amountCents: 2_500 }),
      );
    });

    it("MUTATION: leaves a booking with a captured payment exactly as it was - no give-back, the whole share allocated against the payment", async () => {
      mocks.manualRefundTaskFindUnique.mockResolvedValue(
        editReviewTask({
          paymentId: null,
          booking: {
            memberId: "member-1",
            status: "CANCELLED",
            payment: { id: "payment-9", status: "SUCCEEDED", amountCents: 20000, refundedAmountCents: 0 },
          },
        }),
      );

      await complete();

      expect(mocks.giveBackAppliedCredit).not.toHaveBeenCalled();
      expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
        "member-1", 5000, "booking-1", "mod-1", undefined, tx, "payment-9",
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
    });

    it("MUTATION: a school's share settled as account credit still reaches the officer as its refusal, not a 500", async () => {
      mocks.manualRefundTaskFindUnique.mockResolvedValue(
        editReviewTask({ paymentId: null, booking: { memberId: null, status: "PAID", payment: null } }),
      );

      await expect(complete()).rejects.toMatchObject({
        name: "ManualBookingPaymentError",
        status: 400,
        message: expect.stringContaining("no account to credit"),
      });
    });

    it("MUTATION: a Xero deallocation in flight refuses with a 409 the operator can act on, not a 500", async () => {
      creditPaid();
      mocks.giveBackAppliedCredit.mockRejectedValue(new XeroAppliedCreditOperationBusyError("busy", "PENDING"));

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("try again in a few minutes") });
    });

    it("MUTATION: a FAILED deallocation tells the officer an operator has to retry it, not to wait", async () => {
      creditPaid();
      mocks.giveBackAppliedCredit.mockRejectedValue(new XeroAppliedCreditOperationBusyError("failed", "FAILED"));

      const error = (await complete().then(() => null, (e: unknown) => e)) as Error & { status: number };

      expect(error).toMatchObject({ status: 409, message: expect.stringContaining("operator has to retry") });
      expect(error.message).not.toContain("few minutes");
    });
  });

  it("MUTATION: refuses to COMPLETE at zero and points the operator at dismissal instead", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Nothing turned out to be owed.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 0,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });

    // COMPLETED at 0 would write `amountCents = 0` and a $0.00 REFUNDED booking
    // event, which `booking-narrative.ts` selects by TYPE without filtering on
    // amount - shadowing any genuine later settlement event. "Reviewed, nothing
    // is due" is DISMISSED; magic zero is what this epic exists to remove.
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("refuses to complete at zero even when the ZERO came from the task's own stored amount rather than the operator", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ amountCents: 0, raisedAmountCents: 0 })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "closing it",
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("tells the operator when the confirmed amount exceeds what was ever captured, instead of logging a 500 for a correct refusal", async () => {
    // Newly reachable: before #3030 the amount always came from cancellation or
    // capture policy and could not exceed the capture. `applyLocalRefundAllocation`
    // throws a plain Error, which the route's `instanceof ManualBookingPaymentError`
    // check misses - so the operator saw "Could not close the refund task" and
    // monitoring recorded a server fault for working code. The cap itself is
    // untouched: the allocation still refuses and the transaction still rolls back.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    // #3827: past the pre-claim net-of-promises cap, so the allocation's own
    // refusal is the one under test here.
    mocks.txPaymentFindUnique.mockResolvedValue({
      id: "payment-1",
      status: "SUCCEEDED",
      amountCents: 100000,
      refundedAmountCents: 0,
    });
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(
      new Error("Refund amount exceeds captured payments")
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "priced at 900",
        actingMemberId: "admin-1",
        confirmedAmountCents: 90000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("does not disguise some OTHER allocation failure as an operator input error", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(
      new Error("connection reset")
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "priced",
        actingMemberId: "admin-1",
        confirmedAmountCents: 9000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ message: "connection reset" });
  });

  it("reaches the officer with the school's refusal instead of a 500 (#3369)", async () => {
    // Same masking, one class further along. This route's catch tests
    // `ManualBookingPaymentError` and nothing else, so a school booking whose
    // reduction an officer chose to settle as ACCOUNT CREDIT reported "Could
    // not close the refund task" and a 500 — for a correct refusal, on the
    // screen that had just offered the choice. The message says what to do
    // instead, so it has to arrive; converting it is what makes it arrive.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(
      new SchoolHasNoCreditAccountError(),
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "credit it",
        actingMemberId: "admin-1",
        confirmedAmountCents: 9000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({
      // The officer's own 400, carrying the sentence that says what to do
      // instead — not the bare class, which this route renders as a 500.
      name: "ManualBookingPaymentError",
      status: 400,
      message: expect.stringContaining("no account to credit"),
    });
  });
});

describe("#3030 - amending at completion, audited (owner decision D2)", () => {
  it("amends a financial-review amount and records what it was before, what it was raised with, and that it moved", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ amountCents: 5000, raisedAmountCents: 5000 })
    );

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "The second night was comped, so $42 not $50.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4200,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(result.amountAmended).toBe(true);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 4200 })
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.manual-refund-task.complete",
        metadata: expect.objectContaining({
          amountCents: 4200,
          previousAmountCents: 5000,
          raisedAmountCents: 5000,
          amountAmended: true,
        }),
      }),
      tx
    );
  });

  it("refuses to rewrite a LEGACY hand-back amount at close - policy computed it, and a differing figure means a stale screen", async () => {
    // The default fixture is a CANCELLED_BOOKING_HAND_BACK at 9000.
    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "paid back 80",
        actingMemberId: "admin-1",
        confirmedAmountCents: 8000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("lets a legacy hand-back close when the amount the admin saw still matches, so the field doubles as a stale-price guard", async () => {
    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: 9000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(result.amountAmended).toBe(false);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 9000 })
    );
  });
});

describe("#3030 - a confirmation cannot apply twice", () => {
  it("loses the claim rather than paying twice when a second confirmation arrives, and runs no side effect at all", async () => {
    // Two admins price the same OPEN task and both submit. The first claim wins;
    // the second finds no OPEN row. What must NOT happen is the second one
    // writing its amount, its allocation, or its booking event.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "priced at 90",
        actingMemberId: "admin-2",
        confirmedAmountCents: 9000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("refuses a second confirmation of an already COMPLETED review, so a terminal occurrence stays terminal", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        amountCents: 9000,
        raisedAmountCents: null,
        status: ManualRefundTaskStatus.COMPLETED,
      })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "priced again",
        actingMemberId: "admin-2",
        confirmedAmountCents: 7000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("refuses to reopen a DISMISSED review, which is a real decision and not an absence of one", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ status: ManualRefundTaskStatus.DISMISSED })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "actually we do owe them",
        actingMemberId: "admin-2",
        confirmedAmountCents: 3000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });
});

describe("#2262 guard 4 — no third PaymentSource member", () => {
  it("PaymentSource stays exactly STRIPE | INTERNET_BANKING", () => {
    expect(Object.keys(PaymentSource).sort()).toEqual([
      "INTERNET_BANKING",
      "STRIPE",
    ]);
  });
});

describe("#2262 guard 3 — the self-match refutation, pinned", () => {
  it("upsertPaymentIntentTransaction hardcodes source STRIPE on BOTH arms, so the widened duplicate-capture predicate's non-Stripe arm can never match the row a Stripe settlement just wrote", async () => {
    // The widened predicate's non-Stripe OR arm carries NO arriving-row
    // exclusion. It cannot self-match, because the probe filters
    // PaymentTransaction.source and this writer hardcodes STRIPE. Pinned here
    // so a future "derive the source from the payment" refactor fails loudly
    // instead of quietly making a Stripe capture refund itself.
    // #4081: the write is two status-split updates, then an insert.
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const { upsertPaymentIntentTransaction } = (await vi.importActual("@/lib/payment-transactions")) as typeof import("@/lib/payment-transactions");

    await upsertPaymentIntentTransaction({
      paymentId: "payment-1",
      kind: "PRIMARY",
      paymentIntentId: "pi_1",
      amountCents: 1000,
      status: "SUCCEEDED",
      store: {
        // #4217: the writer locks the Payment row first.
        $executeRaw: vi.fn(async () => 0),
        paymentTransaction: { updateMany, createMany },
        payment: { update: vi.fn() },
      } as never,
    }).catch(() => {
      // reconcilePaymentAggregates runs against the same stub and is not the
      // subject of this pin; the write's shape below is.
    });

    expect(updateMany).toHaveBeenCalled();
    for (const [args] of updateMany.mock.calls) {
      expect(args).toEqual(expect.objectContaining({ data: expect.objectContaining({ source: PaymentSource.STRIPE }) }));
    }
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({ source: PaymentSource.STRIPE })],
      skipDuplicates: true,
    });
  });
});

/**
 * #3032 (epic #2797): where a confirmed review amount actually goes, and the two
 * ways that can be refused.
 *
 * Every test here asserts the ROUTE and its arguments rather than re-testing the
 * three settlement functions themselves - each of those has its own suite, and
 * duplicating them here would prove nothing about the decision this module makes.
 * What this module owns is: which path, with which anchor, in which order
 * relative to the status claim, and what is refused before anything is written.
 */
describe("#3032 - routing a confirmed review amount through canonical settlement", () => {
  it("refunds a card-paid review through the canonical Stripe path, keyed to the TASK", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // NOT a second ledger write. `refundPaymentTransactions` increments
    // `refundedAmountCents` itself, so an `applyLocalRefundAllocation` here as
    // well would consume the refundable headroom twice for one refund.
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    // #3599: the card refund posts through its own `PaymentRefund` row (#3581),
    // never as a hand-back.
    expect(vi.mocked(postHandBackLedgerLine)).not.toHaveBeenCalled();

    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "payment-1",
        amountCents: 7300,
        // TASK-scoped, not modification-scoped. One edit can raise TWO reviews
        // against one `BookingModification` (D-3032-1), so a modification-scoped
        // prefix would give two same-amount refunds the same per-slice key -
        // Stripe would answer the second with the FIRST refund and this code
        // would take the replayed id as success.
        idempotencyKeyPrefix:
          buildEditFinancialReviewRefundStripeKeyPrefix("task-1"),
        // The slices frozen inside the transaction, replayed verbatim.
        allocation: [{ paymentTransactionId: "txn-1", amountCents: 7300 }],
        metadata: { bookingId: "booking-1", reason: "edit_financial_review" },
      })
    );
    expect(result.stripeRefundId).toBe("re_test");
    // ALP-1012: each slice marked with the refund that made it, in the close's own compare-and-set.
    expect(mocks.markEditFinancialReviewRefundRecoverySucceeded).toHaveBeenCalledWith({
      idempotencyKey: "edit_financial_review_refund_recovery_task-1", sentPlan: [{ paymentTransactionId: "txn-1", amountCents: 7300 }],
      madeBy: [expect.objectContaining({ refundId: "re_test" })], store: expect.anything(),
    });
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: BookingEventType.REFUNDED,
        amountCents: 7300,
        reason: "edit_financial_review_completed",
      })
    );
  });

  it("persists the refund debt INSIDE the transaction, before Stripe is called", async () => {
    // The crash-safety property. The completion holds no advisory lock, so the
    // claim commits before the provider call; without a durable row a death in
    // that window leaves a COMPLETED task, an untouched `refundedAmountCents` and
    // no trace that money was owed. booking-cancel solves this on the same
    // infrastructure (#1349) and this is the same arrangement.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.enqueueEditFinancialReviewRefundRecovery).toHaveBeenCalledWith({
      bookingId: "booking-1",
      paymentId: "payment-1",
      // The anchor is the TASK, so two reviews of one edit cannot upsert each
      // other's row - that upsert overwrites `amountCents` and `stripeKeyPrefix`,
      // so a partially-processed refund would replay at the wrong figure under a
      // different key.
      taskId: "task-1",
      amountCents: 7300,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7300 }],
      // On the CALLER'S transaction: the debt and the claim commit together or
      // neither does.
      store: tx,
    });
    expect(
      mocks.enqueueEditFinancialReviewRefundRecovery.mock
        .invocationCallOrder[0]
    ).toBeLessThan(
      mocks.refundPaymentTransactions.mock.invocationCallOrder[0]
    );
  });

  it("MUTATION: records no REFUNDED event when the Stripe refund did not issue", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );
    mocks.refundPaymentTransactions.mockRejectedValue(new Error("card_declined"));

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // The task IS closed - the claim committed - but the member is not told
    // their money came back while it is still in the club's account. The
    // persisted recovery operation is what eventually moves it, so it is
    // deliberately NOT closed as succeeded here.
    expect(result.status).toBe(ManualRefundTaskStatus.COMPLETED);
    expect(result.stripeRefundId).toBeNull();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(
      mocks.markEditFinancialReviewRefundRecoverySucceeded
    ).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a card amount larger than the capture BEFORE it claims the task", async () => {
    // The failure this replaces was silent and total: the cap lived only inside
    // `refundPaymentTransactions`, which runs AFTER the commit, so an over-cap
    // amount left the task permanently COMPLETED with nothing moved and the
    // operator was told "Refund recorded as paid back by hand".
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );
    mocks.planStripeRefundAllocation.mockResolvedValue({
      slices: [{ paymentTransactionId: "txn-1", amountCents: 5000 }],
      plannedAmountCents: 5000,
      totalRefundableCents: 5000,
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Priced from the June card receipt.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 7300,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });

    // Nothing was claimed, so the task is still OPEN and still holds the money
    // question - and no provider call and no refund debt were created.
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.enqueueEditFinancialReviewRefundRecovery).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a card route with nothing captured behind it, whatever Payment.source says", async () => {
    // `Payment.source` DEFAULTS to STRIPE in the schema, so a hand-settled
    // booking can carry it with no capture at all. Routing on the column alone
    // sent that booking down the card path.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );
    mocks.planStripeRefundAllocation.mockResolvedValue({
      slices: [],
      plannedAmountCents: 0,
      totalRefundableCents: 0,
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Priced from the June card receipt.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 7300,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("queues the Xero credit note for the confirmed amount, on the edit's own anchor", async () => {
    // Every edit-time settlement dispatches a Xero delta. A completion that moved
    // money and dispatched none would leave an issued invoice and the ledger
    // permanently disagreeing, with nothing that reconciles them later.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        payment: { source: PaymentSource.STRIPE },
        booking: {
          memberId: "member-1",
          status: "PAID",
          payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
        },
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        bookingModificationId: "mod-1",
        hasIssuedXeroInvoice: true,
        priceDiffCents: -7300,
        settlementAmountCents: 7300,
        // A card refund is the payment's refund note, keyed on this task.
        // Account credit issues the UNAPPLIED modification note. The method
        // follows the route the money actually took.
        settlementMethod: "card",
        refundMethod: "card",
        paymentId: "payment-1",
        reviewTaskId: "task-1",
        // The structural edit queued its own narration update when it committed.
        datesChanged: false,
        guestIdentityChanged: false,
      })
    );
  });

  it("names a hand-settled review refund as a bank transfer on its credit note (INV-PAY-101)", async () => {
    // The base fixture is an internet-banking payment with nothing captured
    // through Stripe, so the review takes the ledger-mirror route: the club
    // sent the money back itself. Before #3529 the leg collapsed that route to
    // `"card"` and the note read as a card refund.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        booking: {
          memberId: "member-1",
          status: "PAID",
          payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
        },
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Paid back by bank transfer on the June statement.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        priceDiffCents: -7300,
        settlementMethod: "card",
        refundMethod: "internet-banking",
        // #3536: no answer from the officer keeps the bank-transfer wording.
        handedBackInCash: false,
      })
    );
    // The hand-back note is the cancellation kind's leg, not a review's.
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("words a review refund as cash only when the officer says so, and settles it exactly as before (#3536)", async () => {
    // A payment marked paid by hand is NOT evidence of cash (owner decision,
    // 3 Oct 2026): the officer's answer is the only source of the wording.
    const handMarked = editReviewTask({
      booking: {
        memberId: "member-1",
        status: "PAID",
        payment: {
          id: "payment-1",
          status: "SUCCEEDED",
          xeroInvoiceId: "inv-1",
          manuallyMarkedPaidAt: new Date("2026-06-01T00:00:00Z"),
        },
      },
    });
    const complete = (handedBackInCash?: boolean | null) =>
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Handed back at the lodge.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 7300,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
        ...(handedBackInCash === undefined ? {} : { handedBackInCash }),
      }, CLUB_FORMAT_TEST);

    mocks.manualRefundTaskFindUnique.mockResolvedValue(handMarked);
    await complete();
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenLastCalledWith(
      expect.objectContaining({ refundMethod: "internet-banking", handedBackInCash: false })
    );

    mocks.manualRefundTaskFindUnique.mockResolvedValue(handMarked);
    await complete(true);
    // Words only: the same ledger mirror, the same ordinary credit note, and
    // the method stays the internet-banking one the settlement reads.
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenLastCalledWith(
      expect.objectContaining({
        priceDiffCents: -7300,
        settlementMethod: "card",
        refundMethod: "internet-banking",
        handedBackInCash: true,
      })
    );

    mocks.manualRefundTaskFindUnique.mockResolvedValue(handMarked);
    await complete(false);
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenLastCalledWith(
      expect.objectContaining({ refundMethod: "internet-banking", handedBackInCash: false })
    );
  });

  it("MUTATION: never words a card refund or an account credit as cash, whatever the request sends (#3536)", async () => {
    // The cash answer belongs to the hand-settled route alone. A stale form, or
    // a crafted request, that sends it on a card refund or an account credit must
    // not put "Refunded in cash" on a note for money that never left in cash.
    // Pinned at BOTH gates: the chooser attaches the answer only to the
    // `local-allocation` route, and the Xero leg reads it only from that route.
    const complete = () =>
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Settled.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
        handedBackInCash: true,
      }, CLUB_FORMAT_TEST);

    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        payment: { source: PaymentSource.STRIPE },
        booking: {
          memberId: "member-1",
          status: "PAID",
          payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
        },
      })
    );
    await complete();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenLastCalledWith(
      expect.objectContaining({ refundMethod: "card", handedBackInCash: false })
    );

    // The account-credit route. Since #3791 its Xero leg is its own
    // (`dispatchEditReviewAccountCreditXero`), which takes no cash answer at
    // all, so the gate here is structural: a credit-paid booking with an issued
    // invoice, whose share goes back as applied credit and reaches Xero as the
    // account-credit note, must carry no cash wording on any note it queues.
    mocks.queueXeroBookingEditSettlement.mockClear();
    mocks.appliedCredit.cents = 24_000;
    mocks.appliedCredit.payment = { id: "payment-credit", creditAppliedCents: 24_000 };
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        booking: {
          memberId: "member-1",
          status: "PAID",
          payment: {
            id: "payment-credit",
            status: "SUCCEEDED",
            amountCents: 0,
            refundedAmountCents: 0,
            source: PaymentSource.INTERNET_BANKING,
            xeroInvoiceId: "inv-1",
          },
        },
      })
    );
    await complete();
    expect(mocks.giveBackAppliedCredit).toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ refundMethod: "account-credit" })
    );
    for (const [queued] of mocks.queueXeroBookingEditSettlement.mock.calls) {
      expect(queued).not.toHaveProperty("handedBackInCash", true);
      expect(queued).not.toHaveProperty("noteWording", "cash");
    }
  });

  it("MUTATION: queues NO Xero credit note when the booking has no issued invoice", async () => {
    // Without this the assertion above would pass against a dispatch that fired
    // unconditionally, which would mint a credit note against nothing.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ payment: { source: PaymentSource.STRIPE } })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // The dispatch still runs - `classifyXeroBookingEditSettlement` owns the
    // "no invoice, nothing to do" decision and is the one place it is made - but
    // it is told the truth about the invoice rather than a hopeful default.
    expect(mocks.queueXeroBookingEditSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ hasIssuedXeroInvoice: false })
    );
  });

  it("MUTATION: a raced ledger write is refused, never lost", async () => {
    // This completion holds no advisory lock, so a concurrent writer can move the
    // same `PaymentTransaction` between the read and the write. The
    // compare-and-set inside `applyLocalRefundAllocation` makes that loud; here
    // it becomes a 409 the operator can act on, with the transaction rolled back
    // and the task still OPEN.
    const { RefundAllocationRacedError } = await import(
      "@/lib/payment-transactions"
    );
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(
      new RefundAllocationRacedError()
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "priced",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("allocates against a captured payment when it issues account credit, so a later cancellation cannot refund the same cents twice", async () => {
    /*
      #3194 made this fixture's booking status load-bearing, and it is spelled
      out here rather than left absent. Since #3194 a captured payment on a
      booking still INSIDE its payment lifecycle takes the card or ledger route
      instead of this one, so the shape that still reaches the credit arm holding
      refundable money is the booking that has LEFT that lifecycle - cancelled,
      most obviously. Its cents are exactly as capable of being refunded twice,
      which is why the allocation is still written here.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          payment: {
            id: "payment-9",
            status: "SUCCEEDED",
            amountCents: 20000,
            refundedAmountCents: 0,
          },
        },
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Credited to the member account.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // #1031: an account credit consumes refundable value exactly like a card
    // refund, so the allocation has to be written or a later cancel refunds the
    // same cents a second time.
    expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
      "member-1",
      4500,
      "booking-1",
      "mod-1",
      undefined,
      tx,
      "payment-9",
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
  });

  it("MUTATION: refuses account credit against a disputed card payment (#5061 follow-up, INV-PAY-154)", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          payment: { id: "payment-9", status: "SUCCEEDED", amountCents: 20000, refundedAmountCents: 0 },
        },
      })
    );
    mocks.paymentDisputedCaptureCents.mockResolvedValue({ cents: 20000, disputes: [] });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409, message: REVIEW_CREDIT_DISPUTED_MESSAGE });
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a credit whose modification already carries one, before it claims the task (owner decision D-3032-1)", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null })
    );
    mocks.memberCreditFindUnique.mockResolvedValue({ id: "credit-existing" });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });

    // The whole point of refusing BEFORE the claim: the task is still OPEN and
    // still holds the money question. A refusal after the claim would leave it
    // COMPLETED having moved nothing, which is the "pretends money moved"
    // failure this epic exists to remove.
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.memberCreditFindUnique).toHaveBeenCalledWith({
      where: { sourceBookingModificationId: "mod-1" },
      select: { id: true },
    });
  });

  it("MUTATION: refuses a settlement it has no anchor for, rather than guessing which modification to settle against", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        reviewContext: reviewContext({ bookingModificationId: null }),
      })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("MUTATION: an unreadable reviewContext refuses rather than settling against a half-read anchor", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        // A blob the strict parser rejects. It must NOT be salvaged field by
        // field: the parser returns null for the whole object on purpose, and a
        // settlement that indexed into it would move real money on evidence
        // nothing vouched for.
        reviewContext: { version: 1, bookingModificationId: "mod-1" },
      })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
  });

  it("keeps a legacy hand-back on the ledger-mirror route untouched: no Stripe call, no credit, no anchor lookup", async () => {
    // The base fixture is a CANCELLED_BOOKING_HAND_BACK with a payment.
    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-1",
      amountCents: 9000,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.memberCreditFindUnique).not.toHaveBeenCalled();
    // A legacy hand-back carries no `BookingModification` anchor, so no
    // edit-settlement dispatch is made for it. Its Xero side is the
    // bank-transfer refund note below (`INV-PAY-101`), and only when the
    // booking has an issued invoice to refund against - this fixture has none,
    // which is every cash-settled booking (#2262): the cash never reached Xero,
    // so neither does the refund of it.
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: BookingEventType.REFUNDED })
    );
    // #3827: a CANCELLATION hand-back's refund IS its settlement - unmarked.
    expect(mocks.recordBookingEvent.mock.calls[0]![0]).not.toHaveProperty("snapshot");
    // #3599: the money handed back by hand is on the booking ledger, inside the
    // same transaction, named as a bank transfer (`INV-PAY-101`) and the officer.
    expect(vi.mocked(postHandBackLedgerLine)).toHaveBeenCalledWith({
      bookingId: "booking-1",
      lodgeId: "lodge-1",
      manualRefundTaskId: "task-1",
      amountCents: 9000,
      refundMethod: "internet-banking",
      paymentSource: null,
      noCardRefundWillPost: false,
      officerMemberId: "admin-1",
      store: tx,
    });
    // #3582: a hand-back posts no closure lines. #4516 (M4d): a journal hand-back takes lock(1),
    // then its booking row, before its claim, so its R14 posts against the owner read under that row.
    expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
    expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
    expect(vi.mocked(postReviewClosureLedgerLines)).not.toHaveBeenCalled();
  });

  it("raises the bank-transfer refund note for a completed cancellation hand-back on a booking with an issued invoice (INV-PAY-101, #3369)", async () => {
    // The hand-back with an invoice is #3369's: an internet-banking payment
    // reached Xero for a booking already cancelled and owned by an
    // organisation, so Xero shows the invoice PAID and the club owes the money
    // back by hand. Before #3529 completing that task reached Xero nowhere:
    // this completion found no anchor and logged that the invoice must be
    // corrected by hand. The money HAS gone back - the allocation above is
    // written in this transaction - so the paid invoice gets the same refund
    // note a card refund gets, worded as a bank transfer.
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 9000,
      raisedAmountCents: 9000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.OPEN,
      booking: {
        memberId: "member-1",
        status: "CANCELLED",
        payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
      },
    });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // #3880 F4: queued on the completion's own transaction, as a review's hand-back is.
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "payment-1",
      9000,
      // #4162: the payload names the hand-back it records, so a void can be matched to it.
      { createdByMemberId: "admin-1", refundMethod: "internet-banking", handBackTaskId: "task-1", store: tx }
    );
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({ limit: 1 });
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    expect(mocks.cancellationHandBackNotedOnItsOwnRecord).toHaveBeenCalledWith(tx, "payment-1", "task-1");
    // #4287 review (F4, INV-ADDPAY-043): decided AFTER the allocation, on its transaction - so under the
    // Payment row lock the allocation took first (`payment-lock-before-rebuild.test.ts`) - and before the enqueue.
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", store: tx }));
    expect(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]).toBeLessThan(mocks.cancellationHandBackNotedOnItsOwnRecord.mock.invocationCallOrder[0]!);
    expect(mocks.cancellationHandBackNotedOnItsOwnRecord.mock.invocationCallOrder[0]).toBeLessThan(mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]!);
  });

  it("a LATER cancellation hand-back's note is keyed and sized on its own task, never absorbed into the canonical note (#4287, INV-ADDPAY-043)", async () => {
    mocks.cancellationHandBackNotedOnItsOwnRecord.mockResolvedValueOnce(true);
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 3000,
      raisedAmountCents: 3000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.OPEN,
      booking: {
        memberId: "member-1",
        status: "CANCELLED",
        payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", xeroInvoiceId: "inv-1" },
      },
    });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "payment-1",
      3000,
      { createdByMemberId: "admin-1", refundMethod: "internet-banking", handBackTaskId: "task-1", paidAnotherWayTaskId: "task-1", store: tx }
    );
  });

  // #5739 (`INV-PAY-116`): the officer's answer words a cancellation's note. Both doors, both kinds of task, and
  // words only: the amount, method and task key are the same whatever they answer.
  describe("a cancellation hand-back's note says how the officer paid it (#5739)", () => {
    const TASKS = {
      "own hand-back": { occurrenceKey: null, source: "INTERNET_BANKING", ownRecord: false, keys: { handBackTaskId: "task-1" } },
      "later hand-back on its own record": { occurrenceKey: null, source: "INTERNET_BANKING", ownRecord: true, keys: { handBackTaskId: "task-1", paidAnotherWayTaskId: "task-1" } },
      "card-shortfall bank part": { occurrenceKey: "cancel-card-shortfall:booking-1", source: "STRIPE", ownRecord: false, keys: { paidAnotherWayTaskId: "task-1" } },
    } as const;
    const DOORS = {
      "Mark paid back": (handedBackInCash: boolean | null) =>
        resolveManualRefundTask({
          taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null,
          direction: null, recordedNightPrices: null, handedBackInCash,
        }, CLUB_FORMAT_TEST),
      "Already paid another way": (handedBackInCash: boolean | null) =>
        dismissHandBackWithReason({ taskId: "task-1", reason: "paid-another-way", note: "Paid at the lodge.", handedBackInCash, actingMemberId: "admin-1" }, CLUB_FORMAT_TEST),
    } as const;
    const ANSWERS = [["cash", true], ["bank transfer", false], ["no answer", null]] as const;
    const cases = (Object.keys(TASKS) as (keyof typeof TASKS)[]).flatMap((task) =>
      (Object.keys(DOORS) as (keyof typeof DOORS)[]).flatMap((door) =>
        ANSWERS
          // "Already paid another way" refuses without an answer, so it has no such note.
          .filter(([, inCash]) => door === "Mark paid back" || inCash !== null)
          .map(([label, inCash]) => ({ task, door, label, inCash }))));

    it.each(cases)("MUTATION: $task, $door, $label", async ({ task, door, inCash }) => {
      const { occurrenceKey, source, ownRecord, keys } = TASKS[task];
      if (ownRecord) mocks.cancellationHandBackNotedOnItsOwnRecord.mockResolvedValueOnce(true);
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-1", bookingId: "booking-1", paymentId: "payment-1", amountCents: 2000, raisedAmountCents: 2000,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK, occurrenceKey, status: ManualRefundTaskStatus.OPEN, payment: { source },
        booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", xeroInvoiceId: "inv-1" } },
      });
      mocks.paymentTransactionFindMany.mockResolvedValue([
        { id: "txn-bank", source: "INTERNET_BANKING", stripePaymentIntentId: null, amountCents: 2000, refundedAmountCents: 0 },
      ]);

      await DOORS[door](inCash);

      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2000, {
        createdByMemberId: "admin-1",
        refundMethod: "internet-banking",
        ...(inCash ? { noteWording: "cash" } : {}),
        ...keys,
        store: tx,
      });
      // The booking ledger's line keeps the internet-banking method either way.
      expect(vi.mocked(postHandBackLedgerLine)).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2000, refundMethod: "internet-banking" }));
    });
  });

  it("completes an EDIT refund hand-back like any hand-back but sends Xero nothing: the edit's credit note already stands (D-3813-6, INV-PAY-117)", async () => {
    // The same paid-invoice shape as the cancellation hand-back above, on a
    // LIVE booking an edit lowered. The edit queued the modification credit
    // note when it saved, so a bank-transfer refund note here would correct
    // the same money twice.
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 6000,
      raisedAmountCents: 6000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      occurrenceKey: "edit-refund-hand-back:mod-1",
      status: ManualRefundTaskStatus.OPEN,
      booking: {
        memberId: "member-1",
        lodgeId: "lodge-1",
        status: "PAID",
        payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
      },
    });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // The refund is recorded on the payment, exactly as a hand-back's is...
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-1",
      amountCents: 6000,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: BookingEventType.REFUNDED,
        amountCents: 6000,
        reason: "manual_refund_completed",
        // #3827: marked, so the narrative never reads it as a cancellation's.
        snapshot: { kind: "edit_refund_hand_back_completed", manualRefundTaskId: "task-1" },
      })
    );
    // ...and no second Xero document is raised for it.
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    // D-3813-8 is for a refund request's task only: an EDIT task still sends Xero nothing.
    expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    // #3827 (`INV-PAY-117`): it takes lock(1) FIRST, before the task is read for
    // its money and before the claim, so its completion cannot commit between
    // an edit's read of `refundedAmountCents` and its read of the open tasks.
    // #4516 (M4d): then its booking row, so its R14 reads the owner under that row.
    expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
    expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain(
      "pg_advisory_xact_lock(1)",
    );
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.manualRefundTaskFindUnique.mock.invocationCallOrder[1]!,
    );
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!,
    );
    // Nor is the officer told the invoice needs correcting by hand: the edit's
    // own credit note already corrected it.
    const { default: logger } = await import("@/lib/logger");
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("must be corrected manually"),
    );
  });

  // #3827 (`INV-PAY-117`): the cancel counted an OPEN edit refund as going
  // back to the member, so once the booking is cancelled the task is settled by
  // paying it. Dismissing it would leave the cancellation's kept figure wrong.
  describe("an edit refund hand-back on a CANCELLED booking (#3827)", () => {
    function editRefundTaskOn(bookingStatus: string) {
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-1",
        bookingId: "booking-1",
        paymentId: "payment-1",
        amountCents: 5000,
        raisedAmountCents: 5000,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: "edit-refund-hand-back:mod-1",
        status: ManualRefundTaskStatus.OPEN,
        booking: {
          memberId: "member-1",
          lodgeId: "lodge-1",
          status: bookingStatus,
          payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", xeroInvoiceId: null },
        },
      });
    }

    function dismiss(dismissReason: "raised-in-error" | null = "raised-in-error") {
      return resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "member said keep it",
        actingMemberId: "admin-1",
        recordedNightPrices: null,
        dismissReason,
      }, CLUB_FORMAT_TEST);
    }

    it("refuses the dismissal (#5355: as raised in error), under lock(1), before any claim", async () => {
      editRefundTaskOn("CANCELLED");

      await expect(dismiss()).rejects.toMatchObject({
        status: 409,
        message: EDIT_REFUND_HAND_BACK_DISMISS_AFTER_CANCEL_MESSAGE,
      });
      // lock(1), then (#4516 M4d) the booking row; refused before any claim.
      expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("#5355: on a live booking a dismissal with no reason is refused, asking for one", async () => {
      editRefundTaskOn("PAID");

      await expect(dismiss(null)).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("#5355: a CANCELLATION's own hand-back on a cancelled booking is not this rule's: raised in error dismisses it", async () => {
      editRefundTaskOn("CANCELLED");
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        ...(await mocks.manualRefundTaskFindUnique()),
        occurrenceKey: null,
      });

      await dismiss();

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ dismissalOutcome: "RAISED_IN_ERROR" }) }));
    });
  });

  // #4042 (`INV-PAY-124`): a group organiser's hand-back. The cancel already
  // booked the joiners' refunds, so it is paid, never dismissed, and paying it
  // moves nothing; it closes under lock(1), which each later share grows it under.
  describe("a group organiser's hand-back (#4042)", () => {
    function groupTask() {
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-g",
        bookingId: "org-booking",
        paymentId: null,
        payment: null,
        amountCents: 7500,
        raisedAmountCents: 7500,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: "group-organiser-hand-back:settle-1",
        lateCaptureApprovalIntentId: null,
        partPaymentReviewPaymentId: null,
        status: ManualRefundTaskStatus.OPEN,
        booking: {
          memberId: "member-1",
          lodgeId: "lodge-1",
          status: "CANCELLED",
          payment: { id: "payment-org", status: "PARTIALLY_REFUNDED", xeroInvoiceId: "inv-org" },
        },
      });
    }

    it("refuses a dismissal, under lock(1), before any claim, and tells the officer to take it to the treasurer", async () => {
      groupTask();

      await expect(
        resolveManualRefundTask({ taskId: "task-g", resolution: "dismissed", note: "organiser said keep it", actingMemberId: "admin-1", recordedNightPrices: null }, CLUB_FORMAT_TEST),
      ).rejects.toMatchObject({ status: 409, message: GROUP_ORGANISER_HAND_BACK_DISMISS_MESSAGE });
      expect(GROUP_ORGANISER_HAND_BACK_DISMISS_MESSAGE).toContain("take it to the treasurer");
      expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("marking it paid back closes it under lock(1) and writes no ledger line, allocation, Xero note or REFUNDED event", async () => {
      groupTask();
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await resolveManualRefundTask({ taskId: "task-g", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: 7500, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST);

      expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "task-g", status: ManualRefundTaskStatus.OPEN }, data: expect.objectContaining({ status: ManualRefundTaskStatus.COMPLETED, amountCents: 7500 }) }),
      );
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(postHandBackLedgerLine).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    });

    it("a total that grew since the screen loaded is refused before the claim, naming the new total", async () => {
      groupTask();

      await expect(
        resolveManualRefundTask({ taskId: "task-g", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: 4500, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST),
      ).rejects.toMatchObject({
        status: 409,
        message: "Another joiner's share was added; the organiser is now owed $75.00. Repay the difference, then mark it paid back.",
      });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });

    it("a completion that does not say the total it was shown is refused before the claim", async () => {
      groupTask();

      await expect(
        resolveManualRefundTask({ taskId: "task-g", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST),
      ).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Refresh the page and try again") });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    });
  });

  // ALP-1047 review (both lenses): the late-capture hold can stamp its marker on an OPEN #2700 question between the
  // unlocked kind read and the re-read, so the completion has not taken the booking row the approval takes before its
  // Payment row. Since #5997 it holds lock(1) (a #2700 hand-back's), and still refuses before the booking row or claim.
  it("refuses 409 when the late-capture marker lands between the head read and the re-read, before any claim (ALP-1047)", async () => {
    const question = {
      id: "task-1", bookingId: "booking-1", paymentId: "payment-1", amountCents: 5000, raisedAmountCents: 5000, kind: null, occurrenceKey: null,
      reason: deletedBookingModificationRefundReason("pi_late"), lateCaptureApprovalIntentId: null, partPaymentReviewPaymentId: null, status: ManualRefundTaskStatus.OPEN,
      booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: { id: "payment-1", status: "PAID", xeroInvoiceId: null } },
    };
    mocks.manualRefundTaskFindUnique.mockResolvedValueOnce(question).mockResolvedValueOnce({ ...question, kind: ManualRefundTaskKind.DELETED_BOOKING_LATE_CAPTURE, lateCaptureApprovalIntentId: "pi_late" });

    await expect(
      resolveManualRefundTask({ taskId: "task-1", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null, direction: null, recordedNightPrices: null }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({ status: 409, message: TASK_CHANGED_WHILE_CLOSING_MESSAGE });
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  // #3827 (owner decision D-3813-7, `INV-PAY-118`): an approved refund
  // appeal's bank-transfer task. Always on a CANCELLED booking (appeals exist
  // only after the cancel), with the paid invoice the cancellation hand-back
  // leg would otherwise write a refund note against.
  // #4097 (`INV-PAY-129`): a cancellation's card refund shortfall completes as a
  // cancellation's hand-back, and its BANK_REFUND posts on the card payment it
  // sits on - the poster declines a card payment's hand-back otherwise.
  // #4097 (`INV-PAY-129`): a cancellation's card refund shortfall completes as a
  // cancellation's hand-back: on the non-card charges first, only once the card
  // part has settled, its BANK_REFUND on the card payment, and ONE Xero note of
  // its own.
  describe("a cancellation's card refund shortfall (#4097)", () => {
    function shortfallTask(part: "bank" | "check" | "race" = "bank", xeroInvoiceId: string | null = "inv-1") {
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-9",
        bookingId: "booking-1",
        paymentId: "payment-1",
        amountCents: 2000,
        raisedAmountCents: 2000,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: { bank: "cancel-card-shortfall:booking-1", check: "cancel-card-shortfall:booking-1:check", race: RACE_KEY }[part],
        status: ManualRefundTaskStatus.OPEN,
        payment: { source: "STRIPE" },
        booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", xeroInvoiceId } },
      });
      // The payment's captured non-card charges, as the preflight reads them; no card refund row unless a case says so.
      mocks.paymentTransactionFindMany.mockResolvedValue([
        { id: "txn-card", source: "STRIPE", stripePaymentIntentId: "pi_1", amountCents: 3000, refundedAmountCents: 3000 },
        { id: "txn-bank", source: "INTERNET_BANKING", stripePaymentIntentId: null, amountCents: 2000, refundedAmountCents: 0 },
      ]);
      mocks.paymentRecoveryOperationFindUnique.mockResolvedValue(null);
      // #4154 review (M1): Stripe agrees with the race charge's refund rows (none) unless a case says otherwise.
      mocks.capacityRaceStripeRead.mockResolvedValue(part === "race" ? { readable: true, refundedCents: 0 } : null);
      // The task itself, and (for a part to check) its bank-transfer sibling, already closed unless a case says so.
      siblingBankStatus = "COMPLETED";
      const task = mocks.manualRefundTaskFindUnique.getMockImplementation();
      mocks.manualRefundTaskFindUnique.mockImplementation(async (args: { where: { id?: string; occurrenceKey?: string } }) =>
        args.where.occurrenceKey === "cancel-card-shortfall:booking-1" ? { status: siblingBankStatus } : task?.(args),
      );
    }
    let siblingBankStatus = "COMPLETED";
    // #4154: a capacity race's part to check names the race's card intent.
    const RACE_KEY = "cancel-card-shortfall:booking-1:capacity-race:pi_race:check";
    const complete = () =>
      resolveManualRefundTask({
        taskId: "task-9", resolution: "completed", note: null, actingMemberId: "admin-1",
        confirmedAmountCents: null, direction: "REFUND_TO_MEMBER", recordedNightPrices: null,
      }, CLUB_FORMAT_TEST);

    it("completes on the non-card charges first, posts its line on the card payment, and queues ONE note of its own", async () => {
      shortfallTask();
      mocks.paymentRecoveryOperationFindUnique.mockResolvedValue({ status: "SUCCEEDED", attempts: 1, nextRetryAt: null, lastError: null });

      await complete();

      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
      expect(mocks.paymentRecoveryOperationFindUnique).toHaveBeenCalledWith({
        where: {
          OR: [
            bookingCancelCardRefundRecoveryWhere("booking-1"),
            { paymentId: "payment-1", idempotencyKey: { startsWith: "card_refund_failed_later_" } },
            // #4516 review M4: and a rest of either still owed after a part "Paid another way" close.
            { paymentId: "payment-1", idempotencyKey: { startsWith: "card_refund_still_owed_" } },
          ],
        },
        orderBy: { createdAt: "asc" },
        select: { idempotencyKey: true, status: true, attempts: true, nextRetryAt: true, lastError: true },
      });
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({ paymentId: "payment-1", amountCents: 2000, store: tx, preferTransactionIds: ["txn-bank"], heldBackByTransaction: expect.any(Map), journal: expect.anything() });
      expect(vi.mocked(postHandBackLedgerLine)).toHaveBeenCalledWith(
        expect.objectContaining({ manualRefundTaskId: "task-9", amountCents: 2000, paymentSource: "STRIPE", noCardRefundWillPost: true }),
      );
      // #4516 (M4d): a cancellation's own hand-back takes lock(1), then its booking row, then (mocked) its Payment row.
      expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: BookingEventType.REFUNDED, amountCents: 2000 }));
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2000, {
        createdByMemberId: "admin-1",
        refundMethod: "internet-banking",
        paidAnotherWayTaskId: "task-9",
        store: tx,
      });
    });

    const LATER = new Date("2026-07-01T00:05:00.000Z");
    it.each([
      ["queued", { status: "PENDING", attempts: 0, nextRetryAt: LATER, lastError: null }, /still being refunded; mark this once it settles/],
      ["running", { status: "PROCESSING", attempts: 1, nextRetryAt: null, lastError: null }, /still being refunded; mark this once it settles/],
      ["refused inline, waiting for the runner", { status: "PENDING", attempts: 0, nextRetryAt: LATER, lastError: "Stripe refused" }, /failed and is waiting to retry: wait for its retry/],
      ["failed, retry scheduled", { status: "FAILED", attempts: 2, nextRetryAt: LATER, lastError: "Stripe refused" }, /failed and is waiting to retry: wait for its retry/],
      ["dead, retries spent", { status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe refused" }, /has stopped retrying: close it as Paid another way/],
      ["stranded, no retry scheduled", { status: "FAILED", attempts: 2, nextRetryAt: null, lastError: "Stripe refused" }, /has stopped retrying: close it as Paid another way/],
    ] as const)("MUTATION: is refused, before its claim, while the card part's refund is %s - naming the next step", async (_label, row, message) => {
      shortfallTask();
      mocks.paymentRecoveryOperationFindUnique.mockResolvedValue(row);

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(message) });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    // #4104 review (MM3): a card refund on the payment Stripe failed later, owed
    // again by a row of its own, is card money still moving, as the cancel's own row would be.
    it.each([
      ["waiting to be asked again", { status: "PENDING", attempts: 0, nextRetryAt: LATER, lastError: "Stripe accepted refund re_1 and later reported it failed" }, /failed and is waiting to retry/],
      ["raised dead for the treasurer", { status: "PENDING", attempts: 5, nextRetryAt: LATER, lastError: "Stripe accepted retried refund re_2 and later reported it failed too" }, /has stopped retrying: close it as Paid another way/],
    ] as const)("MUTATION: is refused while a card refund Stripe failed later is %s, though the cancel's own row has closed", async (_label, row, message) => {
      shortfallTask();
      mocks.paymentRecoveryOperationFindUnique.mockResolvedValue({ status: "SUCCEEDED", attempts: 1, nextRetryAt: null, lastError: null });
      mocks.failedLaterRecoveryRows.mockReturnValueOnce([row]);

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(message) });
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    // #4154 (`INV-PAY-135`): a capacity race's task to check waits for that race's own card refund row(s), one per intent.
    it.each([
      ["still being sent", { status: "PENDING", attempts: 0, nextRetryAt: LATER, lastError: null }, /still being refunded; mark this once it settles/],
      // #4154 review (M10): a race's own words - never "close it as Paid another way, then mark this", which its correction refuses.
      ["waiting to retry", { status: "FAILED", attempts: 2, nextRetryAt: LATER, lastError: "Stripe refused" }, /^The card refund for this booking failed and is waiting to retry: wait for its retry to go through, then mark this\. If its retries run out, the app will say what to do then\.$/],
      ["dead, retries spent", { status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe refused" }, /^The card refund for this booking has stopped retrying, so the app cannot record this part as paid back\..*Close the card refund as Paid another way on the Stuck States page.*take it to the treasurer before paying anything: the app cannot record it\. Once you have confirmed a card refund already reached the member for it, dismiss this task with a note saying how\. Then raise its refund credit note in Xero by hand/], // #4516: a part to check keeps its dismissal (owner, 15 Nov 2026)
    ] as const)("MUTATION: a capacity race's part to check is refused while its card refund is %s, and completes once it is made", async (_label, row, message) => {
      shortfallTask("race");
      raceChargeRows();
      mocks.capacityRaceRecoveryRows.mockReturnValueOnce([row]).mockReturnValueOnce([row]);

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(message) });
      await expect(complete()).rejects.toMatchObject({ message: expect.not.stringMatching(/Paid another way[^.]*, then mark this/) });
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();

      mocks.capacityRaceRecoveryRows.mockReturnValueOnce([{ status: "SUCCEEDED", attempts: 1, nextRetryAt: null, lastError: null }]);
      await complete();
      expect(vi.mocked(postHandBackLedgerLine)).toHaveBeenCalledWith(expect.objectContaining({ manualRefundTaskId: "task-9", amountCents: 2000, noCardRefundWillPost: true }));
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2000, expect.objectContaining({ refundMethod: "internet-banking", paidAnotherWayTaskId: "task-9" }));
    });

    // #4147's exact test: SQL LIKE reads the prefix's `_` as any one character, so `booking-10`'s row can come back.
    it("MUTATION: a dead capacity-race row of a booking whose id this one's begins is never this task's card refund", async () => {
      shortfallTask("race");
      raceChargeRows();
      mocks.capacityRaceRecoveryRows.mockReturnValueOnce([
        { idempotencyKey: "capacity_claim_failed_refund_recovery_booking-10_pi_other", status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe refused" },
      ]);

      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
    });

    /** The payment's captured charges as the store answers a query: the race's own card charge, a bank-paid one, and a later intent's. */
    function raceChargeRows() {
      const rows = [
        { id: "txn-race", source: "STRIPE", stripePaymentIntentId: "pi_race", amountCents: 3000, refundedAmountCents: 1000 },
        { id: "txn-bank", source: "INTERNET_BANKING", stripePaymentIntentId: null, amountCents: 2000, refundedAmountCents: 0 },
        { id: "txn-late", source: "STRIPE", stripePaymentIntentId: "pi_late", amountCents: 5000, refundedAmountCents: 0 },
      ];
      mocks.paymentTransactionFindMany.mockImplementation(async (args?: { where?: { stripePaymentIntentId?: string } }) =>
        args?.where?.stripePaymentIntentId ? rows.filter((row) => row.stripePaymentIntentId === args.where!.stripePaymentIntentId) : rows,
      );
    }

    it("MUTATION (PR #4159 F2/F4): a capacity race's part to check settles on the race's own card charge and no other - never a non-card or later-captured one", async () => {
      shortfallTask("race");
      raceChargeRows();

      await complete();

      expect(mocks.paymentTransactionFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ paymentId: "payment-1", stripePaymentIntentId: "pi_race" }) }));
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({ paymentId: "payment-1", amountCents: 2000, store: tx, preferTransactionIds: ["txn-race"], onlyTransactionIds: ["txn-race"], heldBackByTransaction: expect.any(Map), journal: expect.anything() });
    });

    it("MUTATION: an empty plan with no captured row for the race's intent - refused before any write, still OPEN, naming the blocker, the dismissal and the Xero note by hand", async () => {
      shortfallTask("race");
      mocks.paymentTransactionFindMany.mockResolvedValue([]);

      await expect(complete()).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/^The payment's records show too little of this card charge left to refund.*raise its refund credit note in Xero by hand.*\(The app could not correct the charge's records itself: the payment's records hold no captured charge/),
      });
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("the allocator's own refusal on the race's charge (the backstop) names the race's way out", async () => {
      shortfallTask("race");
      raceChargeRows();
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^The payment's records show too little of this card charge left to refund.*Then raise its refund credit note in Xero by hand/) });
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ onlyTransactionIds: ["txn-race"] }));
    });

    // ALP-1047 review (money): the race's part is allocated on its own charge alone, so its refusal reads the cash open
    // card refund rows owe THERE (`owedHeldCentsOn`), never a refund owed on another charge of the payment.
    it("MUTATION: the allocator's refusal on the race's charge never blames a card refund owed on another charge of the payment", async () => {
      shortfallTask("race");
      raceChargeRows();
      const none = { byTransaction: new Map<string, number>(), totalCents: 0 };
      vi.mocked(readHandBackAllocationHeldBack).mockResolvedValueOnce({ superseded: none, byTransaction: new Map([["txn-late", 5_000]]), owedHeldCents: 5_000 });
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^The payment's records show too little of this card charge left to refund/) });
      expect(mocks.applyLocalRefundAllocation).toHaveBeenLastCalledWith(expect.objectContaining({ onlyTransactionIds: ["txn-race"] }));

      // CONTROL: owed on the race's own charge, the same refusal waits on that refund.
      vi.mocked(readHandBackAllocationHeldBack).mockResolvedValueOnce({ superseded: none, byTransaction: new Map([["txn-race", 500], ["txn-late", 5_000]]), owedHeldCents: 5_500 });
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));
      await expect(complete()).rejects.toMatchObject({ status: 409, message: CARD_SHORTFALL_OWED_TO_ANOTHER_CARD_REFUND_MESSAGE });
    });

    // #4154 review (M4): a race's payment usually has no Xero invoice, so no note is queued - and none is asked for by hand.
    it("MUTATION: a race on a booking with no Xero invoice is never told to raise a Xero note by hand", async () => {
      shortfallTask("race", null);
      raceChargeRows();
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/^The payment's records show too little of this card charge left to refund.*The booking has no Xero invoice to credit, so no refund credit note is needed\.$/) });
    });

    // #4159 round 4 (F2): a race's stopped card refund reads the payment's Xero notes first, so it never asks for a hand
    // note where a card note may already cover the money.
    it("MUTATION (round 4, F2): a race's stopped card refund, with a card note on the payment, says to check that note - never a note by hand", async () => {
      shortfallTask("race");
      raceChargeRows();
      mocks.noteCoverage.mockResolvedValue(5_000);
      mocks.capacityRaceRecoveryRows.mockReturnValueOnce([{ status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe refused" }]);

      await expect(complete()).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/has stopped retrying.*A Xero refund credit note already on this payment may cover this money: check it, and raise one for this amount unless that note already covers it\.$/),
      });
      mocks.capacityRaceRecoveryRows.mockReturnValueOnce([{ status: "FAILED", attempts: 5, nextRetryAt: null, lastError: "Stripe refused" }]);
      await expect(complete()).rejects.toMatchObject({ message: expect.not.stringContaining("raise its refund credit note in Xero by hand") });
    });

    // #4159 round 4 (F4): the allocator's backstop refusal takes the correction's answer about Xero notes.
    it("MUTATION (round 4, F4): the allocator's backstop on a race whose payment carries a card note says to check that note", async () => {
      shortfallTask("race");
      raceChargeRows();
      mocks.noteCoverage.mockResolvedValue(5_000);
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/^The payment's records show too little of this card charge left to refund.*A Xero refund credit note already on this payment may cover this money/),
      });
    });

    // #4154 review (M1): Stripe is asked before the transaction, and a late or unread one stops the completion before any write.
    it.each([
      ["unread", { readable: false }, /^The app could not read this card charge's refunds from Stripe.*If it keeps refusing, check the charge in Stripe: if the member is owed, take it to the treasurer before paying anything: the app cannot record it\.$/], // #4516
      ["ahead of the refund rows", { readable: true, refundedCents: 1 }, /^Stripe shows \$0\.01 of this card charge refunded, but the app has recorded only \$0\.00/],
    ] as const)("MUTATION: a race whose charge Stripe reads %s is refused (409) before its claim, still OPEN", async (_label, stripe, message) => {
      shortfallTask("race");
      raceChargeRows();
      mocks.capacityRaceStripeRead.mockResolvedValue(stripe);

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(message) });
      expect(mocks.capacityRaceStripeRead).toHaveBeenCalledWith("task-9");
      expect(mocks.capacityRaceStripeRead.mock.invocationCallOrder[0]!).toBeLessThan(mocks.transaction.mock.invocationCallOrder[0]!);
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it("a member cancel's part to check keeps #4097's settlement: non-card charges first, any charge after", async () => {
      shortfallTask("check");
      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ preferTransactionIds: ["txn-bank"], onlyTransactionIds: undefined }));
    });

    it("MUTATION: a part to check is refused while its bank-transfer part is open, and completes once it is closed", async () => {
      shortfallTask("check");
      siblingBankStatus = "OPEN";
      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^Mark the bank-transfer part of this cancellation's refund first/) });
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();

      siblingBankStatus = "DISMISSED";
      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
    });

    it("MUTATION (SSOT): the non-card charges are exactly those the card plan's own predicate rejects", async () => {
      shortfallTask();
      // A Stripe-sourced charge with no intent the card refund plan cannot refund: non-card, as the plan sees it.
      mocks.paymentTransactionFindMany.mockResolvedValue([
        { id: "txn-card", source: "STRIPE", stripePaymentIntentId: "pi_1", amountCents: 3000, refundedAmountCents: 3000 },
        { id: "txn-legacy", source: "STRIPE", stripePaymentIntentId: null, amountCents: 1000, refundedAmountCents: 0 },
        { id: "txn-bank", source: "INTERNET_BANKING", stripePaymentIntentId: null, amountCents: 2000, refundedAmountCents: 0 },
      ]);
      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ preferTransactionIds: ["txn-legacy", "txn-bank"] }));
    });

    it("completes when the cancel made no card refund at all (no recovery row)", async () => {
      shortfallTask("check");
      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
    });

    it("MUTATION: where the ledger holds nothing for a part to check, the refusal says to dismiss it once the card refund is confirmed (#4516, owner 15 Nov 2026)", async () => {
      shortfallTask("check");
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/once you have confirmed the card refund reached the member, dismiss this task with a note saying how\. If it really is owed, take it to the treasurer before paying anything: the app cannot record it\.$/),
      });
    });

    it("MUTATION: where the ledger holds nothing for the bank-transfer part, the refusal says to leave it open, never to dismiss it (#4516)", async () => {
      shortfallTask("bank");
      mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

      await expect(complete()).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(/dismiss this task as raised in error\. If it really is owed, take it to the treasurer before paying anything/),
      });
    });

    it("queues no Xero note on a booking with no invoice to credit", async () => {
      shortfallTask("bank", null);
      await complete();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });
  });

  describe("an approved refund appeal's hand-back (D-3813-7)", () => {
    function appealTask() {
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-7",
        bookingId: "booking-1",
        paymentId: "payment-1",
        amountCents: 10000,
        raisedAmountCents: 10000,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: "refund-request-hand-back:req-1",
        status: ManualRefundTaskStatus.OPEN,
        booking: {
          memberId: "member-1",
          lodgeId: "lodge-1",
          status: "CANCELLED",
          payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", xeroInvoiceId: "inv-1" },
        },
      });
    }

    it("completes under lock(1): records the refund, marks its event, and queues THAT request's own note (D-3813-8)", async () => {
      appealTask();

      await resolveManualRefundTask({
        taskId: "task-7",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST);

      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
        paymentId: "payment-1",
        amountCents: 10000,
        store: tx,
       heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: BookingEventType.REFUNDED,
          amountCents: 10000,
          reason: "manual_refund_completed",
          snapshot: { kind: "refund_request_hand_back_completed", manualRefundTaskId: "task-7" },
        })
      );
      // D-3813-8: after the money moved, the request's own note for exactly
      // the amount paid back - never the cancellation's one-per-payment note.
      // Review F4: queued on the completion's OWN transaction (the outbox
      // pattern), before its commit; only the outbox kick follows it.
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).toHaveBeenCalledWith({
        paymentId: "payment-1",
        refundRequestId: "req-1",
        amountCents: 10000,
        createdByMemberId: "admin-1",
        store: tx,
      });
      expect(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.enqueueXeroRefundRequestCreditNoteOperation.mock.invocationCallOrder[0]!,
      );
      // The REFUNDED event is written after the commit, so the note came first.
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.recordBookingEvent.mock.invocationCallOrder[0]!,
      );
      expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({ limit: 1 });
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
      // lock(1), then (#4516 M4d) the booking row, both before the claim.
      expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain(
        "pg_advisory_xact_lock(1)",
      );
      expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
      expect(mocks.executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
        mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!,
      );
    });

    it("does not commit a paid-back request whose note could not be queued: the completion fails whole (review F4)", async () => {
      appealTask();
      mocks.enqueueXeroRefundRequestCreditNoteOperation.mockRejectedValueOnce(new Error("outbox write failed"));

      await expect(
        resolveManualRefundTask({
          taskId: "task-7",
          resolution: "completed",
          note: null,
          actingMemberId: "admin-1",
          confirmedAmountCents: null,
          direction: "REFUND_TO_MEMBER",
          recordedNightPrices: null,
        }, CLUB_FORMAT_TEST),
      ).rejects.toThrow("outbox write failed");
      // Thrown inside the transaction callback, so the claim and the
      // allocation roll back with it; nothing post-commit ran.
      expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
      expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
    });

    it("queues no note when the payment has no Xero invoice to answer (a permanently failing row otherwise)", async () => {
      appealTask();
      const task = await mocks.manualRefundTaskFindUnique.getMockImplementation()!();
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        ...task,
        booking: { ...task.booking, payment: { ...task.booking.payment, xeroInvoiceId: null } },
      });

      await resolveManualRefundTask({
        taskId: "task-7",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST);

      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("#5355: its dismissal with no reason is refused under lock(1) and the booking row, writing nothing", async () => {
      appealTask();

      await expect(resolveManualRefundTask({
        taskId: "task-7",
        resolution: "dismissed",
        note: "paid in person",
        actingMemberId: "admin-1",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

      // lock(1), then the booking row; refused before any claim, so the debt stays open.
      expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
      expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(vi.mocked(withdrawRefundObligation)).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();
    });
  });

  describe("#3880 F4 - the cancellation hand-back's note commits or rolls back with the hand-back", () => {
    const handBackTask = (xeroInvoiceId: string | null = "inv-1") =>
      mocks.manualRefundTaskFindUnique.mockResolvedValue({
        id: "task-1",
        bookingId: "booking-1",
        paymentId: "payment-1",
        amountCents: 9000,
        raisedAmountCents: 9000,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        status: ManualRefundTaskStatus.OPEN,
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId },
        },
      });
    const complete = () =>
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: null,
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST);

    it("MUTATION: queued INSIDE the completion, after the allocation, and the kick waits for the commit", async () => {
      handBackTask();
      let insideTransaction = false;
      let queuedInside: boolean | null = null;
      const realTransaction = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (...a: unknown[]) => {
        insideTransaction = true;
        try {
          return await realTransaction(...a);
        } finally {
          insideTransaction = false;
        }
      });
      mocks.enqueueXeroRefundCreditNoteOperation.mockImplementation(async () => {
        queuedInside = insideTransaction;
        return { queueOperationId: "op-1", message: "queued" };
      });

      await complete();

      expect(queuedInside).toBe(true);
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
      expect(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]!,
      );
      expect(mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.kickQueuedXeroOutboxOperationsIfConnected.mock.invocationCallOrder[0]!,
      );
    });

    it("MUTATION: a note that cannot be queued fails the completion, so the hand-back is never recorded without its document", async () => {
      handBackTask();
      mocks.enqueueXeroRefundCreditNoteOperation.mockRejectedValueOnce(new Error("outbox insert refused"));

      await expect(complete()).rejects.toThrow("outbox insert refused");

      expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
      expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    });

    it("a hand-back with no invoice (settled in cash) queues nothing, inside or after the commit", async () => {
      handBackTask(null);

      await complete();

      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });
  });

  it("MUTATION: a DISMISSED hand-back raises no refund note even with an issued invoice", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 9000,
      raisedAmountCents: 9000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.OPEN,
      booking: {
        memberId: "member-1",
        status: "CANCELLED",
        payment: { id: "payment-1", status: "SUCCEEDED", xeroInvoiceId: "inv-1" },
      },
    });

    // #5355: the member declined it, so the club keeps it: a dismissal that records a close-out and still no note.
    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "member asked us to keep it",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
      dismissReason: "club-keeps",
    }, CLUB_FORMAT_TEST);

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: ManualRefundTaskStatus.DISMISSED }) }));
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("MUTATION: a DISMISSED review moves nothing at all, down any route", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null })
    );

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Reviewed against the June invoice: nothing is owed.",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // DISMISSED means reviewed and nothing is due. It must not look like a
    // settlement in ANY of the three places one is recorded.
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(result.amountCents).toBeNull();
    // And no amount is written onto the row - a zero there would be the magic
    // value this epic exists to remove.
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
      where: { id: "task-1", status: ManualRefundTaskStatus.OPEN },
      data: expect.not.objectContaining({ amountCents: expect.anything() }),
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ settlementRoute: null }),
      }),
      tx
    );
  });

  it("MUTATION: a lost claim moves no money - the side effect is downstream of the claim, never beside it", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null })
    );
    // Another admin closed it between this transaction's read and its claim.
    mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Credited to the member account.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.enqueueEditFinancialReviewRefundRecovery).not.toHaveBeenCalled();
    // #3740: since the full read moved under lock(1), a real second completion
    // is refused at the read, before it reaches here. This case keeps the claim
    // honest on its own: it is fenced on OPEN, after the lock.
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "task-1", status: "OPEN" } }),
    );
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!,
    );
  });
});

/**
 * #3191 (epic #2797): settling a review also records what its unpriced nights
 * sold for.
 *
 * What these cases are about is the ORDER and the CONDITIONS, which is what this
 * module owns - the arithmetic and the fences are proved in
 * `stored-night-price-repair.test.ts` against the data they change. The property
 * that matters here is the one every writer on this path shares: a refusal
 * happens BEFORE the claim, so the task is left OPEN, and a write happens AFTER
 * it, so a lost claim writes nothing.
 */
describe("recording per-night amounts while settling (#3191)", () => {
  // #3498: one array PER REPAIRABLE STRAND. These reviews name one strand, so
  // it is one array - which is what every case below already described.
  /*
    #3498 fix round: each entry NAMES the strand it is for by the item's own
    ordinal, so a stale screen cannot bind one guest's figures to another's
    nights when the two happen to hold the same blanks for the same total.
  */
  const nightPrices = [
    {
      strandIndex: 0,
      nightPrices: [
        { date: requireCalendarDate("2026-08-02"), priceCents: 6_000 },
      ],
    },
  ];

  it("writes the nights, re-bases the strand, and audits it as its own act", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the 2024 rate card the member was quoted from.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4_500,
      direction: "REFUND_TO_MEMBER",
      // The one blank night has to absorb exactly what is left: the strand is
      // stored at $100.00, $45.00 of it is going back to the member, and $40.00
      // of it is already on the other night. $15.00.
      recordedNightPrices: [
        { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 1_500 }] },
      ],
    }, CLUB_FORMAT_TEST);

    expect(mocks.bookingGuestNightUpdateMany).toHaveBeenCalledWith({
      where: {
        bookingGuestId: "guest-1",
        stayDate: new Date("2026-08-02T00:00:00.000Z"),
        priceCents: null,
      },
      data: { priceCents: 1_500, priceSource: "OFFICER_PRICED" },
    });
    expect(mocks.bookingGuestUpdateMany).toHaveBeenCalledWith({
      where: { id: "guest-1", priceCents: 10_000 },
      data: { priceCents: 5_500 },
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.stored-night-price.record",
        category: "payment",
        severity: "important",
        entityType: "BookingGuest",
        entityId: "guest-1",
        metadata: expect.objectContaining({
          // #3498: per strand, because one closure can repair several.
          repairedStrands: [
            {
              previousGuestTotalCents: 10_000,
              newGuestTotalCents: 5_500,
              knownNightTotalCents: 4_000,
              nightPrices: [{ date: "2026-08-02", priceCents: 1_500 }],
            },
          ],
        }),
      }),
      tx,
    );
    // #3582: lock(1) is this transaction's FIRST lock — taken before the claim,
    // so the ledger fence is asked under the settle's key and no row lock is
    // held while waiting for it — and the closure posts its ledger lines with
    // the share's direction. #3740: only the task's `kind` is read before it;
    // the read that picks the money route comes after.
    // #4627: and then the closure takes its booking row, before any of its writes.
    expect(mocks.executeRaw).toHaveBeenCalledTimes(2);
    expect((mocks.executeRaw.mock.calls[1]![0] as unknown as string[]).join("?")).toMatch(/FROM "Booking" WHERE "id" = \? FOR NO KEY UPDATE/);
    expect(mocks.manualRefundTaskFindUnique.mock.calls[0]![0]).toMatchObject({ select: { kind: true } });
    // #4840 (#4844 review F3): and its booking id, which keys the booking-row lock taken before the
    // full re-read. Written once at creation like the kind (no writer updates it), so unlocked is safe.
    expect(Object.keys((mocks.manualRefundTaskFindUnique.mock.calls[0]![0] as { select: object }).select)).toEqual([
      "kind",
      "occurrenceKey",
      "bookingId",
      // #4516 (M4d): what decides whether a late-capture approval or a journal hand-back takes lock(1) and the
      // booking row. Each is written at creation and never updated.
      "lateCaptureApprovalIntentId",
      "partPaymentReviewPaymentId",
      // ALP-1117: the late cash noted on a part-payment review, compared with the read under lock(1).
      "partPaymentReviewXeroPaidAt",
      "partPaymentReviewXeroPaidCents",
      "reason",
    ]);
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.manualRefundTaskFindUnique.mock.invocationCallOrder[1]!,
    );
    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain(
      "pg_advisory_xact_lock(1)",
    );
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking-1",
        manualRefundTaskId: "task-1",
        rebaseHistoryId: "mod-rebase-1",
        settlement: { direction: "REFUND_TO_MEMBER", amountCents: 4_500 },
        officerMemberId: "admin-1",
        store: tx,
      }),
    );
  });

  it("records them on a DISMISSAL too, where nothing moves and the total does not", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Nothing owed either way; the nights were already paid for.",
      actingMemberId: "admin-1",
      recordedNightPrices: nightPrices,
    }, CLUB_FORMAT_TEST);

    expect(mocks.bookingGuestUpdateMany).toHaveBeenCalledWith({
      where: { id: "guest-1", priceCents: 10_000 },
      data: { priceCents: 10_000 },
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.stored-night-price.record",
        metadata: expect.objectContaining({ resolution: "dismissed" }),
      }),
      tx,
    );
    // #3582: a dismissal settles nothing, so it carries no share to the ledger.
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(
      expect.objectContaining({ settlement: null }),
    );
  });

  it("refuses figures that do not reconcile BEFORE the task is claimed", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "Nothing owed either way.",
        actingMemberId: "admin-1",
        recordedNightPrices: [
          { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 5_999 }] },
        ],
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({ status: 400 });

    // The task is untouched and still OPEN, so its money question survives.
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.bookingGuestNightUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a task with no strand to price rather than guessing one", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      ...editReviewTask(),
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      amountCents: 9_000,
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "cash handed back",
        actingMemberId: "admin-1",
        confirmedAmountCents: 9_000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: nightPrices,
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("writes no night prices when this review offers no price boxes - but still re-prices the booking (#3257)", async () => {
    // THE CONTROL, AND WHAT D2 LEFT OF IT. Sending no figures is still an
    // ordinary answer wherever the boxes are not offered - here the strand is
    // fully priced, so there is nothing to fill in - and it must reach the
    // strand's WRITES not at all. The strand is READ, because "are the boxes
    // offered?" is the question D2 turns on and it cannot be answered from the
    // browser.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the booking's payment history.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4_500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // #3276: the re-base that follows records the promotion build-up as
    // adjustment rows, not as a night write. No call here may write priceCents.
    expect(
      mocks.bookingGuestNightUpdateMany.mock.calls.filter(
        ([args]) => "priceCents" in ((args as { data?: object }).data ?? {}),
      ),
    ).toEqual([]);
    expect(mocks.bookingGuestUpdateMany).not.toHaveBeenCalled();
    /*
      #3257 (owner, 7 September 2026) INVERTED THE SECOND HALF OF THIS TEST. It
      used to assert the booking was not read and not re-priced, because the
      re-price rode on the repair - which is exactly how a parked removal's
      headline kept counting a guest the edit had deleted. The trigger is now the
      review CLOSING, so the booking is re-priced from the strands it still has:
      $100.00 + $80.00 against a headline the park froze at $240.00.
    */
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalPriceCents: 18_000,
          finalPriceCents: 18_000,
        }),
      }),
    );
    // Recorded under its own action, because nothing here priced a night and a
    // reader filtering for what an officer priced must not be handed this.
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.review-closure.reprice",
        category: "payment",
        entityType: "Booking",
        entityId: "booking-1",
        metadata: expect.objectContaining({
          // #3498: null rather than an empty list, so "the officer priced
          // nothing" stays distinguishable from "the officer priced these at
          // zero".
          repairedStrands: null,
          bookingRebased: true,
          bookingPriceMoved: true,
        }),
      }),
      tx,
    );
    expect(mocks.createAuditLog).not.toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.stored-night-price.record",
      }),
      tx,
    );
  });

  it("D2: REFUSES to close a review whose price boxes are offered and blank - on a dismissal as well as a completion", async () => {
    /*
      #3219 D2 (owner, 5 September 2026). Before this, closing with the boxes
      blank left the booking's headline where the park put it - and after a
      parked guest REMOVAL that headline is counting a guest the edit has
      already deleted (#3257). The officer is already warned in these words at
      the moment of decision; D2 makes that warning binding.

      Both closures are refused, and the refusal fires BEFORE the claim, so the
      task is still OPEN and its money question survives.
    */
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "Nothing owed either way.",
        actingMemberId: "admin-1",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("this review cannot be closed"),
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Priced from the booking's payment history.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4_500,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({ status: 400 });

    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.bookingGuestNightUpdateMany).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  it("D2 does NOT fire where no price boxes are offered - a legacy hand-back closes blank exactly as it always did", async () => {
    /*
      "Where the boxes are offered" is STRUCTURAL rather than a carve-out list,
      and this is the case that proves it. A legacy hand-back names no strand at
      all, so the question never reaches a summary and the close is untouched.
      #3213's withheld-share notice is exempt by the same mechanism: it reviews
      no stay and has no nights.
    */
    offerUnpricedNight();
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      ...editReviewTask(),
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      reviewContext: null,
      amountCents: 9_000,
    });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Handed back in cash at the lodge.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 9_000,
      direction: null,
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalled();
    expect(mocks.bookingGuestFindUnique).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  it("refuses a $0 settlement in words that name the control to use instead (#3195)", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Nothing owed.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 0,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST),
    ).rejects.toThrow(/close the review with no adjustment instead/);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("names DISMISS rather than 'no adjustment' on a legacy hand-back (#3195)", async () => {
    // THE CONTROL for the sentence above: the two kinds carry differently-named
    // controls, and naming the wrong one is the same dead end as saying nothing.
    //
    // Raised with NO amount, which #2971 made representable on a hand-back: a
    // legacy row that already carries one refuses a differing figure as a stale
    // screen first, so that path never reaches the zero rule at all.
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: null,
      raisedAmountCents: null,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.OPEN,
      payment: { source: PaymentSource.INTERNET_BANKING },
      reviewContext: null,
      booking: { memberId: "member-1", status: "CANCELLED", payment: null },
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Nothing owed.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 0,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST),
    ).rejects.toThrow(/dismiss the task with a note instead/);
  });
});

/**
 * #3219 (epic #2797): settling the review brings the BOOKING'S OWN headline
 * totals back into agreement with its strands.
 *
 * A parked edit deliberately freezes `Booking.totalPriceCents` and
 * `Booking.finalPriceCents`, because a parked edit is precisely one whose money
 * nobody may compute. Nothing thawed them when the review settled, so after
 * every repair the booking's headline and its nights disagreed permanently,
 * with nothing reconciling them and nothing flagging the gap.
 *
 * TWO PROPERTIES ARE LOAD-BEARING AND EACH HAS ITS OWN CASE.
 *
 * The new figures are RECOMPUTED FROM THE STRANDS, never derived by applying the
 * settled amount to what was stored. Both cases below are built so the two
 * answers differ: a delta-based writer passes neither.
 *
 * And BOTH figures move. `finalPriceCents` is the total plus the signed
 * promotion adjustment and is what settlement decisions actually read, so moving
 * only `totalPriceCents` would trade one disagreement for another.
 */
describe("re-basing the booking's headline totals while settling (#3219)", () => {
  it("a DISMISSAL re-bases them from the strands, though it settled nothing at all", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    /*
      THE CASE THE ACCEPTANCE CRITERION NAMES, and the one a delta-based fix gets
      exactly wrong. The repair runs on a dismissal too - the officer decides
      nobody owes anybody anything and still records what the nights sold for -
      and the dismissal's own audit entry says in as many words that nothing
      moved. There is no delta to apply here, and the headline still has to come
      back into agreement: the park left it at $240.00 while the strands come to
      $180.00.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Nothing owed either way; the nights were already paid for.",
      actingMemberId: "admin-1",
      recordedNightPrices: [
        { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 6_000 }] },
      ],
    }, CLUB_FORMAT_TEST);

    // Nothing was settled: the claim writes no amount and no direction.
    const claim = mocks.manualRefundTaskUpdateMany.mock.calls[0][0];
    expect(claim.data.amountCents).toBeUndefined();
    expect(claim.data.settlementDirection).toBeUndefined();

    // The strand is unmoved by the repair - $100.00 before and after - so EVERY
    // cent of the headline's move comes from the recomputation.
    expect(mocks.bookingGuestUpdateMany).toHaveBeenCalledWith({
      where: { id: "guest-1", priceCents: 10_000 },
      data: { priceCents: 10_000 },
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      // Fenced on ALL FOUR money columns as they were read inside this
      // transaction: this path holds no advisory lock, so an edit that moved any
      // of them underneath us must match nothing and become a refusal.
      where: {
        id: "booking-1",
        totalPriceCents: 24_000,
        discountCents: 0,
        promoAdjustmentCents: 0,
        finalPriceCents: 24_000,
      },
      // $100.00 + $80.00, the two strands. NOT $240.00, which is what applying
      // this dismissal's zero delta to the stored headline would leave.
      data: {
        totalPriceCents: 18_000,
        discountCents: 0,
        promoAdjustmentCents: 0,
        finalPriceCents: 18_000,
      },
    });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.stored-night-price.record",
        metadata: expect.objectContaining({
          resolution: "dismissed",
          previousBookingTotalPriceCents: 24_000,
          newBookingTotalPriceCents: 18_000,
          previousBookingFinalPriceCents: 24_000,
          newBookingFinalPriceCents: 18_000,
        }),
      }),
      tx,
    );
  });

  it("a completion moves BOTH figures to the strand sum, not to the stored figures plus the settled amount", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    /*
      #3219: THE PROMOTION FOLLOWS THE STRANDS. The frozen $10.00 adjustment is
      NOT carried through - it is recomputed against the new total, and this
      booking's redemption is gone, so the recompute answers zero and the two
      figures land together on the strand sum.

      Carrying it through is what could produce a stored price below zero, which
      is the defect this issue's promotion decision exists to remove.

      A delta-based writer would land on $195.00 and $185.00 here. The strands
      come to $135.00.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.bookingFindUnique.mockImplementation(async () =>
      frozenBooking({ promoAdjustmentCents: -1_000, finalPriceCents: 23_000 }),
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the 2024 rate card the member was quoted from.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4_500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: [
        { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 1_500 }] },
      ],
    }, CLUB_FORMAT_TEST);

    // The strand absorbed the refund: $100.00 less the $45.00 going back.
    expect(mocks.bookingGuestUpdateMany).toHaveBeenCalledWith({
      where: { id: "guest-1", priceCents: 10_000 },
      data: { priceCents: 5_500 },
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "booking-1",
        totalPriceCents: 24_000,
        discountCents: 0,
        promoAdjustmentCents: -1_000,
        finalPriceCents: 23_000,
      },
      data: {
        totalPriceCents: 13_500,
        discountCents: 0,
        // Recomputed, not carried: this booking holds no redemption any more.
        promoAdjustmentCents: 0,
        finalPriceCents: 13_500,
      },
    });

    // D1's second consequence: the re-price is in the BOOKING'S OWN HISTORY, so
    // a member asking why a later cancellation refunded less than they paid can
    // be answered from the booking rather than from an audit trail.
    expect(mocks.bookingModificationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          bookingId: "booking-1",
          modificationType: "PRICE_REBASE",
          // No money moved by this row, so no money component on it - the Xero
          // repair tool reads those to decide a second invoice is owed.
          priceDiffCents: 0,
          changeFeeCents: 0,
          newData: expect.objectContaining({
            finalPriceCents: 13_500,
            rebasedPriceMovementCents: 13_500 - 23_000,
            financialReviewResolution: "completed",
          }),
        }),
      }),
    );
  });

  it("refuses, and writes nothing, when the booking's totals moved underneath it", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    // The same answer the strand fences give one row over: this path holds no
    // advisory lock, so a concurrent edit that moved the headline has to become
    // a refusal that rolls the whole completion back rather than a lost update.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.bookingUpdateMany.mockResolvedValue({ count: 0 });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "Nothing owed either way.",
        actingMemberId: "admin-1",
        recordedNightPrices: [
          { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 6_000 }] },
        ],
      }, CLUB_FORMAT_TEST),
    ).rejects.toMatchObject({ status: 409 });

    expect(mocks.createAuditLog).not.toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.stored-night-price.record",
      }),
      tx,
    );
  });

  it("refuses when the review names a strand that is not on this booking", async () => {
    // #3219 D2: this case needs the price boxes, so the strand has a blank.
    offerUnpricedNight();
    /*
      Nothing cross-checks the guest id an EDIT_FINANCIAL_REVIEW context carries
      against the task's own bookingId, so without this guard a task pointing at
      another booking's strand would re-base THIS booking's headline from a set
      of strands that has nothing to do with it - and a booking whose guest list
      came back empty would have its headline zeroed outright.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.bookingFindUnique.mockResolvedValue({
      totalPriceCents: 24_000,
      promoAdjustmentCents: 0,
      finalPriceCents: 24_000,
      guests: [{ id: "guest-2", priceCents: 8_000 }],
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "dismissed",
        note: "Nothing owed either way.",
        actingMemberId: "admin-1",
        recordedNightPrices: [
          { strandIndex: 0, nightPrices: [{ date: requireCalendarDate("2026-08-02"), priceCents: 6_000 }] },
        ],
      }, CLUB_FORMAT_TEST),
    ).rejects.toThrow(/not on this booking/);

    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
  });

  /*
    #3257, owner decision 7 September 2026: THE TWO SHAPES THE RE-PRICE USED TO
    MISS ENTIRELY. Both are a parked guest REMOVAL, which is the case whose
    structural half commits and takes a strand away while the headline stays
    frozen, and neither offers the officer a single price box - so under the old
    trigger neither produced a repair and neither re-priced. A booking stored at
    $240.00 whose survivors sum to $80.00 kept the $240.00 permanently:
    Internet-Banking reconciliation refusing a correct payment, revenue and
    lifetime spend overstating, and no open review left to correct it.

    The pair below is deliberately one of each ANSWER, because the fix is not
    "re-price more often" - it is "re-price whenever a review closes, and DECLINE
    where the evidence is not there". Shape 1 re-prices; shape 2 must not.
  */
  it("SHAPE 1 (#3257): the review names the REMOVED guest, so no boxes - and the headline still comes off the survivors", async () => {
    // The park raised its review over the departing strand and the same
    // transaction deleted it, so the strand this task names is simply gone.
    mocks.bookingGuestFindUnique.mockResolvedValue(null);
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.bookingFindUnique.mockImplementation(async () =>
      frozenBooking({
        guests: [
          {
            id: "guest-2",
            priceCents: 8_000,
            memberId: null,
            isMember: false,
            stayStart: null,
            stayEnd: null,
            nights: [
              {
                id: "guest-2-night-1",
                stayDate: new Date("2026-08-01T00:00:00.000Z"),
                priceCents: 4_000,
                priceSource: "SOLD",
              },
              {
                id: "guest-2-night-2",
                stayDate: new Date("2026-08-02T00:00:00.000Z"),
                priceCents: 4_000,
                priceSource: "SOLD",
              },
            ],
          },
        ],
      }),
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Nothing owed; the member never paid for the guest who left.",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // Nothing was priced - there was no strand left to price.
    // #3276: the re-base that follows records the promotion build-up as
    // adjustment rows, not as a night write. No call here may write priceCents.
    expect(
      mocks.bookingGuestNightUpdateMany.mock.calls.filter(
        ([args]) => "priceCents" in ((args as { data?: object }).data ?? {}),
      ),
    ).toEqual([]);
    // And the headline stops counting the deleted guest: $80.00, not $240.00.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "booking-1",
          totalPriceCents: 24_000,
        }),
        data: expect.objectContaining({
          totalPriceCents: 8_000,
          finalPriceCents: 8_000,
        }),
      }),
    );
    expect(mocks.bookingModificationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          modificationType: "PRICE_REBASE",
          // The blocker this branch already fixed, and it must survive being
          // reached from a second path: a signed component here reads to the
          // Xero repair tool as an unbilled ask.
          priceDiffCents: 0,
          changeFeeCents: 0,
        }),
      }),
    );
  });

  // #4343: the clean-up asks the resolver to refuse a completion whose guest a
  // later removal already credited. An officer's completion is warned in the
  // queue, not refused (owner, 24 Oct 2026), so the refusal is opt-in.
  function laterRemovalReview() {
    mocks.bookingGuestFindMany.mockResolvedValue([]);
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        reviewContext: reviewContext({
          occurrence: {
            bookingId: "booking-1",
            bookingGuestId: "guest-1",
            cause: "INEXACT_STORED_NIGHT_PRICES",
            surrenderedNightDates: ["2026-08-01"],
            addedNightDates: [],
            storedEvidence: {
              guestTotalCents: 20_000,
              nightPrices: [
                { date: "2026-08-01", priceCents: 10_000 },
                { date: "2026-08-02", priceCents: 10_000 },
              ],
            },
          },
        }),
      }),
    );
  }

  const laterRemovalCompletion = {
    taskId: "task-1",
    resolution: "completed" as const,
    note: "Priced from the stored nights.",
    actingMemberId: "admin-1",
    confirmedAmountCents: 10_000,
    direction: "REFUND_TO_MEMBER" as const,
    recordedNightPrices: null,
  };

  it("MUTATION: refuses the clean-up's completion of an edit review whose guest was removed after it was raised", async () => {
    laterRemovalReview();
    await expect(
      resolveManualRefundTask({ ...laterRemovalCompletion, refuseIfGuestRemovedSinceRaised: true }, CLUB_FORMAT_TEST),
    ).rejects.toThrow(/removed after it was raised/);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("does not refuse an officer's completion of that review: the queue warns them instead (owner, 24 Oct 2026)", async () => {
    laterRemovalReview();
    await expect(resolveManualRefundTask(laterRemovalCompletion, CLUB_FORMAT_TEST)).resolves.toBeDefined();
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalled();
  });

  it("SHAPE 2 (#3257): a surviving strand with NO night rows now RE-BASES from its stored total (#4317 review H1)", async () => {
    /*
      The strand carries $80.00 and no row saying what any night of it sold for.
      Its review is raised, but boxes appear only for a strand with genuine BLANK
      nights among readable ones, so it closes with none. Until #4317 the
      closure DECLINED here and left the frozen $240 headline behind, which the
      next priced edit would have settled as if it were its own. Every night now
      has a value (`valueStrandNights`, D1), so the closure re-bases the headline
      to the sum of the guests' stored totals (D5): $80.00.
    */
    mocks.bookingGuestFindUnique.mockResolvedValue({
      id: "guest-2",
      priceCents: 8_000,
      nights: [],
    });
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        reviewContext: reviewContext({
          occurrence: {
            bookingId: "booking-1",
            bookingGuestId: "guest-2",
            cause: "NO_STORED_NIGHT_PRICES",
            surrenderedNightDates: [],
            addedNightDates: [],
            storedEvidence: { guestTotalCents: null, nightPrices: [] },
          },
        }),
      }),
    );
    mocks.bookingFindUnique.mockImplementation(async () =>
      frozenBooking({
        guests: [
          {
            id: "guest-2",
            priceCents: 8_000,
            memberId: null,
            isMember: false,
            stayStart: null,
            stayEnd: null,
            nights: [],
          },
        ],
      }),
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Nobody can say what those nights sold for.",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "booking-1", totalPriceCents: 24_000 }),
        data: expect.objectContaining({ totalPriceCents: 8_000, finalPriceCents: 8_000 }),
      }),
    );
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.review-closure.reprice",
        metadata: expect.objectContaining({
          bookingRebased: true,
          previousBookingTotalPriceCents: 24_000,
          newBookingTotalPriceCents: 8_000,
        }),
      }),
      tx,
    );
  });

  it("#3257: a closure that re-prices to the figures already stored writes NO history row", async () => {
    /*
      Now that EVERY parked review closing re-prices, the ordinary outcome on a
      booking the park never left out of step is a recomputation that lands on
      the numbers already there. That is a correct no-op, and a "Price
      Recalculated" entry recording no change would be noise on a page a member
      and an operator both read. The audit entry still records the closure.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(editReviewTask());
    mocks.bookingFindUnique.mockImplementation(async () =>
      // $100.00 + $80.00 strands under a headline that already says $180.00.
      frozenBooking({
        totalPriceCents: 18_000,
        finalPriceCents: 18_000,
      }),
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "dismissed",
      note: "Reviewed; nothing to adjust.",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.bookingModificationCreate).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.review-closure.reprice",
        metadata: expect.objectContaining({
          bookingRebased: true,
          bookingPriceMoved: false,
        }),
      }),
      tx,
    );
  });
});

/**
 * #3194 (epic #2797): A MEMBER WHO PAYS BY CARD WHILE A REVIEW IS OPEN GETS
 * THEIR CARD BACK.
 *
 * `ManualRefundTask.paymentId` is written once, when the review is raised, from
 * the booking's captured payment at that instant - and nothing ever backfills
 * it. A review parked on a booking nobody has paid yet therefore carries NULL
 * for ever.
 *
 * That combination is not rare, it is the ordinary sequence. A parked edit does
 * not disarm the booking's pay controls or its emailed payment link, on purpose:
 * one change can surrender nights nobody can value while the stay itself goes
 * ahead, and an unregistered guest has no other way to pay. So "edit parks, then
 * the member pays" happens, and before this issue it ended with a task whose
 * column said there was no card - so the officer's confirmed refund could only
 * ever become club credit, on money that had arrived on a card and could have
 * gone straight back to it.
 *
 * The fix is a re-read, not a backfill: a task with NO payment id asks the
 * booking's own row, inside the completion transaction, through the same
 * `editReviewSettlementPayment` gate the raise sites used before #4317 retired
 * them. Nothing is written, so there is no
 * second write for a webhook replay to duplicate.
 *
 * Every test here has its control, because the property being protected is
 * two-sided: the missing route has to open, and none of the existing ones may
 * move.
 */
describe("#3194 - a review raised before the member paid still refunds to their card", () => {
  /** The booking's own captured card money, as it stands at completion. */
  function paidBooking(overrides: Record<string, unknown> = {}) {
    return {
      memberId: "member-1",
      status: "PAID",
      payment: {
        id: "payment-9",
        status: "SUCCEEDED",
        amountCents: 20000,
        refundedAmountCents: 0,
        source: PaymentSource.STRIPE,
        stripeCustomerId: "cus_1",
      },
      ...overrides,
    };
  }

  it("refunds to the card the member paid with after the review was raised", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        // Raised while the booking was unpaid, so the column is null - and stays
        // null, because nothing backfills it.
        paymentId: null,
        payment: null,
        booking: paidBooking(),
      })
    );

    const result = await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the August card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // THE POINT OF THE ISSUE: the money goes back the way it came, rather than
    // becoming club credit the member never asked for and cannot spend anywhere
    // else.
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({
        // The BOOKING's payment, read at completion.
        paymentId: "payment-9",
        amountCents: 7300,
        // Still keyed to the TASK, unchanged by this issue: one edit can raise
        // two reviews against one `BookingModification`, so a modification-scoped
        // key would give two same-amount refunds the same per-slice key.
        idempotencyKeyPrefix:
          buildEditFinancialReviewRefundStripeKeyPrefix("task-1"),
      })
    );
    // And the cap was taken against that same payment BEFORE the claim, so an
    // over-cap amount would have left the task OPEN.
    expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment-9", store: tx })
    );
    expect(
      mocks.planStripeRefundAllocation.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]);
    expect(result.stripeRefundId).toBe("re_test");
  });

  it("MUTATION #4879: plans the card refund around a live superseded capture, read under the payment row", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null, payment: null, booking: paidBooking() })
    );
    const heldBack = new Map([["txn-superseded", 6_500]]);
    mocks.readSupersededCaptureHeldBack.mockResolvedValueOnce({ byTransaction: heldBack, totalCents: 6_500 });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the August card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-9");
    expect(mocks.readSupersededCaptureHeldBack).toHaveBeenCalledWith(tx, "payment-9");
    expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment-9", heldBackByTransaction: heldBack })
    );
    const lockOrder = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder;
    const readOrder = mocks.readSupersededCaptureHeldBack.mock.invocationCallOrder[0]!;
    expect(lockOrder.some((order) => order < readOrder)).toBe(true);
    expect(readOrder).toBeLessThan(mocks.planStripeRefundAllocation.mock.invocationCallOrder[0]!);
  });

  it("MUTATION #5171 review: takes the owner's member-credit key before the card arm's Payment row", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null, payment: null, booking: paidBooking() })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the August card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    // INV-LOCK-002: member credit before the Payment row, as the give-back and re-price after the claim need.
    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith("member-1", tx);
    expect(mocks.lockMemberCreditLedger.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!);
  });

  it("MUTATION #5171 review: the read-only preview plans the card arm without the member key or the Payment row", async () => {
    const route = await chooseEditReviewSettlementRoute({
      task: editReviewTask({ paymentId: null, payment: null, booking: paidBooking() }) as unknown as Parameters<typeof chooseEditReviewSettlementRoute>[0]["task"],
      amountCents: 7300,
      hasIssuedXeroInvoice: false,
      direction: "REFUND_TO_MEMBER",
      club: { zone: requireClubTimeZone("Pacific/Auckland"), format: CLUB_FORMAT_TEST },
      store: tx as unknown as Parameters<typeof chooseEditReviewSettlementRoute>[0]["store"],
      readOnlyPreview: true,
    });

    expect(route?.kind).toBe("stripe-refund");
    expect(mocks.readSupersededCaptureHeldBack).toHaveBeenCalledWith(tx, "payment-9");
    expect(mocks.lockMemberCreditLedger).not.toHaveBeenCalled();
    expect(mocks.lockPaymentForRefundedTotal).not.toHaveBeenCalled();
  });

  it("MUTATION #5171 review: names the superseded capture when only its hold-back refuses the card refund", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null, payment: null, booking: paidBooking() })
    );
    mocks.readSupersededCaptureHeldBack.mockResolvedValueOnce({ byTransaction: new Map([["txn-superseded", 6_500]]), totalCents: 6_500 });
    mocks.planStripeRefundAllocation.mockResolvedValueOnce({ slices: [], totalRefundableCents: 5_000 });

    await expect(resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the August card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST)).rejects.toMatchObject({ message: SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE, status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("persists the refund debt against that same payment, inside the transaction", async () => {
    // The crash-safety half. A refund routed by a re-read must persist its debt
    // against the payment it will actually refund, or the recovery cron replays
    // against nothing.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking(),
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the August card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.enqueueEditFinancialReviewRefundRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "payment-9",
        taskId: "task-1",
        store: tx,
      })
    );
  });

  it("mirrors it in the ledger when the money arrived by internet banking instead", async () => {
    // The same re-read, the other instrument. There is no card to reverse, so
    // the club moves the money by hand and this records the ledger mirror -
    // which is what the task would have taken had the review been raised after
    // the payment rather than before it.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking({
          payment: {
            id: "payment-9",
            status: "SUCCEEDED",
            amountCents: 20000,
            refundedAmountCents: 0,
            source: PaymentSource.INTERNET_BANKING,
            stripeCustomerId: null,
          },
        }),
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Refunded by bank transfer on 3 Sept.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-9",
      amountCents: 4500,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });

  // #3827 review F3 (`INV-PAY-117`): $300 taken by bank transfer, an edit's
  // $100 refund still promised back by hand, and a review confirming $250. The
  // ledger cap (captured less refunded, $300) would take it; net of the open
  // promise only $200 is left, so it is refused with the task left OPEN.
  it.each([
    [25000, "refused"],
    [20000, "settled"],
  ] as const)("caps a by-hand review refund of %i cents net of open hand-backs: %s", async (confirmed, outcome) => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: "payment-9",
        payment: { source: PaymentSource.INTERNET_BANKING },
        booking: paidBooking({
          payment: {
            id: "payment-9",
            status: "SUCCEEDED",
            amountCents: 30000,
            refundedAmountCents: 0,
            source: PaymentSource.INTERNET_BANKING,
            stripeCustomerId: null,
          },
        }),
      })
    );
    mocks.txPaymentFindUnique.mockResolvedValue({
      id: "payment-9",
      status: "SUCCEEDED",
      amountCents: 30000,
      refundedAmountCents: 0,
    });
    mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: 10000 } });

    const settle = resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Refunded by bank transfer.",
      actingMemberId: "admin-1",
      confirmedAmountCents: confirmed,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    if (outcome === "refused") {
      await expect(settle).rejects.toMatchObject({
        status: 400,
        message: REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE,
      });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    } else {
      await settle;
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
        paymentId: "payment-9",
        amountCents: 20000,
        store: tx,
       heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    }
    expect(mocks.txPaymentFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "payment-9" } })
    );
  });

  // ALP-1004 (`INV-PAY-117`): $300 taken by bank transfer, of which an approved appeal's $250 card refund is still owed
  // (in flight, or refused by Stripe). Only $50 is free, so a review confirming $100 is refused before its claim, in
  // the card wording (owner decision, 20 Dec 2026): the card debt lowers the cap and no open hand-back does.
  describe("a by-hand review over a card refund still owed (ALP-1004)", () => {
    const owedPayment = {
      id: "payment-9", status: "SUCCEEDED", amountCents: 30000, refundedAmountCents: 0, refunds: [],
      dashboardRefundAnswers: [],
      recoveryOperations: [{
        id: "op-appeal", type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", idempotencyKey: "refund_request_rr-1", amountCents: 25000,
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 25000 }], paymentTransactionId: null,
        createdAt: new Date("2026-06-25T00:00:00.000Z"), succeededAt: null,
      }],
    };
    const ibTask = () => editReviewTask({
      paymentId: "payment-9",
      payment: { source: PaymentSource.INTERNET_BANKING },
      booking: paidBooking({ payment: { ...owedPayment, source: PaymentSource.INTERNET_BANKING, stripeCustomerId: null } }),
    });
    const settle = (confirmedAmountCents: number) => resolveManualRefundTask({
      taskId: "task-1", resolution: "completed", note: "Refunded by bank transfer.", actingMemberId: "admin-1",
      confirmedAmountCents, direction: "REFUND_TO_MEMBER", recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
    /** The cap's read: the payment with its card refund rows. */
    const capReadAt = () => mocks.txPaymentFindUnique.mock.calls.findIndex(([args]) => (args as { select?: { recoveryOperations?: unknown } }).select?.recoveryOperations);

    beforeEach(() => {
      mocks.manualRefundTaskFindUnique.mockResolvedValue(ibTask());
      mocks.txPaymentFindUnique.mockResolvedValue(owedPayment);
    });

    it("refuses before the claim: the task stays OPEN and nothing is allocated", async () => {
      await expect(settle(10000)).rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE });
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it("settles the $50 still free, to the cent", async () => {
      await settle(5000);
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-9", amountCents: 5000 }));
    });

    it("MUTATION: takes the owner's credit key, then the Payment row, before the cap reads the payment", async () => {
      await settle(5000);

      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-9");
      const ownerKeyAt = mocks.lockBookingOwnerCreditLedger.mock.invocationCallOrder[0]!;
      const paymentRowAt = mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!;
      expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
      expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(ownerKeyAt);
      expect(ownerKeyAt).toBeLessThan(paymentRowAt);
      expect(capReadAt()).toBeGreaterThanOrEqual(0);
      expect(paymentRowAt).toBeLessThan(mocks.txPaymentFindUnique.mock.invocationCallOrder[capReadAt()]!);
      expect(paymentRowAt).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
    });

    it("the read-only preview reads the same cap without taking the Payment row", async () => {
      const route = await chooseEditReviewSettlementRoute({
        task: ibTask() as unknown as Parameters<typeof chooseEditReviewSettlementRoute>[0]["task"],
        amountCents: 5000,
        hasIssuedXeroInvoice: false,
        direction: "REFUND_TO_MEMBER",
        club: { zone: requireClubTimeZone("Pacific/Auckland"), format: CLUB_FORMAT_TEST },
        store: tx as unknown as Parameters<typeof chooseEditReviewSettlementRoute>[0]["store"],
        readOnlyPreview: true,
      });

      expect(route?.kind).toBe("local-allocation");
      expect(capReadAt()).toBeGreaterThanOrEqual(0);
      expect(mocks.lockPaymentForRefundedTotal).not.toHaveBeenCalled();
    });
  });

  it("CONTROL: a booking that still has no payment at all becomes account credit, exactly as before", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({ paymentId: null, payment: null })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Credited to the member account.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.createBookingModificationCredit).toHaveBeenCalledWith(
      "member-1",
      4500,
      "booking-1",
      "mod-1",
      undefined,
      tx,
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("MUTATION: does not reach for a payment row that has captured nothing", async () => {
    // `Payment.source` DEFAULTS to STRIPE in the schema, so a payment row alone
    // proves nothing about a card. Without the captured-status half of the gate
    // this booking would be routed to a Stripe refund of money the club never
    // received.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking({
          payment: {
            id: "payment-9",
            status: "PENDING",
            amountCents: 20000,
            refundedAmountCents: 0,
            source: PaymentSource.STRIPE,
            stripeCustomerId: "cus_1",
          },
        }),
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Credited to the member account.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).toHaveBeenCalled();
  });

  it("MUTATION: does not reach for a payment on a booking that has left its payment lifecycle", async () => {
    // The other half of the same gate, and the reason it is
    // `editReviewSettlementPayment` rather than `hasCapturedPayment` alone. A DRAFT
    // booking can hold a payment row that captured money for a lifecycle it is
    // no longer in; the raise sites refuse it, so the completion refuses it too,
    // or the two would disagree about one member's money.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking({ status: "DRAFT" }),
      })
    );

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Credited to the member account.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 4500,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).toHaveBeenCalled();
  });

  it("MUTATION: still refuses a re-read card refund larger than the capture, before it claims the task", async () => {
    // The pre-claim cap is not bypassed by the new route. A refusal here leaves
    // the task OPEN and still holding the money question; one after the claim
    // would leave it COMPLETED with nothing moved.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking(),
      })
    );
    mocks.planStripeRefundAllocation.mockResolvedValue({
      slices: [{ paymentTransactionId: "txn-1", amountCents: 5000 }],
      plannedAmountCents: 5000,
      totalRefundableCents: 5000,
    });

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Priced from the August card receipt.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 7300,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 400 });

    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a re-read card refund it has no anchor for", async () => {
    // The new route reaches the same anchor requirement as the old one. Without
    // it the Xero credit note has no modification to correct.
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: null,
        payment: null,
        booking: paidBooking(),
        reviewContext: reviewContext({ bookingModificationId: null }),
      })
    );

    await expect(
      resolveManualRefundTask({
        taskId: "task-1",
        resolution: "completed",
        note: "Priced from the August card receipt.",
        actingMemberId: "admin-1",
        confirmedAmountCents: 7300,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("CONTROL: a task that already carries a payment id is routed by that id, not by the booking's", async () => {
    /*
      The half of the change that must NOT move. Re-deriving unconditionally was
      rejected because the stored id reaches routes the booking's own row no
      longer would - a reversed manual settlement, or a booking that has left the
      settled set - and on those the amount is capped and an over-cap is REFUSED
      with the task left OPEN. Re-deriving would turn each of those refusals into
      account credit, quietly. So the stored id wins wherever it exists, and only
      the NULL is widened.
    */
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        paymentId: "payment-1",
        payment: { source: PaymentSource.STRIPE },
        // A booking whose own row would answer differently: not in a settled
        // status, so the re-read would find nothing and fall to account credit.
        booking: paidBooking({ status: "CANCELLED" }),
      })
    );
    // #3835: a cancellation that kept everything, so the share is owed whole.
    mocks.bookingEventFindFirst.mockResolvedValue(frozenCardCancellation({ settledAmountCents: 0 }));

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the June card receipt.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 7300,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment-1" })
    );
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
  });

  it("CONTROL: a legacy hand-back kind is untouched by the re-read", async () => {
    // The pre-#3032 kinds return before any of this. They are raised for
    // cash-settled bookings with no card charge to reverse, so reaching for the
    // booking's payment would invent a route they have never had.
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-1",
      bookingId: "booking-1",
      paymentId: null,
      amountCents: 9000,
      raisedAmountCents: 9000,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      status: ManualRefundTaskStatus.OPEN,
      payment: null,
      reviewContext: null,
      booking: paidBooking({ status: "CANCELLED" }),
    });

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Handed back in cash at the lodge.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 9000,
      // A legacy kind means REFUND_TO_MEMBER by its own definition; the field is
      // required so nothing on this path can leave the direction implicit.
      direction: null,
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
  });
});

/**
 * #3213 (epic #2797): the DISMISS-ONLY door for a withheld review share.
 *
 * `UNCOLLECTED_EDIT_REVIEW_SHARE` is a notice that the club may not have asked
 * for money, raised when a settled share could not be added to an edit's Xero
 * invoice because that invoice was mid-send. Nothing about it may move money.
 *
 * The hazard it is guarded against is specific rather than theoretical. A
 * COMPLETED close with no direction reads as `REFUND_TO_MEMBER` on every kind
 * older than `EDIT_FINANCIAL_REVIEW` - so without this refusal the completion
 * would assert a refund the club never made and reach the allocation path with
 * an amount that is not a refund at all. The screen offers only the dismiss
 * control; this is what makes that a guarantee rather than a UI convention.
 */
describe("#3213 - a withheld review share is dismiss-only", () => {
  function withheldShareTask(overrides: Record<string, unknown> = {}) {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-withheld",
      bookingId: "booking-1",
      // No captured payment behind it: nothing is owed back, so there is
      // nothing for a refund to be allocated against.
      paymentId: null,
      amountCents: 4500,
      raisedAmountCents: 4500,
      kind: ManualRefundTaskKind.UNCOLLECTED_EDIT_REVIEW_SHARE,
      status: ManualRefundTaskStatus.OPEN,
      booking: { memberId: "member-1", status: "CONFIRMED", payment: null },
      ...overrides,
    });
  }

  it("refuses a COMPLETED close, whatever direction and amount are posted", async () => {
    withheldShareTask();

    await expect(
      resolveManualRefundTask({
        taskId: "task-withheld",
        resolution: "completed",
        note: "billed it in Xero",
        actingMemberId: "admin-1",
        confirmedAmountCents: 4500,
        direction: "CHARGE_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toThrow(/cannot be closed as an amount settled here/i);

    // The refusal is BEFORE the claim, so the row is untouched and no money
    // path ran. Asserted rather than assumed: a guard placed after the claim
    // would still throw and would still leave a closed row behind it.
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("refuses the direction-less COMPLETED too, which is the shape that would have read as a refund", async () => {
    withheldShareTask();

    await expect(
      resolveManualRefundTask({
        taskId: "task-withheld",
        resolution: "completed",
        note: "checked Xero",
        actingMemberId: "admin-1",
        confirmedAmountCents: null,
        direction: null,
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toThrow(/cannot be closed as an amount settled here/i);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });

  it("still lets an officer DISMISS it with a note, which is how the item is closed", async () => {
    withheldShareTask();

    await resolveManualRefundTask({
      taskId: "task-withheld",
      resolution: "dismissed",
      note: "Xero already showed $45.00 on invoice INV-0142 - nothing to bill",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(1);
    const claim = mocks.manualRefundTaskUpdateMany.mock.calls[0][0] as {
      data: { status: string };
    };
    expect(claim.data.status).toBe(ManualRefundTaskStatus.DISMISSED);
    // Closing it moves nothing, which is the entire point of the kind.
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("still requires a note on the dismissal, so the record says what Xero showed", async () => {
    withheldShareTask();

    await expect(
      resolveManualRefundTask({
        taskId: "task-withheld",
        resolution: "dismissed",
        note: "   ",
        actingMemberId: "admin-1",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toThrow(/note is required/i);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("leaves every other kind completable, so the guard cannot have closed the door on the queue's real work", async () => {
    // The mutation this pins: a guard written without the kind check would
    // refuse every completion in the system.
    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "cash handed back",
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(1);
  });
});

/**
 * #3639 (owner decision 26 Sep 2026): a treasurer approving the refund of a late
 * capture on a cancelled booking. Approving it IS the automatic refund, pressed
 * by a person: the same transaction, amount, Stripe prefix and body the webhook
 * uses, so the two can never pay one capture twice. Dismissing keeps the money.
 */
describe("#3639 - approving a held late-capture refund", () => {
  function armHeldLateCapture(transaction?: Record<string, unknown>) {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-late",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 2500,
      raisedAmountCents: 2500,
      kind: "DELETED_BOOKING_LATE_CAPTURE",
      lateCaptureApprovalIntentId: "pi_late",
      reason: "The booking's own payment pi_late was captured after the booking was cancelled (#3639).",
      status: ManualRefundTaskStatus.OPEN,
      booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: null },
    });
    mocks.paymentTransactionFindUnique.mockResolvedValue({
      id: "txn-late",
      paymentId: "payment-1",
      kind: "ADDITIONAL",
      source: PaymentSource.STRIPE,
      status: "SUCCEEDED",
      amountCents: 2500,
      refundedAmountCents: 0,
      // ALP-1047: what the approval's select now reads, for the card planner's free cents.
      stripePaymentIntentId: "pi_late",
      createdAt: new Date("2026-06-30T00:00:00.000Z"),
      insertionSeq: 2,
      ...transaction,
    });
    mocks.paymentFindUnique.mockResolvedValue({ xeroInvoiceId: "inv-1" });
    mocks.enqueueLateCaptureApprovalRefundRecovery.mockResolvedValue({ id: "rec-late" });
    mocks.markLateCaptureApprovalRefundRecoverySucceeded.mockResolvedValue({ count: 1 });
    mocks.queueLateCaptureRefundCreditNote.mockResolvedValue(undefined);
    // Stripe's answer as `refundPaymentTransactions` gives it: each slice sent, with its status (ALP-1012 marks it).
    mocks.refundPaymentTransactions.mockImplementation(async ({ allocation }: { allocation: Array<{ paymentTransactionId: string; amountCents: number }> }) => ({
      refunds: allocation.map((slice) => ({ paymentIntentId: "pi_late", refundId: "re_late", amountCents: slice.amountCents, status: "succeeded", slice })),
      totalRefundedAmountCents: 2500,
    }));
  }

  function approve() {
    return resolveManualRefundTask({
      taskId: "task-late",
      resolution: "completed",
      note: null,
      actingMemberId: "treasurer-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
  }

  it("refunds the card under the webhook's own keys, after persisting the debt inside the claim", async () => {
    armHeldLateCapture();

    const result = await approve();

    const slice = [{ paymentTransactionId: "txn-late", amountCents: 2500 }];
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).toHaveBeenCalledWith({
      bookingId: "booking-1",
      paymentId: "payment-1",
      paymentIntentId: "pi_late",
      amountCents: 2500,
      allocationPlan: slice,
      store: tx,
    });
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      paymentId: "payment-1",
      amountCents: 2500,
      allocation: slice,
      metadata: { bookingId: "booking-1", reason: "cancelled_booking_late_capture" },
      idempotencyKeyPrefix: "late_cancel_refund_booking-1_pi_late",
      obligation: { scope: "capture-return", id: "pi_late" }, // #4516: the R05 the completion posted
    });
    // MUTATION (#4516, M4c probe 10): that R05, posted in the claim beside the debt, before Stripe is asked.
    // M4d: the claim now holds lock(1) and the booking row, so the owner is read under that row.
    expect(vi.mocked(postRefundObligation)).toHaveBeenCalledWith(tx, expect.anything(), { bookingId: "booking-1", scope: "capture-return",
      id: "pi_late", amountCents: 2500, origin: "OFFICER", actorMemberId: "treasurer-1", debtorRead: "booking-row" });
    expect(vi.mocked(postRefundObligation).mock.invocationCallOrder[0]).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]!);
    // #4516 review F2: the Payment row before the approval's claim; an approval closes no debt.
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
    expect(vi.mocked(closeKeptCaptureReturn)).not.toHaveBeenCalled();
    // The debt is durable BEFORE Stripe is asked, and the claim came first.
    expect(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]);
    expect(
      mocks.enqueueLateCaptureApprovalRefundRecovery.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]);
    expect(mocks.markLateCaptureApprovalRefundRecoverySucceeded).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          idempotencyKey: "late_capture_approval_refund_recovery_pi_late",
          // #4126: only a row no worker has touched.
          status: "PENDING",
          attempts: 0,
        }),
        // ALP-1012: the slice marked with the refund that made it, as the row closes.
        data: expect.objectContaining({
          status: "SUCCEEDED",
          allocationPlan: [{ paymentTransactionId: "txn-late", amountCents: 2500, madeRefundId: "re_late" }],
        }),
      }),
    );
    // Never a hand-back ledger mirror, and no member-facing REFUNDED event -
    // exactly what the automatic refund of the same money writes.
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    // The record and the Xero correction, in the one finisher the recovery
    // cron's replay uses too (review F4).
    expect(mocks.queueLateCaptureRefundCreditNote).toHaveBeenCalledWith({
      bookingId: "booking-1",
      paymentId: "payment-1",
      paymentIntentId: "pi_late",
      amountCents: 2500,
      refundId: "re_late",
      captureKind: "modification",
      approvedByMemberId: "treasurer-1",
      manualRefundTaskId: "task-late",
    });
    expect(result.stripeRefundId).toBe("re_late");
    expect(result.settlementRoute).toMatchObject({ kind: "late-capture-refund" });
  });

  // #4103 (`INV-PAY-130`): the webhook's automatic refund of this capture was
  // refused and held here. Stripe answers that slice's key with the refusal for
  // 24 hours, so the approval asks on the next key generation, persisted too.
  it("after a recorded refusal of the same slice, asks Stripe on a key it has never seen (#4103)", async () => {
    armHeldLateCapture();
    mocks.paymentRefundFindMany.mockResolvedValueOnce([
      { paymentTransactionId: "txn-late", amountCents: 2500, status: "failed" },
      { paymentTransactionId: "txn-other", amountCents: 2500, status: "failed" },
      { paymentTransactionId: "txn-late", amountCents: 900, status: "canceled" },
    ]);

    await approve();

    const slice = [{ paymentTransactionId: "txn-late", amountCents: 2500, stripeKeySuffix: "refused1" }];
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).toHaveBeenCalledWith(expect.objectContaining({ allocationPlan: slice }));
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ allocation: slice }));
  });

  it("refuses, before the claim, a capture already refunded outside the task - the task stays OPEN", async () => {
    // A dashboard refund, synced onto the row by `charge.refunded`.
    armHeldLateCapture({ status: "REFUNDED", refundedAmountCents: 2500 });

    await expect(approve()).rejects.toMatchObject({ status: 409 });

    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });

  // #4824 (MUTATION: read the capture before the lock again): a `charge.refunded` sync holds the Payment row while
  // the approval waits for it, and commits a refund of the capture as it lets go. The plan reads what the capture
  // holds only once it has the row, so it sees that refund and refuses; a plan read first would refund it again.
  it("reads what the capture holds under the Payment row, so a refund committed while it waited is refused (#4824)", async () => {
    armHeldLateCapture();
    mocks.lockPaymentForRefundedTotal.mockImplementationOnce(async () => {
      mocks.paymentTransactionFindUnique.mockResolvedValue({
        id: "txn-late", paymentId: "payment-1", kind: "ADDITIONAL", source: PaymentSource.STRIPE,
        status: "PARTIALLY_REFUNDED", amountCents: 2500, refundedAmountCents: 1000,
      });
    });

    await expect(approve()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already been refunded") });

    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentTransactionFindUnique.mock.invocationCallOrder[0]!);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
  });

  it("leaves a failed refund to the recovery cron: no close, no refund record", async () => {
    armHeldLateCapture();
    mocks.refundPaymentTransactions.mockRejectedValue(new Error("stripe down"));

    const result = await approve();

    expect(result.stripeRefundId).toBeNull();
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).toHaveBeenCalled();
    // ALP-1012: never closed - the one write is the inline error, on the row while it is still PENDING.
    expect(mocks.markLateCaptureApprovalRefundRecoverySucceeded.mock.calls).toEqual([
      [{ where: { idempotencyKey: "late_capture_approval_refund_recovery_pi_late", status: "PENDING" }, data: { lastError: "stripe down" } }],
    ]);
    expect(mocks.queueLateCaptureRefundCreditNote).not.toHaveBeenCalled();
  });

  it("leaves the record to the cron replay when the inline close is lost, so it is written once (delta D6)", async () => {
    armHeldLateCapture();
    mocks.markLateCaptureApprovalRefundRecoverySucceeded.mockResolvedValue({ count: 0 });

    const result = await approve();

    expect(result.stripeRefundId).toBe("re_late");
    expect(mocks.queueLateCaptureRefundCreditNote).not.toHaveBeenCalled();
  });

  it("keeping the payment moves nothing", async () => {
    armHeldLateCapture();

    await resolveManualRefundTask({
      taskId: "task-late",
      resolution: "dismissed",
      note: "cancellation was a mistake; booking reinstated",
      actingMemberId: "treasurer-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.enqueueLateCaptureApprovalRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    // MUTATION (#4516 review F2, M5): the Payment row before the claim, as a "Paid another way" close orders them;
    // then the kept capture's refund debt, if an automatic refund posted one, is closed in the same transaction.
    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
    expect(vi.mocked(closeKeptCaptureReturn)).toHaveBeenCalledWith(tx, expect.anything(), { bookingId: "booking-1", paymentIntentId: "pi_late", actorMemberId: "treasurer-1" });
  });

  function keep() {
    return resolveManualRefundTask({
      taskId: "task-late",
      resolution: "dismissed",
      note: "the member asked the club to keep it",
      actingMemberId: "treasurer-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
  }

  it("#3635: keeping it plans the Xero record INSIDE the claim, and finishes it after the commit", async () => {
    armHeldLateCapture();
    const plan = { kind: "change-payment", paymentIntentId: "pi_late" };
    mocks.planKeptLateCaptureXeroRecord.mockResolvedValue(plan);

    await keep();

    expect(mocks.planKeptLateCaptureXeroRecord).toHaveBeenCalledWith({
      manualRefundTaskId: "task-late",
      bookingId: "booking-1",
      paymentIntentId: "pi_late",
      actingMemberId: "treasurer-1",
      clubZone: expect.any(String),
      store: tx,
    });
    expect(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.planKeptLateCaptureXeroRecord.mock.invocationCallOrder[0]);
    expect(mocks.finishKeptLateCaptureXeroRecord).toHaveBeenCalledWith(plan);
    // Keeping withdraws nothing.
    expect(mocks.settleKeptLateCaptureRecordOnApproval).not.toHaveBeenCalled();
  });

  it("#3635: a replayed keep loses the claim and records nothing in Xero", async () => {
    armHeldLateCapture();
    mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 0 });

    await expect(keep()).rejects.toMatchObject({ status: 409 });

    expect(mocks.planKeptLateCaptureXeroRecord).not.toHaveBeenCalled();
    expect(mocks.finishKeptLateCaptureXeroRecord).not.toHaveBeenCalled();
  });

  it("#3635: approving the refund records nothing as kept", async () => {
    armHeldLateCapture();

    await approve();

    expect(mocks.planKeptLateCaptureXeroRecord).not.toHaveBeenCalled();
    expect(mocks.finishKeptLateCaptureXeroRecord).toHaveBeenCalledWith({ kind: "none" });
  });

  it("#3635: approving a reopened keep settles its record INSIDE the claim, before the refund", async () => {
    armHeldLateCapture();

    await approve();

    expect(mocks.settleKeptLateCaptureRecordOnApproval).toHaveBeenCalledWith({
      manualRefundTaskId: "task-late",
      paymentIntentId: "pi_late",
      store: tx,
    });
    expect(
      mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.settleKeptLateCaptureRecordOnApproval.mock.invocationCallOrder[0]);
    // The refund leaves after the commit, so the credit-note check it feeds
    // already sees the withdrawal.
    expect(
      mocks.settleKeptLateCaptureRecordOnApproval.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]);
  });

  it("#3635: a replayed approval loses the claim and withdraws nothing", async () => {
    armHeldLateCapture();
    mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 0 });

    await expect(approve()).rejects.toMatchObject({ status: 409 });
    expect(mocks.settleKeptLateCaptureRecordOnApproval).not.toHaveBeenCalled();
  });
});

/**
 * #3639: the confirm route's #2700 task completes as a HAND-BACK - a ledger
 * mirror of money the club returned itself. If Stripe already returned that
 * capture (a dashboard refund synced by `charge.refunded`, or the webhook's own
 * refund), recording a hand-back as well counts one refund twice. The capture is
 * the one whose frozen reason sentence the task carries.
 */
describe("#3639 - a #2700 hand-back asks what already happened to its capture", () => {
  // The REAL builder: the sentence is the key, so a copy here could agree with
  // a wrong writer.
  const REASON_FOR = deletedBookingModificationRefundReason;

  // #4843: `kind` null is a row raised before the column existed; `reason` overrides the #2700 sentence.
  function armHandBack(
    capture: { refundedAmountCents: number } | null,
    row: { kind?: "DELETED_BOOKING_LATE_CAPTURE" | null; reason?: string } = {},
  ) {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-2700",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 2500,
      raisedAmountCents: 2500,
      kind: row.kind === undefined ? "DELETED_BOOKING_LATE_CAPTURE" : row.kind,
      lateCaptureApprovalIntentId: null,
      reason: row.reason ?? REASON_FOR("pi_mod"),
      status: ManualRefundTaskStatus.OPEN,
      booking: { memberId: "member-1", lodgeId: "lodge-1", status: "CANCELLED", payment: null },
    });
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { id: "txn-primary", paymentId: "payment-1", stripePaymentIntentId: "pi_primary", amountCents: 12000, refundedAmountCents: 0 },
      ...(capture
        ? [{ id: "txn-mod", paymentId: "payment-1", stripePaymentIntentId: "pi_mod", amountCents: 2500, ...capture }]
        : []),
    ]);
  }

  function complete() {
    return resolveManualRefundTask({
      taskId: "task-2700",
      resolution: "completed",
      note: "paid back by bank transfer",
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
  }

  it("still records the hand-back while Stripe holds the whole capture", async () => {
    armHandBack({ refundedAmountCents: 0 });

    await complete();

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment-1",
      amountCents: 2500,
      store: tx,
     heldBackByTransaction: expect.any(Map), journal: expect.anything(),});
    // #5997 (`INV-PAY-150`): a #2700 hand-back takes lock(1) first, so its allocation reads the full hold-back: the
    // cash open card refund rows owe as well as the superseded one.
    // MUTATION: drop `isLateCaptureHandBackTask(head)` from `holdsGlobalLock` and no lock(1) is taken and this reads `false`.
    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!);
    expect(readHandBackAllocationHeldBack).toHaveBeenCalledExactlyOnceWith(tx, "payment-1", true);
    // #4838: the Payment row before the capture is read, and so before the claim.
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentTransactionFindMany.mock.invocationCallOrder[0]!);
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
  });

  // #5997 review F1: refused for the cash an open card refund row owes, it names the way out this task has. Its Dismiss
  // asks no reason (it is not a journal hand-back), so it is told to dismiss, never sent to the treasurer to close it.
  // MUTATION: drop the `isLateCaptureHandBackTask(task) ? "dismiss"` arm and this reads the treasurer's sentence.
  it("refused for an open card refund row's cash, it is told to dismiss if that refund already pays it", async () => {
    armHandBack({ refundedAmountCents: 0 });
    vi.mocked(readHandBackAllocationHeldBack).mockResolvedValueOnce({ superseded: { byTransaction: new Map(), totalCents: 0 }, byTransaction: new Map([["txn-card", 5_000]]), owedHeldCents: 5_000 });
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new Error("Refund amount exceeds captured payments"));

    await expect(complete()).rejects.toMatchObject({ status: 409, message: HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES.dismiss });
    expect(HAND_BACK_OWED_TO_ANOTHER_CARD_REFUND_MESSAGES.dismiss).toContain("If that card refund already pays the member this money, dismiss this task; if not, check both with the treasurer.");
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  // #5997 review F2: the capture's own refund to the card reserved and not yet recorded (the webhook's automatic one,
  // in flight) is the same money. Under lock(1) the allocation would hold those cents back and land the hand-back on
  // the kept primary charge, and the webhook would then record its refund too: one capture counted back twice.
  // MUTATION: drop the in-flight read from `assertLateCaptureHandBackStillOwed` and this completes on the primary.
  it("refuses, before the claim, while the capture's own refund is in flight - the task stays OPEN", async () => {
    armHandBack({ refundedAmountCents: 0 });
    vi.mocked(readUnrowedReservedCentsOnCharge).mockResolvedValueOnce(2500);

    await expect(complete()).rejects.toMatchObject({ status: 409, message: LATE_CAPTURE_HAND_BACK_REFUND_IN_FLIGHT_MESSAGE });

    expect(readUnrowedReservedCentsOnCharge).toHaveBeenCalledExactlyOnceWith(tx, "payment-1", "txn-mod");
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(readUnrowedReservedCentsOnCharge).mock.invocationCallOrder[0]!);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("refuses, before the claim, a capture Stripe already refunded - the task stays OPEN", async () => {
    // Refunded in the Stripe dashboard. The primary payment still has room, so
    // without this check the hand-back would land on IT and count twice.
    armHandBack({ refundedAmountCents: 2500 });

    await expect(complete()).rejects.toMatchObject({ status: 409 });

    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  // #4838 (MUTATION: read the capture before the lock again): a `charge.refunded` sync holds the Payment row while
  // the hand-back waits for it, and commits a dashboard refund of the capture as it lets go. The hand-back reads its
  // capture only once it has the row, so it sees that refund and refuses; read first, the mirror would land on the
  // primary's headroom and count one refund twice.
  it("reads its capture under the Payment row, so a refund committed while it waited is refused (#4838)", async () => {
    armHandBack({ refundedAmountCents: 0 });
    mocks.lockPaymentForRefundedTotal.mockImplementationOnce(async () => {
      mocks.paymentTransactionFindMany.mockResolvedValue([
        { stripePaymentIntentId: "pi_primary", amountCents: 12000, refundedAmountCents: 0 },
        { stripePaymentIntentId: "pi_mod", amountCents: 2500, refundedAmountCents: 2500 },
      ]);
    });

    await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already been refunded") });

    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentTransactionFindMany.mock.invocationCallOrder[0]!);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("refuses when the task's capture cannot be found, rather than guessing", async () => {
    armHandBack(null);

    await expect(complete()).rejects.toMatchObject({ status: 409 });
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  // #4843 (MUTATION: gate on the kind alone again): `kind` was added with no backfill, so a #2700 row raised
  // before it carries NULL and only its reason sentence says what it is. It gets the same check, under the row.
  describe("a legacy #2700 row with no kind (#4843)", () => {
    it("is refused, before the claim, once Stripe refunded its capture - read under the Payment row", async () => {
      armHandBack({ refundedAmountCents: 2500 }, { kind: null });

      await expect(complete()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already been refunded") });

      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentTransactionFindMany.mock.invocationCallOrder[0]!);
      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    });

    it("still records the hand-back while Stripe holds the whole capture", async () => {
      armHandBack({ refundedAmountCents: 0 }, { kind: null });

      await complete();

      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentTransactionFindMany.mock.invocationCallOrder[0]!);
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({ paymentId: "payment-1", amountCents: 2500, store: tx, heldBackByTransaction: expect.any(Map), journal: expect.anything() });
      // #5997: found by its sentence, so it takes lock(1) first and its allocation reads the full hold-back too.
      expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!);
      expect(readHandBackAllocationHeldBack).toHaveBeenCalledExactlyOnceWith(tx, "payment-1", true);
    });

    it("leaves a NULL-kind row with any other reason alone: a cancellation's own hand-back asks nothing of a capture", async () => {
      armHandBack(null, { kind: null, reason: "Cash refund owed after the cancellation." });

      await complete();

      expect(mocks.paymentTransactionFindMany).not.toHaveBeenCalled();
      expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({ paymentId: "payment-1", amountCents: 2500, store: tx, heldBackByTransaction: expect.any(Map), journal: expect.anything() });
    });
  });

  it("still lets it be dismissed, which moves nothing", async () => {
    armHandBack({ refundedAmountCents: 2500 });

    await resolveManualRefundTask({
      taskId: "task-2700",
      resolution: "dismissed",
      note: "already refunded in Stripe",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });
});

/**
 * #3643 (owner decision 28 Sep 2026, `INV-PAY-107`): the part-payment review a
 * DECISION 2 cancel raises. Its kind is the ordinary hand-back one, so only the
 * marker says it records money the club settles in Xero - and the door has to
 * read the marker, or a completion would reach the hand-back allocation path.
 */
describe("#3643 - a part-payment review is dismiss-only", () => {
  function reviewTask() {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-review",
      bookingId: "booking-1",
      paymentId: null,
      amountCents: null,
      raisedAmountCents: null,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      lateCaptureApprovalIntentId: null,
      partPaymentReviewPaymentId: "payment-1",
      status: ManualRefundTaskStatus.OPEN,
      booking: { memberId: null, status: "CANCELLED", payment: null },
    });
  }

  it("refuses a COMPLETED close before the claim, even with an amount posted", async () => {
    reviewTask();

    await expect(
      resolveManualRefundTask({
        taskId: "task-review",
        resolution: "completed",
        note: "refunded the school",
        actingMemberId: "admin-1",
        confirmedAmountCents: 5000,
        direction: "REFUND_TO_MEMBER",
        recordedNightPrices: null,
      }, CLUB_FORMAT_TEST)
    ).rejects.toThrow(/settles in Xero/);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  it("dismisses it with a note, moving nothing and saying so in the audit", async () => {
    reviewTask();

    const result = await resolveManualRefundTask({
      taskId: "task-review",
      resolution: "dismissed",
      note: "Refunded $50 to the school by bank transfer; cleared the rest in Xero",
      actingMemberId: "admin-1",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

    expect(result.partPaymentReview).toBe(true);
    const claim = mocks.manualRefundTaskUpdateMany.mock.calls[0][0] as {
      data: { status: string };
    };
    expect(claim.data.status).toBe(ManualRefundTaskStatus.DISMISSED);
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: "Part payment settled in Xero closed as dealt with, no money moved here",
      }),
      expect.anything(),
    );
  });

  const dismiss = (shownLateCash?: { partPaymentReviewXeroPaidAt: Date; partPaymentReviewXeroPaidCents: number } | null) =>
    resolveManualRefundTask({ taskId: "task-review", resolution: "dismissed", note: "Settled in Xero", actingMemberId: "admin-1", recordedNightPrices: null, shownLateCash }, CLUB_FORMAT_TEST);

  // ALP-1117 (`INV-PAY-108`): the settle notes late cash on the review under lock(1).
  it("MUTATION: a dismissal takes lock(1) before it reads the review it closes (ALP-1117)", async () => {
    reviewTask();

    await dismiss();

    expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
    const [, reRead] = mocks.manualRefundTaskFindUnique.mock.invocationCallOrder;
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(reRead!);
  });

  it.each([
    ["the first cash noted", { partPaymentReviewXeroPaidAt: null, partPaymentReviewXeroPaidCents: null }],
    ["more cash noted", { partPaymentReviewXeroPaidAt: new Date("2026-06-30T00:00:00.000Z"), partPaymentReviewXeroPaidCents: 12_000 }],
  ])("MUTATION: refuses 409 when %s while it waited for lock(1), before any claim (ALP-1117)", async (_name, seen) => {
    reviewTask();
    const review = await mocks.manualRefundTaskFindUnique();
    mocks.manualRefundTaskFindUnique.mockReset();
    mocks.manualRefundTaskFindUnique
      .mockResolvedValueOnce({ ...review, ...seen })
      .mockResolvedValueOnce({ ...review, partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"), partPaymentReviewXeroPaidCents: 30_000 });

    await expect(dismiss()).rejects.toMatchObject({ status: 409, message: TASK_CHANGED_WHILE_CLOSING_MESSAGE });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  const noted = (cents: number) => ({ partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"), partPaymentReviewXeroPaidCents: cents });
  const notedReview = async (cents: number) => {
    reviewTask();
    const review = await mocks.manualRefundTaskFindUnique();
    mocks.manualRefundTaskFindUnique.mockResolvedValue({ ...review, ...noted(cents) });
  };

  it.each([
    ["showed no cash", null],
    ["showed less cash", noted(12_000)],
  ])("MUTATION: refuses 409 a dismissal from a screen that %s, though the note was there when the request arrived (ALP-1117)", async (_name, shownLateCash) => {
    await notedReview(30_000);

    await expect(dismiss(shownLateCash)).rejects.toMatchObject({ status: 409, message: TASK_CHANGED_WHILE_CLOSING_MESSAGE });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("closes a review whose noted cash the screen showed, or whose older page said nothing of it (ALP-1117)", async () => {
    await notedReview(30_000);
    await dismiss(noted(30_000));
    await dismiss();
    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(2);
  });
});

/**
 * #3835: a card-paid booking cancelled before its review completes. The card
 * route refunds only what the cancellation's refund left owed - planned,
 * capped, frozen as the debt, sent, posted on the ledger and told to Xero at
 * that figure, never the typed share. The figures themselves are
 * `edit-financial-review-cancel-netting.test.ts`'s.
 */
describe("#3835 - a review completed after a card-paid booking was cancelled", () => {
  const cancelledCardTask = () =>
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        payment: { source: PaymentSource.STRIPE },
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          checkIn: new Date("2026-08-01T00:00:00.000Z"),
          lodgeId: "lodge-1",
          payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 8_000, source: PaymentSource.STRIPE, stripeCustomerId: null, xeroInvoiceId: "inv-1" },
        },
      }),
    );
  const complete = () =>
    resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the booking's own payment history.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 5_000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

  it("MUTATION: cancelled at 50% less $20 ($80 back), a $50 share refunds the $25 still owed - not $50", async () => {
    cancelledCardTask();
    mocks.bookingEventFindFirst.mockResolvedValue(frozenCardCancellation({ settledAmountCents: 8_000 }));
    vi.mocked(loadCancellationPolicy).mockResolvedValueOnce([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }]);

    const result = await complete();

    expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", amountCents: 2_500 }));
    expect(mocks.enqueueEditFinancialReviewRefundRecovery).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "REFUNDED", amountCents: 2_500 }));
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(
      expect.objectContaining({ settlement: { direction: "REFUND_TO_MEMBER", amountCents: 2_500 } }),
    );
    // The task keeps the share the officer typed, as #3791's does.
    expect(result.amountCents).toBe(5_000);
    expect(result.settlementAmountCents).toBe(2_500);
  });

  it("MUTATION: cancelled at 100%, nothing is owed: the task completes with no refund, no debt, no event, no stand-in and a receipt that says so", async () => {
    cancelledCardTask();
    mocks.bookingEventFindFirst.mockResolvedValue(frozenCardCancellation({ settledAmountCents: 20_000 }));

    const result = await complete();

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueEditFinancialReviewRefundRecovery).not.toHaveBeenCalled();
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(expect.objectContaining({ settlement: null }));
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    expect(completionMessage(result, CLUB_FORMAT_TEST)).toMatch(/^Nothing further was credited or refunded/);
  });

  /** The same booking paid by internet banking: its cancellation returned account credit (#3527 D2). */
  const cancelledBankTransferTask = () =>
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        payment: { source: PaymentSource.INTERNET_BANKING },
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          checkIn: new Date("2026-08-01T00:00:00.000Z"),
          lodgeId: "lodge-1",
          payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 8_000, source: PaymentSource.INTERNET_BANKING, stripeCustomerId: null, xeroInvoiceId: "inv-1" },
        },
      }),
    );
  const creditedCancellation = (settledAmountCents: number) => {
    const frozen = frozenCardCancellation({ settledAmountCents });
    return { ...frozen, snapshot: { ...frozen.snapshot, refundMethod: "credit" } };
  };

  it("MUTATION: bank transfer, cancelled at 50% less $20 ($80 credited): the hand-back, its line and its event are the $25 still owed, and the officer is told that figure", async () => {
    cancelledBankTransferTask();
    mocks.bookingEventFindFirst.mockResolvedValue(creditedCancellation(8_000));
    vi.mocked(loadCancellationPolicy).mockResolvedValueOnce([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }]);

    const result = await complete();

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", amountCents: 2_500 }));
    expect(vi.mocked(postHandBackLedgerLine)).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "REFUNDED", amountCents: 2_500 }));
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(
      expect.objectContaining({ settlement: { direction: "REFUND_TO_MEMBER", amountCents: 2_500 } }),
    );
    expect(result.settlementAmountCents).toBe(2_500);
    expect(completionMessage(result, CLUB_FORMAT_TEST)).toMatch(/^Only \$25\.00 of the \$50\.00 share was still owed/);
  });

  it("MUTATION: bank transfer, cancelled at 100%: completes with no hand-back, no line, no event and nothing for Xero", async () => {
    cancelledBankTransferTask();
    mocks.bookingEventFindFirst.mockResolvedValue(creditedCancellation(20_000));

    const result = await complete();

    expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(vi.mocked(postHandBackLedgerLine)).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
    expect(completionMessage(result, CLUB_FORMAT_TEST)).toMatch(/^Nothing further was credited or refunded/);
  });

  /** $50 card + $150 applied credit, cancelled at 50% (no fee): $25 card refund promised, $75 restored. */
  const cardPlusCreditCancellation = () => {
    mocks.appliedCredit.cents = 15_000;
    vi.mocked(loadCancellationPolicy).mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 0 }]);
    const frozen = frozenCardCancellation({ settledAmountCents: 2_500, paidAmountCents: 5_000, appliedCreditCents: 15_000, creditRestoredCents: 7_500 });
    mocks.bookingEventFindFirst.mockResolvedValue(frozen);
  };
  const completeAt = (confirmedAmountCents: number) =>
    resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the booking's own payment history.",
      actingMemberId: "admin-1",
      confirmedAmountCents,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

  it("MUTATION: review F1 - a $100 share on $50 card + $150 credit sends $25 to the card and gives $25 of credit back, never $50 to the card", async () => {
    cancelledCardTask();
    cardPlusCreditCancellation();

    const result = await completeAt(10_000);

    expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.enqueueEditFinancialReviewRefundRecovery).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.giveBackAppliedCredit).toHaveBeenCalledWith(expect.objectContaining({ bookingId: "booking-1", sourceBookingId: "booking-1" }), tx);
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "CREDITED", amountCents: 2_500 }));
    expect(vi.mocked(postReviewClosureLedgerLines)).toHaveBeenCalledWith(
      expect.objectContaining({ settlement: { direction: "REFUND_TO_MEMBER", amountCents: 5_000 } }),
    );
    expect(completionMessage(result, CLUB_FORMAT_TEST)).toBe("Refund sent back to the card. $25.00 was given back as account credit.");
  });

  it("MUTATION: review F1 - the card cap counts the card refunds already promised and not yet made", async () => {
    cancelledCardTask();
    mocks.bookingEventFindFirst.mockResolvedValue(frozenCardCancellation({ settledAmountCents: 0 }));
    // $200 captured and none of it refunded yet - but $180 is promised to Stripe.
    mocks.planStripeRefundAllocation.mockResolvedValue({ slices: [], plannedAmountCents: 5_000, totalRefundableCents: 20_000 });
    mocks.paymentRecoveryOperationAggregate.mockResolvedValue({ _sum: { amountCents: 18_000 } });

    await expect(complete()).rejects.toMatchObject({
      status: 409,
      // Named: the payment history alone would show $200 of headroom.
      message: expect.stringMatching(/^This booking's card already has \$180\.00 of refunds promised and not yet made .* only \$20\.00 of the \$50\.00/),
    });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentRecoveryOperationAggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        paymentId: "payment-1",
        status: { in: ["PENDING", "PROCESSING", "FAILED"] },
        // A dead refund is a person's; a hand refund lowers the headroom instead.
        NOT: { status: { in: ["PENDING", "FAILED"] }, OR: [{ nextRetryAt: null }, { attempts: { gte: 5 } }] },
      }),
    }));
    // #4104: a refund Stripe accepted and failed later, owed again, is promised too.
    expect(mocks.paymentRecoveryOperationAggregate).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        OR: expect.arrayContaining([{ idempotencyKey: { startsWith: "card_refund_failed_later_" } }]),
      }),
    }));
  });

  it("MUTATION: refuses with the task OPEN where the cancellation's refund cannot be reproduced", async () => {
    cancelledCardTask();

    await expect(complete()).rejects.toMatchObject({ status: 409 });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });
});

describe("#3880 - a review's refund on a cancelled booking reaches Xero as the cancellation's own refund does", () => {
  const cancelledTask = (source: PaymentSource, xeroInvoiceId: string | null = "inv-1") =>
    mocks.manualRefundTaskFindUnique.mockResolvedValue(
      editReviewTask({
        payment: { source },
        booking: {
          memberId: "member-1",
          status: "CANCELLED",
          checkIn: new Date("2026-08-01T00:00:00.000Z"),
          lodgeId: "lodge-1",
          payment: { id: "payment-1", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 8_000, source, stripeCustomerId: null, xeroInvoiceId },
        },
      }),
    );
  /** The cancellation's frozen record: card at the tier, or (bank transfer) as account credit. */
  const cancelledAt = (settledAmountCents: number, refundMethod: "card" | "credit") => {
    const frozen = frozenCardCancellation({ settledAmountCents });
    mocks.bookingEventFindFirst.mockResolvedValue({ ...frozen, snapshot: { ...frozen.snapshot, refundMethod } });
  };
  const completeAt = (confirmedAmountCents = 5_000) =>
    resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the booking's own payment history.",
      actingMemberId: "admin-1",
      confirmedAmountCents,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
  const fiftyLessTwenty = () =>
    vi.mocked(loadCancellationPolicy).mockResolvedValueOnce([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }]);
  /** Nothing reaches the cancelled invoice: no edit note, no reopening allocation. */
  const invoiceLeftAsTheCancellationLeftIt = () => expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();

  it.each([
    { route: "card", source: PaymentSource.STRIPE, cancelMethod: "card", refundMethod: "card" },
    { route: "bank transfer", source: PaymentSource.INTERNET_BANKING, cancelMethod: "credit", refundMethod: "internet-banking" },
  ] as const)("MUTATION: $route, cancelled at half less a twenty-dollar fee: one refund note for the 2500 cents still owed, worded by its route and keyed on the task", async ({ source, cancelMethod, refundMethod }) => {
    cancelledTask(source);
    cancelledAt(8_000, cancelMethod);
    fiftyLessTwenty();

    await completeAt();

    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2_500, {
      createdByMemberId: "admin-1",
      refundMethod,
      reviewTaskId: "task-1",
      // The hand-back's row is queued on the completion's own transaction (L2).
      ...(source === PaymentSource.INTERNET_BANKING ? { store: tx } : {}),
    });
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({ limit: 1 });
    invoiceLeftAsTheCancellationLeftIt();
  });

  it("MUTATION: #3935 - the officer's 'In cash' answer words the cancelled booking's refund note as cash, and moves nothing else", async () => {
    // `INV-PAY-116`: words only. The same payment, amount, method, task key and
    // in-transaction store as the bank-transfer note above; only `noteWording`.
    cancelledTask(PaymentSource.INTERNET_BANKING);
    cancelledAt(8_000, "credit");
    fiftyLessTwenty();

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Handed back in cash at the lodge.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 5_000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
      handedBackInCash: true,
    }, CLUB_FORMAT_TEST);

    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2_500, {
      createdByMemberId: "admin-1",
      refundMethod: "internet-banking",
      noteWording: "cash",
      reviewTaskId: "task-1",
      store: tx,
    });
    invoiceLeftAsTheCancellationLeftIt();
  });

  it("MUTATION: #3935 - a card refund on a cancelled booking is never worded as cash, whatever the request sends", async () => {
    cancelledTask(PaymentSource.STRIPE);
    cancelledAt(8_000, "card");
    fiftyLessTwenty();

    await resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Settled.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 5_000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
      handedBackInCash: true,
    }, CLUB_FORMAT_TEST);

    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "payment-1",
      2_500,
      expect.objectContaining({ refundMethod: "card", reviewTaskId: "task-1" }),
    );
    expect(mocks.enqueueXeroRefundCreditNoteOperation.mock.calls[0]![2]).not.toHaveProperty("noteWording");
  });

  it("MUTATION: the bank-transfer hand-back's note is queued INSIDE the completion, after its allocation - and the kick waits for the commit", async () => {
    cancelledTask(PaymentSource.INTERNET_BANKING);
    cancelledAt(8_000, "credit");
    fiftyLessTwenty();
    let insideTransaction = false;
    let queuedInside: boolean | null = null;
    const realTransaction = mocks.transaction.getMockImplementation()!;
    mocks.transaction.mockImplementation(async (...a: unknown[]) => {
      insideTransaction = true;
      try {
        return await realTransaction(...a);
      } finally {
        insideTransaction = false;
      }
    });
    mocks.enqueueXeroRefundCreditNoteOperation.mockImplementation(async () => {
      queuedInside = insideTransaction;
      return { queueOperationId: "op-1", message: "queued" };
    });

    await completeAt();

    expect(queuedInside).toBe(true);
    expect(mocks.applyLocalRefundAllocation.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]!,
    );
    expect(mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.kickQueuedXeroOutboxOperationsIfConnected.mock.invocationCallOrder[0]!,
    );
  });

  it("MUTATION: a hand-back note that cannot be queued fails the completion, so the hand-back is never recorded without its document", async () => {
    cancelledTask(PaymentSource.INTERNET_BANKING);
    cancelledAt(8_000, "credit");
    fiftyLessTwenty();
    mocks.enqueueXeroRefundCreditNoteOperation.mockRejectedValueOnce(new Error("outbox insert refused"));

    await expect(completeAt()).rejects.toThrow("outbox insert refused");

    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
  });

  it("the card refund's note is still queued after the commit, once Stripe has refunded: sized at enqueue against the cash that left", async () => {
    cancelledTask(PaymentSource.STRIPE);
    cancelledAt(8_000, "card");
    fiftyLessTwenty();

    await completeAt();

    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2_500, expect.not.objectContaining({ store: expect.anything() }));
    expect(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueXeroRefundCreditNoteOperation.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    { route: "card", source: PaymentSource.STRIPE, cancelMethod: "card" },
    { route: "bank transfer", source: PaymentSource.INTERNET_BANKING, cancelMethod: "credit" },
  ] as const)("MUTATION: $route, cancelled in full: nothing left the club, so no document at all", async ({ source, cancelMethod }) => {
    cancelledTask(source);
    cancelledAt(20_000, cancelMethod);

    await completeAt();

    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    invoiceLeftAsTheCancellationLeftIt();
  });

  it("MUTATION: $50 card + $150 credit at 50%: the note is the card's $25 alone - the $25 of credit given back is a noteless row, as the cancellation's restore is (#2717)", async () => {
    cancelledTask(PaymentSource.STRIPE);
    mocks.appliedCredit.cents = 15_000;
    vi.mocked(loadCancellationPolicy).mockResolvedValue([{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 0 }]);
    mocks.bookingEventFindFirst.mockResolvedValue(
      frozenCardCancellation({ settledAmountCents: 2_500, paidAmountCents: 5_000, appliedCreditCents: 15_000, creditRestoredCents: 7_500 }),
    );

    await completeAt(10_000);

    expect(mocks.giveBackAppliedCredit).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment-1", 2_500, expect.objectContaining({ refundMethod: "card", reviewTaskId: "task-1" }));
    invoiceLeftAsTheCancellationLeftIt();
  });

  it("MUTATION: a cancelled booking with no invoice (settled in cash) raises no note: one against no invoice would fail for ever", async () => {
    cancelledTask(PaymentSource.INTERNET_BANKING, null);
    cancelledAt(8_000, "credit");
    fiftyLessTwenty();

    await completeAt();

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2_500 }));
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
  });
});

/**
 * #3949 (`INV-PAY-137`): an edit's or an approved appeal's hand-back on a
 * joiner's booking the group organiser paid for by internet banking. The
 * child's payment is the settle's mirror, with no `PaymentTransaction`, so the
 * completion records the refund on the mirror (lock(1), then the Payment row)
 * and never asks `applyLocalRefundAllocation`, which would find nothing captured.
 */
describe("#3949 - a hand-back on a joiner the organiser paid for by internet banking", () => {
  function groupChildTask(occurrenceKey: string, bookingStatus: string) {
    mocks.manualRefundTaskFindUnique.mockResolvedValue({
      id: "task-9",
      bookingId: "booking-1",
      paymentId: "payment-1",
      amountCents: 1500,
      raisedAmountCents: 1500,
      kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
      occurrenceKey,
      status: ManualRefundTaskStatus.OPEN,
      payment: { source: PaymentSource.INTERNET_BANKING },
      booking: {
        memberId: "member-1",
        lodgeId: "lodge-1",
        status: bookingStatus,
        organiserSettled: true,
        parentBookingId: "organiser-booking",
        // A real IB group child has no invoice of its own (review M1): the money was taken on the group's.
        payment: { id: "payment-1", status: "SUCCEEDED", source: PaymentSource.INTERNET_BANKING, xeroInvoiceId: null, amountCents: 10000, refundedAmountCents: 0 },
      },
    });
    mocks.txPaymentFindUnique.mockResolvedValue({ id: "payment-1", status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0 });
  }
  const complete = () =>
    resolveManualRefundTask({
      taskId: "task-9",
      resolution: "completed",
      note: null,
      actingMemberId: "admin-1",
      confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);
  const dismiss = (dismissReason: "raised-in-error" | null = "raised-in-error") =>
    resolveManualRefundTask({ taskId: "task-9", resolution: "dismissed", note: "settled another way", actingMemberId: "admin-1", recordedNightPrices: null, dismissReason }, CLUB_FORMAT_TEST);

  for (const [label, key, snapshotKind] of [
    ["an edit's", "edit-refund-hand-back:mod-1", "edit_refund_hand_back_completed"],
    ["an approved appeal's", "refund-request-hand-back:req-1", "refund_request_hand_back_completed"],
  ] as const) {
    for (const bookingStatus of ["PAID", "CANCELLED"]) {
      it(`completes ${label} hand-back on a ${bookingStatus} child onto its mirror, under lock(1) then the Payment row`, async () => {
        groupChildTask(key, bookingStatus);

        await complete();

        // Never the ledger allocation that refused it before: the mirror is the record.
        expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
        expect(mocks.paymentUpdate).toHaveBeenCalledWith({
          where: { id: "payment-1" },
          data: { refundedAmountCents: 1500, status: "PARTIALLY_REFUNDED" },
        });
        // lock(1) first, then the Payment row, then the claim, then the write.
        expect(String((mocks.executeRaw.mock.calls[0]![0] as TemplateStringsArray).join(""))).toContain("pg_advisory_xact_lock(1)");
        expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(tx, "payment-1");
        expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]!);
        expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]!);
        expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.paymentUpdate.mock.invocationCallOrder[0]!);
        // The bank-transfer line on the booking ledger, and the marked REFUNDED event.
        expect(postHandBackLedgerLine).toHaveBeenCalledWith(
          expect.objectContaining({ manualRefundTaskId: "task-9", amountCents: 1500, refundMethod: "internet-banking", paymentSource: "INTERNET_BANKING" }),
        );
        expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
          expect.objectContaining({ type: BookingEventType.REFUNDED, amountCents: 1500, snapshot: { kind: snapshotKind, manualRefundTaskId: "task-9" } }),
        );
        // Review M1: no Xero note can be placed (no invoice of its own); the officers are told instead.
        expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
        expect(mocks.queueXeroBookingEditSettlement).not.toHaveBeenCalled();
        expect(mocks.enqueueXeroRefundRequestCreditNoteOperation).not.toHaveBeenCalled();
        expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalledWith(expect.objectContaining({ errorType: "GROUP_ORGANISER_REFUND_NOTE_BY_HAND" }));
        expect(mocks.manualRefundTaskUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.sendAdminXeroSyncErrorAlert.mock.invocationCallOrder[0]!);
        expect(mocks.createAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({ metadata: expect.objectContaining({ settlementRoute: "group-settlement-mirror" }) }),
          expect.anything(),
        );
        // #5480: the journal pays the debt the raise posted (R14), by bank, funded from no receipt (the mirror has
        // none), after the mirror write. MUTATION: gating `postHandBackCompletion` on `local-allocation` again fails here.
        expect(vi.mocked(postHandBackPayment)).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({
          bookingId: "booking-1", taskId: "task-9", cents: 1500, account: "BANK", fundingTransactionIds: [], actorMemberId: "admin-1",
        }));
        expect(mocks.paymentUpdate.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(postHandBackPayment).mock.invocationCallOrder[0]!);
      });
    }
  }

  it("#5480: a mirror hand-back's R14 is a bank payment even when the officer ticks cash: the organiser is paid by transfer", async () => {
    groupChildTask("edit-refund-hand-back:mod-1", "PAID");

    await resolveManualRefundTask({ taskId: "task-9", resolution: "completed", note: null, actingMemberId: "admin-1", confirmedAmountCents: null,
      direction: "REFUND_TO_MEMBER", handedBackInCash: true, recordedNightPrices: null }, CLUB_FORMAT_TEST);

    expect(vi.mocked(postHandBackPayment)).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({ taskId: "task-9", account: "BANK" }));
  });

  // #3949 review: a refund-direction review on such a child took the ledger route and was refused the same way.
  const groupChildReview = (bookingStatus: string) =>
    editReviewTask({
      paymentId: "payment-1",
      booking: {
        memberId: "member-1",
        lodgeId: "lodge-1",
        status: bookingStatus,
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        organiserSettled: true,
        parentBookingId: "organiser-booking",
        payment: { id: "payment-1", status: "SUCCEEDED", source: PaymentSource.INTERNET_BANKING, xeroInvoiceId: null, amountCents: 10000, refundedAmountCents: 0, stripeCustomerId: null },
      },
    });
  const completeReview = () =>
    resolveManualRefundTask({
      taskId: "task-1",
      resolution: "completed",
      note: "Priced from the stay as booked.",
      actingMemberId: "admin-1",
      confirmedAmountCents: 2000,
      direction: "REFUND_TO_MEMBER",
      recordedNightPrices: null,
    }, CLUB_FORMAT_TEST);

  it("review: a refund-direction review's share on a live child goes to the organiser onto the mirror", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(groupChildReview("PAID"));
    mocks.txPaymentFindUnique.mockResolvedValue({ id: "payment-1", status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0 });

    await completeReview();

    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.createBookingModificationCredit).not.toHaveBeenCalled();
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "payment-1" }, data: { refundedAmountCents: 2000, status: "PARTIALLY_REFUNDED" } });
    expect(postHandBackLedgerLine).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 2000, refundMethod: "internet-banking" }));
    expect(mocks.sendAdminXeroSyncErrorAlert).toHaveBeenCalled();
    // #5480: as on the ledger route, the journal records the review's refund debt, then pays it by bank onto no receipt.
    expect(vi.mocked(postRefundObligation)).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({ scope: "review", id: "task-1", amountCents: 2000 }));
    expect(vi.mocked(postHandBackPayment)).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({ taskId: "task-1", cents: 2000, account: "BANK", fundingTransactionIds: [] }));
  });

  it("review: on a cancelled child it is refused before the claim, as the card twin's is - no part becomes the joiner's credit", async () => {
    mocks.manualRefundTaskFindUnique.mockResolvedValue(groupChildReview("CANCELLED"));
    mocks.bookingFindUniqueOrThrow.mockResolvedValue({ organiserSettled: true, parentBookingId: "organiser-booking", payment: { source: "INTERNET_BANKING" } });

    await expect(completeReview()).rejects.toMatchObject({ status: 409, message: REVIEW_CANCELLATION_ORGANISER_PAID_BY_BANK_MESSAGE });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.giveBackAppliedCredit).not.toHaveBeenCalled();
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("writes REFUNDED when the hand-back takes the mirror to the whole payment", async () => {
    groupChildTask("edit-refund-hand-back:mod-1", "PAID");
    mocks.txPaymentFindUnique.mockResolvedValue({ id: "payment-1", status: "PARTIALLY_REFUNDED", amountCents: 10000, refundedAmountCents: 8500 });

    await complete();

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "payment-1" }, data: { refundedAmountCents: 10000, status: "REFUNDED" } });
  });

  it("refuses, before the claim, more than the payment holds less the OTHER open hand-backs; the task stays OPEN", async () => {
    groupChildTask("edit-refund-hand-back:mod-1", "PAID");
    mocks.txPaymentFindUnique.mockResolvedValue({ id: "payment-1", status: "PARTIALLY_REFUNDED", amountCents: 10000, refundedAmountCents: 8000 });
    mocks.manualRefundTaskAggregate.mockResolvedValue({ _sum: { amountCents: 1000 } });

    await expect(complete()).rejects.toMatchObject({ status: 400, message: GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE });
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    // This task's own amount is the one being settled, so it is left out of "the others".
    expect(mocks.manualRefundTaskAggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: "payment-1", NOT: { id: "task-9" } }) }),
    );
  });

  it("CONTROL: a payment some transaction backs keeps the ledger route", async () => {
    groupChildTask("edit-refund-hand-back:mod-1", "PAID");
    mocks.paymentTransactionCount.mockResolvedValueOnce(1);

    await complete();

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "payment-1", amountCents: 1500 }));
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
  });

  it("refuses dismissing an edit's after the group cancel, naming the organiser (the cancel netted it)", async () => {
    groupChildTask("edit-refund-hand-back:mod-1", "CANCELLED");

    const organiserPaid = { organiserSettled: true, parentBookingId: "organiser-booking", payment: { source: "INTERNET_BANKING" } };
    await expect(dismiss()).rejects.toMatchObject({ status: 409, message: editRefundHandBackDismissAfterCancelMessage(organiserPaid) });
    expect(editRefundHandBackDismissAfterCancelMessage(organiserPaid)).toContain("group organiser");
    expect(editRefundHandBackDismissAfterCancelMessage({ ...organiserPaid, organiserSettled: false })).toBe(EDIT_REFUND_HAND_BACK_DISMISS_AFTER_CANCEL_MESSAGE);
    expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
  });

  it("#5355: refuses dismissing an edit's on a live child, and an appeal's after the cancel, with no reason, moving nothing", async () => {
    for (const [key, status] of [["edit-refund-hand-back:mod-1", "PAID"], ["refund-request-hand-back:req-1", "CANCELLED"]] as const) {
      vi.clearAllMocks();
      mocks.transaction.mockImplementation(async (fn: (store: typeof tx) => Promise<unknown>) => fn(tx));
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });
      mocks.planKeptLateCaptureXeroRecord.mockResolvedValue({ kind: "none" });
      groupChildTask(key, status);

      await expect(dismiss(null)).rejects.toMatchObject({ status: 400, message: HAND_BACK_DISMISS_REASON_REQUIRED });

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(postHandBackLedgerLine).not.toHaveBeenCalled();
    }
  });
});
