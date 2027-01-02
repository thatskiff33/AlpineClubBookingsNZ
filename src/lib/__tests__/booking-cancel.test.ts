import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  // A PartialRefundError stand-in that actually carries completedRefundCents
  // so the card retry test can freeze amount=50, completed=40 -> remainder 10.
  class MockPartialRefundError extends Error {
    completedRefundCents: number;
    constructor(completedRefundCents: number) {
      super("partial refund");
      this.name = "PartialRefundError";
      this.completedRefundCents = completedRefundCents;
    }
  }
  return {
  PartialRefundError: MockPartialRefundError,
  bookingFindUnique: vi.fn(),
  // The tx1 single-flight re-read under the advisory lock (#1160). Kept
  // separate from the outer read so a test can make the re-read see a
  // CANCELLED booking (the race loser) while the outer read still saw PAID.
  txBookingFindUnique: vi.fn(),
  txExecuteRaw: vi.fn(),
  paymentUpdate: vi.fn(),
  bookingUpdate: vi.fn(),
  bookingUpdateMany: vi.fn(),
  bookingRequestUpdateMany: vi.fn(),
  promoRedemptionFindFirst: vi.fn(),
  // #3123: the club's day is resolved once, before the claim transaction opens.
  // The delegate is NOT optional on this mock: `getClubTimeZone` is fail-soft on
  // a missing one and degrades silently to the environment, so leaving it off
  // would mean this suite could never see a wrong day at all (A4's trap).
  clubTimeSettingsFindUnique: vi.fn(),
  prismaTransaction: vi.fn(),
  // #3639: the paid path writes its CANCELLED event inside the claim.
  txBookingEventCreate: vi.fn().mockResolvedValue({}),
  // #3809: whether an edit of the booking ran through the give-back; none by default.
  txBookingModificationFindFirst: vi.fn().mockResolvedValue(null),
  calculateRefundAmount: vi.fn(),
  calculateAppliedCreditRestore: vi.fn(),
  daysUntilDate: vi.fn(),
  loadCancellationPolicy: vi.fn(),
  sendBookingCancelledEmail: vi.fn(),
  logAudit: vi.fn(),
  createCancellationCredit: vi.fn(),
  restoreCreditFromBooking: vi.fn(),
  lockMemberCreditLedger: vi.fn(),
  // #1547: the CANCELLED narrative event, so the credit-restore sentence in the
  // event reason can be asserted. booking-events is fire-and-swallow in prod.
  recordBookingEvent: vi.fn(),
  processWaitlistForDates: vi.fn(),
  isXeroConnected: vi.fn(),
  enqueueXeroAccountCreditNoteOperation: vi.fn(),
  enqueueXeroModificationCreditNoteOperation: vi.fn(),
  enqueueXeroRefundCreditNoteOperation: vi.fn(),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn(),
  cancelPaymentIntentIfCancellableWithResult: vi.fn(),
  processRefund: vi.fn(),
  applyLocalRefundAllocation: vi.fn(),
  markPaymentIntentTransactionFailed: vi.fn(),
  refundPaymentTransactions: vi.fn(),
  planStripeRefundAllocation: vi.fn(),
  enqueueBookingCancellationRefundRecovery: vi.fn(),
  enqueuePaymentIntentCancellationRecovery: vi.fn(),
  markBookingCancellationRefundRecoverySucceeded: vi.fn(),
  recordBookingCancellationRefundRecoveryInlineError: vi.fn(),
  txPaymentTransactionFindFirst: vi.fn(),
  // #1491: the fold-materialization reads/writes inside the claim tx.
  txPaymentTransactionFindMany: vi.fn(),
  txPaymentTransactionUpdate: vi.fn(),
  // #3640: the fold writes through the shared compare-and-set increment.
  foldIntoTransactionRefundedAmount: vi.fn(),
  // #3640 (delta review, D1): the Payment row lock the paid claim takes first.
  lockPaymentForRefundedTotal: vi.fn(),
  // #1473: the captured-ledger lookup in the not-SUCCEEDED cancel branch.
  paymentTransactionFindFirst: vi.fn(),
  // #1547: the under-lock Xero-linked applied-credit aggregate in the
  // never-captured claim tx (A1).
  txMemberCreditAggregate: vi.fn(),
  // #5204: the overpayment cents still held on the invoice, read under the
  // same locks by the one clearing loader.
  txCashAllocationAggregate: vi.fn(),
  findUnconvergedAppliedCreditDeallocation: vi.fn(),
  repairLegacyAppliedCreditNoteAllocationsForBooking: vi.fn(),
  // #1406: spy on the payment-link revoke so the guard test can prove a
  // just-accepted booking's brand-new payment links are NEVER revoked.
  revokePaymentLinksForBooking: vi.fn(),
  // #1547: promo cleanup, so a credit-carrying cancel can prove restore does
  // not disturb the promo lifecycle.
  releaseBookingPromoRedemptions: vi.fn(),
  // The tx client handed to the paid-path claim callback, captured so tests
  // can prove the #1349 recovery enqueue ran INSIDE the claim transaction.
  lastTx: null as unknown,
  // #3643: the live Xero read before a part-paid internet banking cancel, and
  // the ledger writers the claim records the part payment through.
  readHoldPaymentEvidence: vi.fn(),
  hasRecordedInvoicePayment: vi.fn(),
  alertExpiredHold: vi.fn(),
  txPaymentFindUnique: vi.fn(),
  reconcilePaymentAggregates: vi.fn(),
  recordInternetBankingPaymentTransaction: vi.fn(),
  // #3643 (owner decision 28 Sep 2026): the DECISION 2 hand-back task, raised
  // inside the unpaid claim.
  txManualRefundTaskFindFirst: vi.fn(),
  // #3827 (`INV-PAY-117`): the open edit refund hand-backs on the payment.
  txManualRefundTaskAggregate: vi.fn(),
  txManualRefundTaskCreate: vi.fn(),
  // #4097 (`INV-PAY-129`): the card refund shortfall's hand-back, and the officers' alert.
  txManualRefundTaskCreateMany: vi.fn(),
  txManualRefundTaskFindUnique: vi.fn(),
  sendAdminManualRefundTaskAlert: vi.fn(),
  // #3653: a joiner's own cancel of a booking the organiser paid for by card.
  txSettlementFindFirst: vi.fn(),
  /** The joiner's own refund debts, which name the payment that paid for them (ALP-1433). */
  txJoinerDebtsFindMany: vi.fn(),
  txMemberMoneyEventFindMany: vi.fn(),
  txPaymentRefundAggregate: vi.fn(),
  txRecoveryOperationFindUnique: vi.fn(),
  txRecoveryOperationFindMany: vi.fn(),
  txRecoveryOperationCreate: vi.fn(),
  runPaymentRecoveryOperationNow: vi.fn(),
  // #3973: the debt's own status, re-read after the inline run.
  recoveryOperationFindUnique: vi.fn(),
  // #4096: the refused cancellation refund's re-plan and the officers' alert.
  recoveryOperationUpdateMany: vi.fn(),
  alertPaymentRecoveryOfficers: vi.fn(),
  };
});

// #3611: the cancellation's ledger lines are proved in booking-ledger-cancellation.test.ts and against PostgreSQL; here only the call is observed.
const cancellationLedger = vi.hoisted(() => ({ postCancellationLedgerLines: vi.fn<(input: unknown) => Promise<void>>(async () => {}) }));
// #4911: no capture here is disputed, unless a case sets `disputeHold`; the hold's own read is proved in
// `stripe-dispute-hold.test.ts` and `stripe-dispute-cancel.realdb.test.ts`.
const disputeHold = vi.hoisted(() => ({ now: { cents: 0, disputes: [] as { stripeDisputeId: string; status: string }[] } }));
// ALP-1230: no credit note to check here; `bank-refund-beside-its-note.realdb.test.ts` proves those.
vi.mock("@/lib/xero-inbound/uncounted-note-refunds", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noUncountedNoteRefunds());
vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("./support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  paymentDisputedCaptureCents: async () => disputeHold.now,
}));

vi.mock("@/lib/booking-ledger-cancellation-sync", () => cancellationLedger);

const appliedCredit = vi.hoisted(() => ({
  deriveBookingAppliedCreditCents: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
}));
// #4518 (M6b): a joiner's R05 posts on PostgreSQL (`organiser-child-refund.realdb.test.ts`); here, that the door hands its debt over.
const childRefundDoor = vi.hoisted(() => ({ postOrganiserChildRefundObligation: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("@/lib/organiser-child-refund-obligation", () => childRefundDoor);
// #4516 (M4b): the receipt hook runs on PostgreSQL (`member-money-receipts.realdb.test.ts`), not on this fake store.
const receiptDoors = vi.hoisted(() => ({ postBookingReceipts: vi.fn(async () => 0), postRefundObligation: vi.fn(async () => null), postHandBackObligation: vi.fn(async () => null) }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postUnjournaledBookingCreditApplications: vi.fn(async () => {}),
  postMemberCreditGrant: vi.fn(async () => null),
  postMemberCreditRestore: vi.fn(async () => null),
  postBookingReceipts: receiptDoors.postBookingReceipts,
  // #4516 (M4c): R05 posts on PostgreSQL (`member-money-refunds.realdb.test.ts`); here, that the claim asks for it.
  postRefundObligation: receiptDoors.postRefundObligation,
  // #4516 (M4d): a hand-back's R05, likewise asked for by the claim.
  postHandBackObligation: receiptDoors.postHandBackObligation,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: {
      findUnique: mocks.bookingFindUnique,
      update: mocks.bookingUpdate,
      updateMany: mocks.bookingUpdateMany,
      // Split-booking cascade (#738) looks for linked provisional children
      // after a successful cancel; none here.
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingRequest: {
      updateMany: mocks.bookingRequestUpdateMany,
    },
    payment: {
      update: mocks.paymentUpdate,
    },
    paymentTransaction: {
      findFirst: mocks.paymentTransactionFindFirst,
    },
    promoRedemption: {
      findFirst: mocks.promoRedemptionFindFirst,
    },
    promoCode: {
      update: vi.fn(),
    },
    clubTimeSettings: {
      findUnique: mocks.clubTimeSettingsFindUnique,
    },
    paymentRecoveryOperation: {
      findUnique: mocks.recoveryOperationFindUnique,
      updateMany: mocks.recoveryOperationUpdateMany,
    },
    $transaction: mocks.prismaTransaction,
  },
}));

vi.mock("@/lib/cancellation", () => ({
  calculateRefundAmount: mocks.calculateRefundAmount,
  calculateAppliedCreditRestore: mocks.calculateAppliedCreditRestore,
  daysUntilDate: mocks.daysUntilDate,
  loadCancellationPolicy: mocks.loadCancellationPolicy,
}));

vi.mock("@/lib/payment-recovery-alert", () => ({
  alertPaymentRecoveryOfficers: mocks.alertPaymentRecoveryOfficers,
}));

vi.mock("@/lib/email", () => ({
  sendBookingCancelledEmail: mocks.sendBookingCancelledEmail,
  sendAdminManualRefundTaskAlert: mocks.sendAdminManualRefundTaskAlert,
}));

vi.mock("@/lib/audit", () => ({
  logAudit: mocks.logAudit,
}));

vi.mock("@/lib/member-credit", () => ({
  // #3611: the applied rows the kept figure reads; 0 unless a case says otherwise.
  deriveBookingAppliedCreditCents: appliedCredit.deriveBookingAppliedCreditCents,
  createCancellationCredit: mocks.createCancellationCredit,
  lockMemberCreditLedger: mocks.lockMemberCreditLedger,
  restoreCreditFromBooking: mocks.restoreCreditFromBooking,
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));

const CLOSE_TX = vi.hoisted(() => ({ closeTx: true }));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: mocks.recordBookingEvent,
  // #4145: the cancel's REFUNDED event commits with the close that moved its
  // row (proved against PostgreSQL in cancel-card-refund-event.realdb.test.ts);
  // here the close runs on a stand-in transaction and a moved row records the
  // event through the same spy.
  closeRefundRowRecordingEvent: async (
    input: { bookingId: string; amountCents: number; actorMemberId: string | null; reason: string },
    close: (tx: unknown) => Promise<boolean>,
  ) => {
    if (!(await close(CLOSE_TX))) return false;
    mocks.recordBookingEvent({ ...input, type: "REFUNDED" });
    return true;
  },
}));

vi.mock("@/lib/waitlist", () => ({
  processWaitlistForDates: mocks.processWaitlistForDates,
}));

vi.mock("@/lib/xero-token-store", () => ({
  isXeroConnected: mocks.isXeroConnected,
}));

vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroAccountCreditNoteOperation: mocks.enqueueXeroAccountCreditNoteOperation,
  enqueueXeroModificationCreditNoteOperation:
    mocks.enqueueXeroModificationCreditNoteOperation,
  enqueueXeroRefundCreditNoteOperation: mocks.enqueueXeroRefundCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected: mocks.kickQueuedXeroOutboxOperationsIfConnected,
}));

vi.mock("@/lib/stripe", () => ({
  processRefund: mocks.processRefund,
  cancelPaymentIntentIfCancellableWithResult:
    mocks.cancelPaymentIntentIfCancellableWithResult,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

// #4866: no live superseded capture on these payments (`superseded-capture-hold-back.test.ts`, its realdb proof).
vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: vi.fn(async () => ({ byTransaction: new Map(), totalCents: 0 })),
}));
// ALP-1033: no open card refund row owes a charge of these payments; the card plan's hold-back is the superseded one alone.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
  (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));

vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  // #4097: the card plan's own predicate, real: a shortfall's non-card charges are its complement.
  isStripeTransaction: ((await importOriginal()) as typeof import("@/lib/payment-transactions")).isStripeTransaction,
  PartialRefundError: mocks.PartialRefundError,
  applyLocalRefundAllocation: mocks.applyLocalRefundAllocation,
  foldIntoTransactionRefundedAmount: mocks.foldIntoTransactionRefundedAmount,
  lockPaymentForRefundedTotal: mocks.lockPaymentForRefundedTotal,
  markPaymentIntentTransactionFailed: mocks.markPaymentIntentTransactionFailed,
  refundPaymentTransactions: mocks.refundPaymentTransactions,
  planStripeRefundAllocation: mocks.planStripeRefundAllocation,
  reconcilePaymentAggregates: mocks.reconcilePaymentAggregates,
  recordInternetBankingPaymentTransaction:
    mocks.recordInternetBankingPaymentTransaction,
}));

vi.mock("@/lib/internet-banking-hold-payment-evidence", () => ({
  readHoldPaymentEvidence: mocks.readHoldPaymentEvidence,
  hasRecordedInvoicePayment: mocks.hasRecordedInvoicePayment,
}));

vi.mock("@/lib/internet-banking-hold-kept", () => ({
  alertExpiredHold: mocks.alertExpiredHold,
}));

vi.mock("@/lib/payment-recovery", async () => {
  // buildBookingCancellationRefundMetadata is a pure (Prisma-free) builder in
  // payment-recovery-keys; use the REAL implementation so this test exercises
  // the genuine inline metadata shape (#1494) rather than a stale copy.
  const keys = (await vi.importActual("@/lib/payment-recovery-keys")) as typeof import("@/lib/payment-recovery-keys");
  return {
    buildBookingCancellationRefundMetadata:
      keys.buildBookingCancellationRefundMetadata,
    enqueueBookingCancellationRefundRecovery:
      mocks.enqueueBookingCancellationRefundRecovery,
    enqueuePaymentIntentCancellationRecovery:
      mocks.enqueuePaymentIntentCancellationRecovery,
    markBookingCancellationRefundRecoverySucceeded:
      mocks.markBookingCancellationRefundRecoverySucceeded,
    recordBookingCancellationRefundRecoveryInlineError:
      mocks.recordBookingCancellationRefundRecoveryInlineError,
    runPaymentRecoveryOperationNow: mocks.runPaymentRecoveryOperationNow,
  };
});

vi.mock("@/lib/payment-link", () => ({
  revokePaymentLinksForBooking: mocks.revokePaymentLinksForBooking,
}));

vi.mock("@/lib/promo", () => ({
  releaseBookingPromoRedemptions: mocks.releaseBookingPromoRedemptions,
}));

vi.mock("@/lib/xero-applied-credit-operation-serialization", () => ({
  findUnconvergedAppliedCreditDeallocation:
    mocks.findUnconvergedAppliedCreditDeallocation,
}));

vi.mock("@/lib/xero-applied-credit-allocation-repair", () => ({
  repairLegacyAppliedCreditNoteAllocationsForBooking:
    mocks.repairLegacyAppliedCreditNoteAllocationsForBooking,
}));

import {
  fenceHostingPolicyFindMany,
  fenceMemberFindMany,
  recordingBookingDouble,
} from "@/lib/__tests__/support/hosting-participant-fence-double";
import { CANCEL_PAYMENT_JUST_RECORDED_MESSAGE, cancelBooking } from "@/lib/booking-cancel";
import { addDaysDateOnly, getTodayDateOnly } from "@/lib/date-only";
import { buildOrganiserChildModificationRefundKey } from "@/lib/payment-recovery-keys";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { lockedPaymentReReadDouble } from "./support/locked-payment-reread-double";
import { OWN_CARD_REFUND_STATES, primeOwnCardRefund } from "./support/own-card-refund-outcome";

/** The club's zone, named rather than taken from a helper default (#3123). */
const CLUB_ZONE = "Pacific/Auckland";

// #3643: before every describe's own hooks — nobody has paid in Xero, so each
// pre-#3643 case takes exactly the branch it always did.
beforeEach(() => {
  mocks.readHoldPaymentEvidence.mockResolvedValue({
    kind: "unpaid",
    readStartedAt: new Date(),
    invoices: [],
  });
});

describe("cancelBooking credit refunds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // #3123: a persisted club zone the environment does not hold, so a wrong
    // day would be visible rather than accidentally right.
    mocks.clubTimeSettingsFindUnique.mockResolvedValue({
      timeZone: "America/Denver",
    });
    const defaultPaidBooking = {
      id: "booking_1",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_1",
        bookingId: "booking_1",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_1",
      },
    };
    mocks.bookingFindUnique.mockResolvedValue(defaultPaidBooking);
    // By default the tx1 re-read sees the same still-cancellable, still-paid
    // booking. Tests that model a lost claim override this to CANCELLED.
    mocks.txBookingFindUnique.mockResolvedValue(defaultPaidBooking);
    mocks.txExecuteRaw.mockResolvedValue(undefined);
    // #3793: the Payment re-read under its row lock replays the claim's read.
    mocks.txPaymentFindUnique.mockImplementation(
      lockedPaymentReReadDouble(mocks.txBookingFindUnique),
    );
    // #4316: the immediate run of a queued intent cancellation answers like the real one.
    mocks.runPaymentRecoveryOperationNow.mockResolvedValue("succeeded");
    // The cancel service uses two $transaction shapes: the callback form for
    // the paid single-flight critical section (#1160) and the array form for
    // the pre-payment branches. Support both.
    mocks.prismaTransaction.mockImplementation(
      async (
        arg: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>,
      ) => {
        if (typeof arg === "function") {
          // #2619: the hosting participant fence locks the participant Member
          // rows and then re-reads them, plus each source booking's owner and
          // lodge, to detect drift under the lock. Model both reads — the
          // booking side replays whatever this tx's own findUnique served, so
          // the no-drift case matches by construction.
          const fenceBooking = recordingBookingDouble((args) =>
            mocks.txBookingFindUnique(args),
          );
          const mockTx = {
            $queryRaw: vi.fn().mockResolvedValue([{ held: true }]),
            bookingEvent: { create: mocks.txBookingEventCreate, findMany: async () => [] },
            bookingModification: { findFirst: mocks.txBookingModificationFindFirst, findMany: vi.fn(async () => []) },
            $executeRaw: mocks.txExecuteRaw,
            promoRedemption: { findFirst: mocks.promoRedemptionFindFirst },
            member: { findMany: fenceMemberFindMany() },
            // #2623 T5: the seam reads the lodge's hosting mode before the fence, so
            // the double answers with an ACTIVE one and the fence above stays on the
            // path. See `fenceHostingPolicyFindMany`.
            adultMemberHostingPolicy: { findMany: fenceHostingPolicyFindMany() },
            booking: {
              findUnique: fenceBooking.findUnique,
              findMany: fenceBooking.findMany,
              // #3949 review round 4: the organiser's booking, read to name the organiser a joiner's cancel repays.
              findUniqueOrThrow: vi.fn(async () => ({ member: { firstName: "Olive", lastName: "Organiser" }, organisation: null })),
              update: mocks.bookingUpdate,
              updateMany: mocks.bookingUpdateMany,
            },
            payment: {
              update: mocks.paymentUpdate,
              findUnique: mocks.txPaymentFindUnique,
            },
            refundRequest: { findFirst: vi.fn(async () => null), aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
            paymentTransaction: {
              findFirst: mocks.txPaymentTransactionFindFirst,
              findMany: mocks.txPaymentTransactionFindMany,
              update: mocks.txPaymentTransactionUpdate,
            },
            // #1547: the never-captured claim (A1) reads Xero-linked applied
            // credit under the lock to floor the invoice-clearing amount.
            memberCreditNoteAllocation: {
              aggregate: mocks.txMemberCreditAggregate,
            },
            memberCreditCashAllocation: {
              aggregate: mocks.txCashAllocationAggregate,
            },
            manualRefundTask: {
              // #3827 (`INV-PAY-117`): no open edit refund hand-back on file
              // unless a test says otherwise.
              aggregate: async (...args: unknown[]) =>
                (await mocks.txManualRefundTaskAggregate(...args)) ?? { _sum: { amountCents: null } },
              // #3835: the reviews settled before the cancel, frozen on its event.
              findMany: vi.fn().mockResolvedValue([]),
              findFirst: mocks.txManualRefundTaskFindFirst,
              create: mocks.txManualRefundTaskCreate,
              createMany: mocks.txManualRefundTaskCreateMany,
              findUnique: mocks.txManualRefundTaskFindUnique,
            },
            groupBookingSettlement: { findFirst: mocks.txSettlementFindFirst },
            memberMoneyEvent: { findMany: mocks.txMemberMoneyEventFindMany },
            paymentRefund: { aggregate: mocks.txPaymentRefundAggregate },
            paymentRecoveryOperation: {
              findUnique: mocks.txRecoveryOperationFindUnique,
              // Read by the joiner's payment, or for what is owed out of a card payment.
              findMany: (args: { where: { paymentId?: string } }) => (args.where.paymentId ? mocks.txJoinerDebtsFindMany(args) : mocks.txRecoveryOperationFindMany(args)),
              create: mocks.txRecoveryOperationCreate,
            },
          };
          mocks.lastTx = mockTx;
          return arg(mockTx);
        }
        return Promise.all(arg);
      },
    );
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.bookingUpdate.mockResolvedValue({});
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    // #1473: default = no captured transaction rows on the ledger.
    mocks.paymentTransactionFindFirst.mockResolvedValue(null);
    // #1547: default = no Xero-linked applied-credit allocations under the lock.
    mocks.txMemberCreditAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    // #5204: default = no overpayment cents held on the invoice.
    mocks.txCashAllocationAggregate.mockResolvedValue({ _sum: { heldCents: null } });
    mocks.findUnconvergedAppliedCreditDeallocation.mockResolvedValue(null);
    mocks.repairLegacyAppliedCreditNoteAllocationsForBooking.mockResolvedValue(0);
    // #1491: fold materialization defaults — no captured rows to attribute to.
    mocks.txPaymentTransactionFindMany.mockResolvedValue([]);
    mocks.txPaymentTransactionUpdate.mockResolvedValue({});
    mocks.foldIntoTransactionRefundedAmount.mockImplementation(
      async ({ amountCents }: { amountCents: number }) => amountCents,
    );
    mocks.promoRedemptionFindFirst.mockResolvedValue(null);
    mocks.daysUntilDate.mockReturnValue(30);
    mocks.loadCancellationPolicy.mockResolvedValue({
      fullRefundDays: 60,
      partialRefundDays: 14,
      partialRefundPercentage: 50,
      creditRefundPercentage: 100,
    });
    mocks.calculateRefundAmount.mockReturnValue({
      refundAmountCents: 5000,
      refundPercentage: 50,
    });
    // Tiered applied-credit restore (#1164). Default 0; the credit-restore test
    // overrides it to a deterministic tiered amount.
    mocks.calculateAppliedCreditRestore.mockReturnValue({
      creditRestoredCents: 0,
      creditRestorePercentage: 50,
    });
    mocks.restoreCreditFromBooking.mockResolvedValue(0);
    mocks.lockMemberCreditLedger.mockResolvedValue(undefined);
    mocks.recordBookingEvent.mockResolvedValue(undefined);
    mocks.createCancellationCredit.mockResolvedValue("credit_cancel_1");
    mocks.sendBookingCancelledEmail.mockResolvedValue(undefined);
    // #4097: the shortfall task is the row the insert wrote, read back by its key.
    mocks.sendAdminManualRefundTaskAlert.mockResolvedValue({ sent: true });
    mocks.txManualRefundTaskCreateMany.mockResolvedValue({ count: 1 });
    mocks.txManualRefundTaskFindUnique.mockImplementation(async () => {
      const [{ data }] = mocks.txManualRefundTaskCreateMany.mock.calls.at(-1) ?? [{ data: [] }];
      return data[0] ? { id: "task_shortfall", amountCents: data[0].amountCents } : null;
    });
    mocks.processWaitlistForDates.mockResolvedValue(undefined);
    mocks.isXeroConnected.mockResolvedValue(true);
    mocks.enqueueXeroAccountCreditNoteOperation.mockResolvedValue({
      queueOperationId: "op_account_credit_1",
      message: "queued",
    });
    mocks.enqueueXeroModificationCreditNoteOperation.mockResolvedValue({
      queueOperationId: "op_mod_credit_1",
      message: "queued",
    });
    mocks.enqueueXeroRefundCreditNoteOperation.mockResolvedValue({
      queueOperationId: "op_refund_credit_1",
      message: "queued",
    });
    mocks.enqueueBookingCancellationRefundRecovery.mockResolvedValue({
      id: "recovery_op_1",
    });
    mocks.enqueuePaymentIntentCancellationRecovery.mockResolvedValue({
      id: "recovery_cancel_op_1",
    });
    // The tx1 lookup of the outstanding ADDITIONAL transaction (#1350).
    mocks.txPaymentTransactionFindFirst.mockResolvedValue({
      id: "ptx_additional_1",
      amountCents: 2500,
    });
    // #1349: the claim tx freezes the refund plan before any Stripe call. The
    // default echoes the requested amount as a single fully-refundable slice.
    mocks.planStripeRefundAllocation.mockImplementation(
      async ({ amountCents }: { amountCents: number }) => ({
        slices: [{ paymentTransactionId: "ptx_1", amountCents }],
        plannedAmountCents: amountCents,
        totalRefundableCents: amountCents,
      }),
    );
    mocks.markBookingCancellationRefundRecoverySucceeded.mockResolvedValue({
      count: 1,
    });
    mocks.recordBookingCancellationRefundRecoveryInlineError.mockResolvedValue({
      count: 1,
    });
    mocks.kickQueuedXeroOutboxOperationsIfConnected.mockResolvedValue({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    // #3638: Stripe confirms the cancel unless a test says otherwise.
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValue({
      paymentIntent: { status: "canceled" },
      canceled: true,
    });
    mocks.applyLocalRefundAllocation.mockResolvedValue(undefined);
    mocks.markPaymentIntentTransactionFailed.mockResolvedValue(undefined);
    mocks.refundPaymentTransactions.mockResolvedValue({
      refunds: [{ refundId: "re_1", paymentIntentId: "pi_1", amountCents: 5000 }],
    });
  });

  it("creates the local credit first, then queues the Xero account-credit note", async () => {
    const result = await cancelBooking(
      "booking_1",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "credit"
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        success: true,
        refundAmountCents: 5000,
        refundMethod: "credit",
        creditAmountCents: 5000,
      }),
    });

    // Credit ledger writes now run inside the tx1 claim: the writers receive
    // the transaction client (#1160).
    expect(mocks.createCancellationCredit).toHaveBeenCalledWith(
      expect.anything(),
      "member_1",
      5000,
      "booking_1",
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment_1",
      amountCents: 5000,
      store: expect.anything(),
      // #5661: exact on purpose. Dropping the journal brings back the refusal on a card payment with no captured row.
      journal: expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      heldBackByTransaction: new Map(),
    });
    // #4685: the row names the credit tx1 wrote, so its note stamps that credit by id.
    expect(mocks.enqueueXeroAccountCreditNoteOperation).toHaveBeenCalledWith(
      "payment_1",
      5000,
      {
        createdByMemberId: "member_1",
        memberCreditId: "credit_cancel_1",
      }
    );
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({
      limit: 1,
    });
    expect(
      mocks.createCancellationCredit.mock.invocationCallOrder[0]
    ).toBeLessThan(
      mocks.enqueueXeroAccountCreditNoteOperation.mock.invocationCallOrder[0]
    );
  });

  it("#3123: the refund tier is the CLUB's day, and it is read BEFORE the claim transaction", async () => {
    /*
      Two facts, and `INV-LOCK-004` is why they have to be asserted together.

      The refund tier is `daysUntilDate(checkIn, todayAtClub)`, so WHICH day is
      supplied decides how much money a member gets back. It used to be
      `new Date()` projected through `APP_TIME_ZONE` — the container's zone. Here
      the persisted zone is `America/Denver` and the frozen instant is
      `2026-07-01T00:00:00.000Z`, so the club's own day is 30 JUNE while the
      container's is 1 July: the two cannot agree by coincidence.

      And the read has to happen where it is safe. The paid-path claim below
      opens `prisma.$transaction` and immediately takes
      `pg_advisory_xact_lock(1)`; a `clubTimeSettings.findUnique` inside that span
      would hold a second pooled connection behind the global cohort key. The
      ordering assertion is what makes "resolved before the transaction opens"
      a measured property of this path rather than a comment.
    */
    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit");

    expect(mocks.daysUntilDate).toHaveBeenCalledWith(
      expect.anything(),
      "2026-06-30",
    );
    expect(mocks.daysUntilDate).not.toHaveBeenCalledWith(
      expect.anything(),
      "2026-07-01",
    );

    expect(mocks.clubTimeSettingsFindUnique).toHaveBeenCalledTimes(1);
    expect(
      mocks.clubTimeSettingsFindUnique.mock.invocationCallOrder[0],
    ).toBeLessThan(mocks.prismaTransaction.mock.invocationCallOrder[0]);
  });

  it("marks unpaid cancelled bookings as failed and clears the Xero invoice with a credit note", async () => {
    const booking2 = {
      id: "booking_2",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_2",
        bookingId: "booking_2",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "PROCESSING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_2",
        xeroInvoiceId: "inv_2",
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking2);
    // #1547: the never-captured claim re-reads under lock(1); mirror the outer
    // read and keep the ledger showing no capture so the payment flattens.
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking2);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);

    const result = await cancelBooking(
      "booking_2",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        success: true,
        refundAmountCents: 0,
      }),
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment_2" },
      data: { status: "FAILED" },
    });
    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "booking_2",
        refundAmountCents: 10000,
        clearsUnpaidInvoice: true,
      },
      {
        createdByMemberId: "member_1",
      }
    );
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledWith("pi_2");
    expect(mocks.markPaymentIntentTransactionFailed).toHaveBeenCalledWith({
      paymentIntentId: "pi_2",
    });
    expect(mocks.kickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({
      limit: 1,
    });
  });

  it("does not write FAILED over an intent Stripe would not cancel (#3638)", async () => {
    // The card payment has just succeeded and the webhook has not landed, so
    // the local row still says PROCESSING. It is left for the webhook's
    // cancelled-booking late-capture handler, which records the capture and
    // refunds it, never overwritten with a FAILED it is not.
    const booking2 = {
      id: "booking_2",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_2",
        bookingId: "booking_2",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "PROCESSING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_2",
        xeroInvoiceId: null,
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking2);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking2);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { status: "succeeded" },
      canceled: false,
    });

    const result = await cancelBooking(
      "booking_2",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledWith("pi_2");
    expect(mocks.markPaymentIntentTransactionFailed).not.toHaveBeenCalled();
  });

  it("still marks an intent Stripe reports as already cancelled FAILED (#3638)", async () => {
    const booking2 = {
      id: "booking_2",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_2",
        bookingId: "booking_2",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "PROCESSING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_2",
        xeroInvoiceId: null,
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking2);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking2);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
    mocks.cancelPaymentIntentIfCancellableWithResult.mockResolvedValueOnce({
      paymentIntent: { status: "canceled" },
      canceled: false,
    });

    const result = await cancelBooking(
      "booking_2",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.markPaymentIntentTransactionFailed).toHaveBeenCalledWith({
      paymentIntentId: "pi_2",
    });
  });

  it("clears only the reduced outstanding balance on an unpaid invoice already credited by a prior reduction (#1015)", async () => {
    // A prior guest removal issued a full-delta modification credit note
    // against the primary invoice (finalPrice 10000 -> 5000) but never
    // reissued it, so payment.amountCents stays at the original 10000 and
    // refundedAmountCents is still 0 until async Xero reconciliation folds in
    // the credit note. Cancelling in that window must clear the true
    // outstanding (finalPrice 5000), not the stale amountCents (10000), or the
    // total credit notes exceed the invoice.
    const booking3 = {
      id: "booking_3",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 5000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_3",
        bookingId: "booking_3",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "PROCESSING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_3",
        xeroInvoiceId: "inv_3",
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking3);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking3);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);

    const result = await cancelBooking(
      "booking_3",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "booking_3",
        refundAmountCents: 5000,
        clearsUnpaidInvoice: true,
      },
      {
        createdByMemberId: "member_1",
      }
    );
  });

  // #1473: a (PARTIALLY_)REFUNDED payment captured real money. It reaches the
  // "no successful payment" branch (only SUCCEEDED takes the paid path), but
  // its aggregate status is money truth: the cancel must not flatten it to
  // FAILED, must not try to cancel the captured Stripe intent, and must not
  // queue an invoice-clearing credit note against a paid invoice.
  // #1491 (owner decision, Option 1): a genuinely captured PARTIALLY_REFUNDED
  // payment no longer parks in the preserve branch — it takes the paid path
  // and the member gets the policy tier of the REMAINING captured value.
  it("routes a captured PARTIALLY_REFUNDED payment through the tiered paid path — credit method (#1491)", async () => {
    const bookingPr = {
      id: "booking_pr",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_pr",
        bookingId: "booking_pr",
        amountCents: 10000,
        refundedAmountCents: 3000,
        status: "PARTIALLY_REFUNDED",
        source: "STRIPE",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_pr",
        additionalPaymentIntentId: null,
        additionalPaymentStatus: null,
        xeroInvoiceId: "inv_pr",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingPr);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingPr);
    // Capture evidence on the outer gate (and the under-lock re-check rides
    // the tx client's default truthy findFirst).
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_pr" });
    mocks.calculateRefundAmount.mockReturnValue({
      refundAmountCents: 3500,
      refundPercentage: 50,
    });

    const result = await cancelBooking(
      "booking_pr",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "credit"
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        refundAmountCents: 3500,
        refundPercentage: 50,
      }),
    });
    // The tier was computed off the REMAINING captured value (10000 − 3000).
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(
      7000,
      30,
      expect.anything(),
      "credit"
    );
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_pr", amountCents: 3500 })
    );
    expect(mocks.createCancellationCredit).toHaveBeenCalledWith(
      expect.anything(),
      "member_1",
      3500,
      "booking_pr",
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
    expect(mocks.bookingUpdate).toHaveBeenCalledWith({
      where: { id: "booking_pr" },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
    // No FAILED flattening and no unpaid-branch clearing note.
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("#3793: tiers off the refunded total read UNDER the Payment row lock, not one a dashboard refund has since moved", async () => {
    // $200 paid, 50% tier. The claim's booking read sees nothing refunded; a
    // $100 dashboard refund commits before the Payment row lock is granted (the
    // card-refund writer takes no advisory lock, only that row).
    const paidPayment = {
      id: "payment_race",
      bookingId: "booking_race",
      amountCents: 20000,
      refundedAmountCents: 0,
      status: "SUCCEEDED",
      source: "STRIPE",
      changeFeeCents: 0,
      creditAppliedCents: 0,
      stripePaymentIntentId: "pi_race",
      additionalPaymentIntentId: null,
      additionalPaymentStatus: null,
      xeroInvoiceId: "inv_race",
    };
    const bookingRace = {
      id: "booking_race",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 20000,
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: paidPayment,
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingRace);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingRace);
    let refundLanded = false;
    mocks.lockPaymentForRefundedTotal.mockImplementationOnce(async () => {
      refundLanded = true;
    });
    mocks.txPaymentFindUnique.mockImplementation(async () =>
      refundLanded
        ? { ...paidPayment, refundedAmountCents: 10000, status: "PARTIALLY_REFUNDED" }
        : paidPayment,
    );
    // The webhook wrote its ledger row too, so there is no fold to attribute.
    mocks.txPaymentTransactionFindFirst.mockResolvedValue({ id: "ptx_race" });
    mocks.txPaymentTransactionFindMany.mockResolvedValue([
      { id: "ptx_race", amountCents: 20000, refundedAmountCents: 10000 },
    ]);
    mocks.calculateRefundAmount.mockImplementation((baseCents: number) => ({
      refundAmountCents: baseCents / 2,
      refundPercentage: 50,
    }));

    const result = await cancelBooking(
      "booking_race",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "credit",
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({ refundAmountCents: 5000, refundPercentage: 50 }),
    });
    // The tier's base is what is still refundable after the dashboard refund:
    // the same answer as cancelling after that refund, never 50% of $200 again.
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(10000, 30, expect.anything(), "credit");
    expect(mocks.calculateRefundAmount).not.toHaveBeenCalledWith(20000, expect.anything(), expect.anything(), expect.anything());
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_race", amountCents: 5000 }),
    );
    expect(mocks.foldIntoTransactionRefundedAmount).not.toHaveBeenCalled();
    // The audit row records the payment the cancel decided from, not the early read.
    expect(mocks.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking.cancel",
        metadata: expect.objectContaining({
          paymentId: "payment_race",
          paymentStatus: "PARTIALLY_REFUNDED",
          paidAmountCents: 20000,
          refundedAmountCents: 10000,
          creditAppliedCents: 0,
        }),
      }),
    );
    // The money-deciding read follows the lock, inside the same transaction.
    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(mocks.lastTx, "payment_race");
    expect(mocks.txPaymentFindUnique).toHaveBeenCalledWith({ where: { id: "payment_race" } });
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.txPaymentFindUnique.mock.invocationCallOrder[0],
    );
  });

  it("#3793: the claim's pre-lock booking read takes only the payment's id", async () => {
    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit");

    // Nothing that decides money is in hand before the Payment row lock.
    expect(mocks.txBookingFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ include: expect.objectContaining({ payment: { select: { id: true } } }) }),
    );
  });

  it("#3793: forces the refund method off the payment re-read under the lock, not the earlier read", async () => {
    // The member asked for a card refund. Both reads before the lock show a
    // card payment; the row under the lock is an internet banking one, which
    // has no card charge to reverse, so the refund must be held as credit.
    const cardPayment = {
      id: "payment_method",
      bookingId: "booking_method",
      amountCents: 20000,
      refundedAmountCents: 0,
      status: "SUCCEEDED",
      source: "STRIPE",
      changeFeeCents: 0,
      creditAppliedCents: 0,
      stripePaymentIntentId: "pi_method",
      additionalPaymentIntentId: null,
      additionalPaymentStatus: null,
      xeroInvoiceId: "inv_method",
    };
    const bookingMethod = {
      id: "booking_method",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 20000,
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: cardPayment,
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingMethod);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingMethod);
    let locked = false;
    mocks.lockPaymentForRefundedTotal.mockImplementationOnce(async () => {
      locked = true;
    });
    mocks.txPaymentFindUnique.mockImplementation(async () =>
      locked ? { ...cardPayment, source: "INTERNET_BANKING" } : cardPayment,
    );

    const result = await cancelBooking(
      "booking_method",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card",
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({ refundMethod: "credit" }),
    });
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(20000, 30, expect.anything(), "credit");
    expect(mocks.calculateRefundAmount).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "card",
    );
  });

  it("routes a captured PARTIALLY_REFUNDED payment through the tiered paid path — card method with frozen recovery plan (#1491)", async () => {
    const bookingPr = {
      id: "booking_prc",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_prc",
        bookingId: "booking_prc",
        amountCents: 10000,
        refundedAmountCents: 3000,
        status: "PARTIALLY_REFUNDED",
        source: "STRIPE",
        changeFeeCents: 500,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_prc",
        additionalPaymentIntentId: null,
        additionalPaymentStatus: null,
        xeroInvoiceId: "inv_prc",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingPr);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingPr);
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_prc" });
    mocks.calculateRefundAmount.mockReturnValue({
      refundAmountCents: 3250,
      refundPercentage: 50,
    });

    const result = await cancelBooking(
      "booking_prc",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    // Change fee stays non-refundable (INV-PAY-018): base =
    // min(10000 − 3000, 10000 + 500) − 500 = 6500.
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(
      6500,
      30,
      expect.anything(),
      "card"
    );
    // The card plan is frozen in tx1 as the durable refund decision (#1349) —
    // this is also the artifact the repair pass reads as "policy retained".
    expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_prc", amountCents: 3250 })
    );
    expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "booking_prc",
        paymentId: "payment_prc",
        amountCents: 3250,
      })
    );
    expect(mocks.refundPaymentTransactions).toHaveBeenCalled();
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("coerces a captured IB PARTIALLY_REFUNDED cancel to the credit method and materializes the folded refund into the ledger (#1491)", async () => {
    // Captured bank-transfer payment whose modification refund was FOLDED into
    // the mirror only (ledger row still shows refunded 0). A "card" cancel
    // must (a) route on the ledger row alone (no STRIPE mirror arm), (b)
    // coerce to the credit method BEFORE the tier is computed, and (c) seed
    // the fold into the ledger so the post-refund aggregate reconcile cannot
    // erase it.
    const bookingIb = {
      id: "booking_ibpr",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-08-10"),
      checkOut: new Date("2026-08-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        booking: { memberId: "m1", organiserSettled: false }, // ALP-1230: whose refund it is, read with the payment
        id: "payment_ibpr",
        bookingId: "booking_ibpr",
        amountCents: 10000,
        refundedAmountCents: 3000,
        status: "PARTIALLY_REFUNDED",
        source: "INTERNET_BANKING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: null,
        additionalPaymentIntentId: null,
        additionalPaymentStatus: null,
        xeroInvoiceId: "inv_ibpr",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingIb);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingIb);
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_ibpr" });
    mocks.txPaymentTransactionFindMany.mockResolvedValue([
      {
        id: "ptx_ibpr",
        amountCents: 10000,
        refundedAmountCents: 0,
      },
    ]);
    mocks.calculateRefundAmount.mockReturnValue({
      refundAmountCents: 3500,
      refundPercentage: 50,
    });

    const result = await cancelBooking(
      "booking_ibpr",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    // Coercion proven: the tier was computed for the CREDIT method.
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(
      7000,
      30,
      expect.anything(),
      "credit"
    );
    // The folded 3000 was attributed to the captured ledger row in tx1, as an
    // increment through the shared compare-and-set (#3640) - never an absolute
    // `read + bump` write a concurrent webhook refund could be erased by.
    expect(mocks.foldIntoTransactionRefundedAmount).toHaveBeenCalledWith(
      expect.objectContaining({ paymentTransactionId: "ptx_ibpr", amountCents: 3000 })
    );
    // #3640 (delta review, D1): the Payment row is locked BEFORE the fold
    // touches a transaction row - the one order every writer takes.
    expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(
      expect.anything(),
      "payment_ibpr"
    );
    expect(
      mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.foldIntoTransactionRefundedAmount.mock.invocationCallOrder[0]);
    expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ refundedAmountCents: expect.anything() }),
      })
    );
    // Credit path executed; no Stripe planning, no phantom card refund.
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_ibpr", amountCents: 3500 })
    );
    expect(mocks.createCancellationCredit).toHaveBeenCalledWith(
      expect.anything(),
      "member_1",
      3500,
      "booking_ibpr",
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
    expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
  });

  it("keeps a fully REFUNDED payment in the preserve branch — no writes, no clearing note (#1473/#1491)", async () => {
    const bookingFr = {
      id: "booking_fr",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 7000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_fr",
        bookingId: "booking_fr",
        amountCents: 10000,
        refundedAmountCents: 10000,
        status: "REFUNDED",
        source: "STRIPE",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_fr",
        xeroInvoiceId: "inv_fr",
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingFr);
    // #1547: the preserve-branch claim re-reads under lock(1); capture evidence
    // is the STRIPE refund mirror, so the payment is NOT flattened.
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingFr);
    // Ledger evidence: the capture's refunded PRIMARY row.
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_fr" });

    const result = await cancelBooking(
      "booking_fr",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        success: true,
        refundAmountCents: 0,
        message: expect.stringContaining("refund history is unchanged"),
      }),
    });

    // The booking is cancelled, but the payment row is untouched — no status
    // write of any kind.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "booking_fr",
        status: { in: ["PAYMENT_PENDING", "CONFIRMED", "PAID"] },
      },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    // No clearing note against a settled invoice, and no Stripe cancel of a
    // captured intent.
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
    expect(mocks.markPaymentIntentTransactionFailed).not.toHaveBeenCalled();
  });

  it("treats a pre-ledger STRIPE refund mirror as captured even when the status was already flattened (#1473)", async () => {
    // Defense-in-depth for legacy mirror-only STRIPE rows (no transaction
    // ledger): a Stripe refund requires a captured charge, so
    // refundedAmountCents > 0 on a STRIPE payment is capture evidence even
    // after the old defect flattened the status. (No live flow re-cancels a
    // CANCELLED booking today; this arm exists so any future path over these
    // rows cannot repeat the damage.)
    const bookingLegacy = {
      id: "booking_legacy",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 7000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_legacy",
        bookingId: "booking_legacy",
        amountCents: 10000,
        refundedAmountCents: 3000,
        status: "FAILED",
        source: "STRIPE",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_legacy",
        xeroInvoiceId: "inv_legacy",
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingLegacy);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingLegacy);
    // No ledger rows at all — the STRIPE mirror arm must carry it, both on the
    // outer read and under the claim lock (#1547).
    mocks.paymentTransactionFindFirst.mockResolvedValue(null);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);

    const result = await cancelBooking(
      "booking_legacy",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).not.toHaveBeenCalled();
  });

  it("still flattens and clears a never-captured IB payment whose mirror was folded to PARTIALLY_REFUNDED (#1473)", async () => {
    // The mirror lies: inbound reconciliation folds an invoice-applied
    // modification credit note into refundedAmountCents/PARTIALLY_REFUNDED on
    // an IB payment that never captured a cent (reduced-then-cancelled unpaid
    // booking). With no captured ledger row, the cancel must treat it as
    // never-captured: flatten to FAILED and clear the invoice's true
    // outstanding (finalPrice, per #1015) — NOT strand the invoice open.
    const bookingFold = {
      id: "booking_fold",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 7000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_fold",
        bookingId: "booking_fold",
        amountCents: 10000,
        refundedAmountCents: 3000,
        status: "PARTIALLY_REFUNDED",
        source: "INTERNET_BANKING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: null,
        xeroInvoiceId: "inv_fold",
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingFold);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingFold);
    // No captured ledger row on the outer read OR under the claim lock, so the
    // folded PARTIALLY_REFUNDED mirror is treated as never-captured (#1547):
    // eligibility stays false and the payment flattens to FAILED.
    mocks.paymentTransactionFindFirst.mockResolvedValue(null);
    mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);

    const result = await cancelBooking(
      "booking_fold",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.paymentTransactionFindFirst).toHaveBeenCalledWith({
      where: {
        paymentId: "payment_fold",
        status: { in: ["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"] },
      },
      select: { id: true },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment_fold" },
      data: { status: "FAILED" },
    });
    expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "booking_fold",
        refundAmountCents: 7000,
        clearsUnpaidInvoice: true,
      },
      {
        createdByMemberId: "member_1",
      }
    );
  });

  it("flips only the outstanding additional intent while preserving a captured primary's status (#1473)", async () => {
    // Fully REFUNDED captured primary (ledger row) + an outstanding additional
    // intent from a pending price increase: the additional flips FAILED and is
    // cancelled at Stripe, but the aggregate status write is omitted. (A
    // PARTIALLY_REFUNDED captured payment now takes the paid path instead —
    // #1491.)
    const bookingAddl = {
      id: "booking_addl",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 12000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_addl",
        bookingId: "booking_addl",
        amountCents: 10000,
        refundedAmountCents: 10000,
        status: "REFUNDED",
        source: "STRIPE",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_addl_primary",
        additionalPaymentIntentId: "pi_addl_extra",
        additionalPaymentStatus: "PENDING",
        xeroInvoiceId: "inv_addl",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(bookingAddl);
    mocks.txBookingFindUnique.mockResolvedValueOnce(bookingAddl);
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_addl" });

    const result = await cancelBooking(
      "booking_addl",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    // #4316: the ask is read and retired under the Payment row lock, as the
    // paid claim retires one: mirror FAILED and a durable cancellation queued.
    expect(mocks.txPaymentFindUnique).toHaveBeenCalledWith({
      where: { id: "payment_addl" },
      select: { id: true, additionalPaymentIntentId: true, additionalPaymentStatus: true },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment_addl" },
      data: { additionalPaymentStatus: "FAILED" },
    });
    expect(mocks.enqueuePaymentIntentCancellationRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntentId: "pi_addl_extra", paymentId: "payment_addl" }),
    );
    // Only the outstanding additional intent is cancelled at Stripe; the
    // captured primary is left alone.
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledTimes(1);
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledWith("pi_addl_extra");
    expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  // #4316 review round 3 (C1): the never-captured claim re-asks the paid-path
  // question under the Payment row lock. An ask's capture webhook takes only
  // that row, so a REFUNDED payment read before it can be SUCCEEDED by now.
  function refundedBookingWithAsk() {
    return {
      id: "booking_c1",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 12000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_c1",
        bookingId: "booking_c1",
        amountCents: 10000,
        refundedAmountCents: 10000,
        status: "REFUNDED",
        source: "STRIPE",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_c1_primary",
        additionalPaymentIntentId: "pi_c1_extra",
        additionalPaymentStatus: "PENDING",
        xeroInvoiceId: null,
      },
    };
  }

  it("refuses with the 409 when a capture landed on the payment before the never-captured claim's row lock (#4316 C1)", async () => {
    const booking = refundedBookingWithAsk();
    mocks.bookingFindUnique.mockResolvedValueOnce(booking);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
    // Under the row lock the ask's capture has committed: the payment holds cash again.
    mocks.txPaymentFindUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) =>
      args.select?.status ? { id: "payment_c1", status: "PARTIALLY_REFUNDED", source: "STRIPE", refundedAmountCents: 10000 } : null,
    );
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_c1_extra" });

    const result = await cancelBooking("booking_c1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(result).toMatchObject({ status: 409, error: CANCEL_PAYMENT_JUST_RECORDED_MESSAGE });
    // Review round 4 (F2): the re-asked read is taken UNDER the row lock - the
    // lock on this payment precedes the read of its status.
    const lockOrder = mocks.lockPaymentForRefundedTotal.mock.calls.findIndex(([, id]) => id === "payment_c1");
    const readOrder = mocks.txPaymentFindUnique.mock.calls.findIndex(
      ([args]) => (args as { select?: Record<string, unknown> }).select?.status === true,
    );
    expect(lockOrder).toBeGreaterThanOrEqual(0);
    expect(readOrder).toBeGreaterThanOrEqual(0);
    expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[lockOrder]).toBeLessThan(
      mocks.txPaymentFindUnique.mock.invocationCallOrder[readOrder]!,
    );
    // Nothing moved: no claim, no FAILED flip, no retirement - the retry takes the paid path.
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(mocks.enqueuePaymentIntentCancellationRecovery).not.toHaveBeenCalled();
  });

  it("runs no side effect when the never-captured claim is lost (#4316 C2)", async () => {
    const booking = refundedBookingWithAsk();
    mocks.bookingFindUnique.mockResolvedValueOnce(booking);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
    mocks.bookingUpdateMany.mockResolvedValueOnce({ count: 0 });
    mocks.paymentTransactionFindFirst.mockResolvedValue({ id: "ptx_c1_extra" });

    const result = await cancelBooking("booking_c1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(result.status).toBe(409);
    // The pre-claim best-effort Stripe cancel may still mark its own row; the
    // claim transaction itself writes nothing once the claim is lost.
    expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: { additionalPaymentStatus: "FAILED" } }));
    expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "FAILED" } }));
    expect(mocks.enqueuePaymentIntentCancellationRecovery).not.toHaveBeenCalled();
  });

  it("waits for Stripe cancellation before finalising an unpaid booking cancellation", async () => {
    let releaseCancellation: (() => void) | null = null;

    const booking3Unpaid = {
      id: "booking_3",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_3",
        bookingId: "booking_3",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "PROCESSING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_3",
        xeroInvoiceId: null,
        additionalPaymentIntentId: null,
        additionalPaymentStatus: null,
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking3Unpaid);
    // #1547: the never-captured claim runs AFTER the (blocking) Stripe intent
    // cancel; it re-reads under lock(1) and flattens the payment to FAILED.
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking3Unpaid);
    mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
    mocks.cancelPaymentIntentIfCancellableWithResult.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCancellation = () =>
            resolve({ paymentIntent: { status: "canceled" }, canceled: true });
        })
    );

    const resultPromise = cancelBooking(
      "booking_3",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    // Wait until the cancel path has REACHED the Stripe intent cancel, without
    // resolving it — that is the state this test exists to observe.
    //
    // #3123: this used to flush a FIXED count of microtasks, which is a count of
    // the awaits between the entry point and this line, and every await added
    // anywhere upstream silently invalidates it. Adding the club-day read broke
    // it, and — worse — the failure CASCADED: an unresolved `resultPromise` left
    // behind by this test went on consuming the `mockResolvedValueOnce` queues
    // of the next three. Waiting on the CONDITION instead is the same assertion
    // with nothing to keep in step.
    for (let i = 0; i < 50 && releaseCancellation === null; i += 1) {
      await Promise.resolve();
    }
    expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    expect(releaseCancellation).not.toBeNull();

    (releaseCancellation as (() => void) | null)?.();
    await resultPromise;

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment_3" },
      data: { status: "FAILED" },
    });
    expect(mocks.markPaymentIntentTransactionFailed).toHaveBeenCalledWith({
      paymentIntentId: "pi_3",
    });
  });

  it("caps the refundable base at the booking's current value (#1031)", async () => {
    // A prior reduction left the Payment mirror stale: amountCents 30000,
    // refundedAmountCents 0, but the booking is now worth 20000. The refund
    // base must be 20000, not 30000.
    const booking5 = {
      id: "booking_5",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 20000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_5",
        bookingId: "booking_5",
        amountCents: 30000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_5",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking5);
    // The frozen refund plan reads from the tx1 re-read, so it must see the
    // same stale-mirror booking.
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking5);
    mocks.calculateRefundAmount.mockReturnValueOnce({
      refundAmountCents: 20000,
      refundPercentage: 100,
    });

    const result = await cancelBooking(
      "booking_5",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(200);
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(
      20000,
      expect.anything(),
      expect.anything(),
      "card"
    );
    expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "payment_5", amountCents: 20000, obligation: { scope: "cancellation", id: expect.any(String) } })
    );
    // #4516 (M4c): the claim moved the frozen plan's card refund to its own obligation, under its booking row.
    expect(receiptDoors.postRefundObligation).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ scope: "cancellation", amountCents: 20000, debtorRead: "booking-row" }));
  });

  it("#3827 (INV-PAY-117): tiers off the cash NOT already promised back on an open edit refund hand-back", async () => {
    // $200 taken, the booking now worth $250 after an edit whose $50 refund
    // task is still open: the cancel may return only the other $150.
    const booking6 = {
      id: "booking_6",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 25000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_6",
        bookingId: "booking_6",
        amountCents: 20000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_6",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking6);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking6);
    mocks.txManualRefundTaskAggregate.mockResolvedValueOnce({ _sum: { amountCents: 5000 } });
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 15000, refundPercentage: 100 });

    const result = await cancelBooking("booking_6", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(result.status).toBe(200);
    expect(mocks.txManualRefundTaskAggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ paymentId: "payment_6", status: "OPEN" }) }),
    );
    expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(15000, expect.anything(), expect.anything(), "card");
  });

  it("cancels outstanding additional payment intents and marks them failed on credit refunds", async () => {
    const booking4 = {
      id: "booking_4",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_4",
        bookingId: "booking_4",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_4",
        additionalPaymentIntentId: "pi_4_additional",
        additionalPaymentStatus: "PENDING",
      },
    };
    mocks.bookingFindUnique.mockResolvedValueOnce(booking4);
    mocks.txBookingFindUnique.mockResolvedValueOnce(booking4);

    await cancelBooking(
      "booking_4",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "credit"
    );

    // The Stripe cancel of the additional intent now runs best-effort in
    // Phase 2 via cancelOutstandingPaymentIntents (which marks the tx row
    // failed without a store), after tx1 already flipped the payment-level
    // additionalPaymentStatus to FAILED.
    expect(mocks.cancelPaymentIntentIfCancellableWithResult).toHaveBeenCalledWith(
      "pi_4_additional"
    );
    expect(mocks.markPaymentIntentTransactionFailed).toHaveBeenCalledWith({
      paymentIntentId: "pi_4_additional",
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "payment_4" },
      data: { additionalPaymentStatus: "FAILED" },
    });
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "payment_4",
      amountCents: 5000,
      store: expect.anything(),
      // #5661: exact on purpose. Dropping the journal brings back the refusal on a card payment with no captured row.
      journal: expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      heldBackByTransaction: new Map(),
    });
  });

  it("returns 409 and moves no money when the tx1 re-read finds the booking already cancelled (#1160)", async () => {
    // The outer read still saw PAID (it passes the initial guards), but under
    // the advisory lock the single-flight re-read sees CANCELLED: a concurrent
    // cancel already claimed it. The loser must be a pure no-op.
    mocks.txBookingFindUnique.mockResolvedValueOnce({
      id: "booking_1",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CANCELLED",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_1",
        bookingId: "booking_1",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 5000,
        stripePaymentIntentId: "pi_1",
      },
    });

    const result = await cancelBooking(
      "booking_1",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result.status).toBe(409);
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
    expect(mocks.restoreCreditFromBooking).not.toHaveBeenCalled();
    // No status flip, no downstream child/group cleanup.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("keeps the booking CANCELLED and leaves the pre-persisted recovery op to replay when a card refund fails partway (#1160/#1349)", async () => {
    // Frozen refund = 50c; Stripe refunded and recorded 40c before failing.
    mocks.calculateRefundAmount.mockReturnValueOnce({
      refundAmountCents: 50,
      refundPercentage: 100,
    });
    mocks.refundPaymentTransactions.mockRejectedValueOnce(
      new mocks.PartialRefundError(40)
    );

    const result = await cancelBooking(
      "booking_1",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    // The claim stands; the failure does not rethrow.
    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        success: true,
        refundAmountCents: 50,
        refundMethod: "card",
      }),
    });
    // #1349: the debt was persisted inside tx1 with the FULL frozen plan; the
    // catch must NOT re-enqueue a remainder-sized operation — the cron replays
    // the identical slices/keys, so the completed 40c is replayed by Stripe
    // (not repeated) and only the outstanding 10c moves money.
    expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledWith({
      bookingId: "booking_1",
      paymentId: "payment_1",
      amountCents: 50,
      allocationPlan: [{ paymentTransactionId: "ptx_1", amountCents: 50 }],
      store: mocks.lastTx,
    });
    // The operation is NOT closed, and the inline failure is recorded on it.
    expect(
      mocks.markBookingCancellationRefundRecoverySucceeded
    ).not.toHaveBeenCalled();
    expect(
      mocks.recordBookingCancellationRefundRecoveryInlineError
    ).toHaveBeenCalledWith({
      bookingId: "booking_1",
      message: expect.any(String),
    });
    // Status flipped exactly once, inside tx1.
    expect(mocks.bookingUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.bookingUpdate).toHaveBeenCalledWith({
      where: { id: "booking_1" },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
  });

  // #4083 (`INV-PAY-128`): Stripe answered the refund `failed` or `canceled`
  // without throwing. The pre-persisted debt must stay open for the runner,
  // never be closed as paid; the runner asks again under a fresh key.
  // #4083/#4096 (`INV-PAY-128`): Stripe answered the refund `failed` or
  // `canceled` without throwing. The pre-persisted debt must stay open, never be
  // closed as paid: re-planned to the refused slices on their next key, fenced
  // on a row no worker has touched, and the officers alerted once.
  const cancelRefund = (slice: { paymentTransactionId: string; amountCents: number }, status: string) => ({
    paymentIntentId: "pi_1",
    refundId: `re_${slice.paymentTransactionId}_${status}`,
    amountCents: slice.amountCents,
    status,
    slice,
  });

  it.each(["failed", "canceled"])("leaves the pre-persisted recovery op open, re-planned on a fresh key, when Stripe answers the card refund %s (#4083, #4096)", async (status) => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({
      refunds: [cancelRefund({ paymentTransactionId: "ptx_1", amountCents: 50 }, status)],
      totalRefundedAmountCents: 50,
    });
    mocks.recoveryOperationUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.recoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_cancel", paymentIntentId: "pi_1" });

    const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(result).toEqual({ status: 200, data: expect.objectContaining({ success: true, refundMethod: "card" }) });
    // The debt was written once, in the claim, with the frozen plan; nothing re-queues it.
    expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledTimes(1);
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();
    expect(mocks.recoveryOperationUpdateMany).toHaveBeenCalledWith({
      // #4103 review C2: compare-and-set on the plan the row held (none, here).
      where: { idempotencyKey: "booking_cancel_refund_recovery_booking_1", status: "PENDING", attempts: 0, allocationPlan: { equals: Prisma.DbNull } },
      // The amount is not written: it stays the plan's total.
      data: {
        allocationPlan: [{ paymentTransactionId: "ptx_1", amountCents: 50, stripeKeySuffix: "refused1" }],
        lastError: "Stripe refused $0.50 of this card refund (failed or cancelled), so that $0.50 did not go back and is still owed.",
      },
    });
    expect(mocks.recordBookingCancellationRefundRecoveryInlineError).toHaveBeenCalledWith({
      bookingId: "booking_1",
      message: "Stripe refused $0.50 of this card refund (failed or cancelled), so that $0.50 did not go back and is still owed.",
    });
    expect(mocks.alertPaymentRecoveryOfficers).toHaveBeenCalledTimes(1);
    expect(mocks.alertPaymentRecoveryOfficers).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking_1", operationId: "op_cancel", amountCents: 50, paymentIntentId: "pi_1" }),
      CLUB_FORMAT_TEST,
    );
  });

  it("one slice made, one refused: the made slice is marked and never sent again, and the amount stays the plan's (#4083)", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    // The plan the claim froze is the plan Stripe answered, slice for slice.
    mocks.planStripeRefundAllocation.mockResolvedValueOnce({
      slices: [{ paymentTransactionId: "ptx_2", amountCents: 30 }, { paymentTransactionId: "ptx_1", amountCents: 20 }],
      plannedAmountCents: 50,
      totalRefundableCents: 50,
    });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({
      refunds: [
        cancelRefund({ paymentTransactionId: "ptx_2", amountCents: 30 }, "succeeded"),
        cancelRefund({ paymentTransactionId: "ptx_1", amountCents: 20 }, "failed"),
      ],
      totalRefundedAmountCents: 50,
    });
    mocks.recoveryOperationUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.recoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_cancel", paymentIntentId: "pi_1" });

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    const written = mocks.recoveryOperationUpdateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(written.data.allocationPlan).toEqual([
      { paymentTransactionId: "ptx_2", amountCents: 30, madeRefundId: "re_ptx_2_succeeded" },
      { paymentTransactionId: "ptx_1", amountCents: 20, stripeKeySuffix: "refused1" },
    ]);
    expect(written.data).not.toHaveProperty("amountCents");
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();
  });

  // #4103 review C2: the re-plan is compare-and-set on the row's plan, so a row
  // that cannot be read is not moved here: it stays open on its first key, and
  // the runner reads the refusal back, moves it and alerts.
  it("the row cannot be read: nothing is re-planned or alerted here, and it is still not closed (#4096, #4103)", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({
      refunds: [cancelRefund({ paymentTransactionId: "ptx_1", amountCents: 50 }, "failed")],
      totalRefundedAmountCents: 50,
    });
    mocks.recoveryOperationFindUnique.mockRejectedValueOnce(new Error("database blip"));

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(mocks.recoveryOperationUpdateMany).not.toHaveBeenCalled();
    expect(mocks.alertPaymentRecoveryOfficers).not.toHaveBeenCalled();
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();
  });

  // #4103 (review g): a slice Stripe refused before a later one threw is
  // re-planned by the catch, as at every other pre-persisted door.
  it("refused then thrown: the refused slice moves to its next key, the one that threw keeps its own (#4103)", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.planStripeRefundAllocation.mockResolvedValueOnce({
      slices: [
        { paymentTransactionId: "ptx_2", amountCents: 30 },
        { paymentTransactionId: "ptx_1", amountCents: 20 },
      ],
      plannedAmountCents: 50,
      totalRefundableCents: 50,
    });
    const thrown = Object.assign(new mocks.PartialRefundError(0), {
      refunds: [cancelRefund({ paymentTransactionId: "ptx_2", amountCents: 30 }, "failed")],
    });
    mocks.refundPaymentTransactions.mockRejectedValueOnce(thrown);
    mocks.recoveryOperationUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.recoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_cancel", paymentIntentId: "pi_1" });

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    const written = mocks.recoveryOperationUpdateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(written.data.allocationPlan).toEqual([
      { paymentTransactionId: "ptx_2", amountCents: 30, stripeKeySuffix: "refused1" },
      { paymentTransactionId: "ptx_1", amountCents: 20 },
    ]);
    expect(mocks.alertPaymentRecoveryOfficers).toHaveBeenCalledTimes(1);
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();
  });

  it("a row a worker already holds is left to the worker: no re-plan, no alert, still not closed (#4096)", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({
      refunds: [cancelRefund({ paymentTransactionId: "ptx_1", amountCents: 50 }, "failed")],
      totalRefundedAmountCents: 50,
    });
    mocks.recoveryOperationUpdateMany.mockResolvedValueOnce({ count: 0 });
    // The row is there to read: only the lost fence may stop the alert.
    mocks.recoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_cancel", paymentIntentId: "pi_1" });

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(mocks.alertPaymentRecoveryOfficers).not.toHaveBeenCalled();
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();

  });

  // ALP-1006 fix round (`INV-SSOT`): no answer from Stripe is not a refund made - the shared settle's rule, which
  // used to live only in the edit door. The row stays open for the runner; it is never closed with nothing marked.
  it("MUTATION: an empty answer to the plan sent leaves the pre-persisted row open for the runner, never closed", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({ refunds: [], totalRefundedAmountCents: 0 });

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    expect(mocks.markBookingCancellationRefundRecoverySucceeded).not.toHaveBeenCalled();
    expect(mocks.recordBookingCancellationRefundRecoveryInlineError).not.toHaveBeenCalled();
  });

  it("CONTROL: closes the pre-persisted recovery op when Stripe answers the card refund pending (#4083)", async () => {
    mocks.calculateRefundAmount.mockReturnValueOnce({ refundAmountCents: 50, refundPercentage: 100 });
    mocks.refundPaymentTransactions.mockResolvedValueOnce({
      refunds: [
        { paymentIntentId: "pi_1", refundId: "re_pending", amountCents: 50, status: "pending", slice: { paymentTransactionId: "ptx_1", amountCents: 50 } },
      ],
      totalRefundedAmountCents: 50,
    });

    await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

    // ALP-1006: the close marks the slice with the refund that made it, in the same write.
    expect(mocks.markBookingCancellationRefundRecoverySucceeded).toHaveBeenCalledWith({
      idempotencyKey: "booking_cancel_refund_recovery_booking_1", sentPlan: [{ paymentTransactionId: "ptx_1", amountCents: 50 }],
      madeBy: [expect.objectContaining({ refundId: "re_pending", slice: { paymentTransactionId: "ptx_1", amountCents: 50 } })], store: CLOSE_TX,
    });
    expect(mocks.recordBookingCancellationRefundRecoveryInlineError).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // F1 (#1350): an outstanding ADDITIONAL payment intent gets a durable
  // CANCEL_PAYMENT_INTENT recovery operation INSIDE the claim transaction, so
  // the recovery cron (and the webhook's superseded-intent hook) cancel or
  // refund it even when the Phase-2 best-effort Stripe cancel fails.
  // ---------------------------------------------------------------------------
  describe("durable additional-intent cancellation recovery (#1350)", () => {
    const bookingWithOutstandingAdditional = {
      id: "booking_1",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_1",
        bookingId: "booking_1",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_1",
        additionalPaymentIntentId: "pi_additional_1",
        additionalPaymentStatus: "PENDING",
      },
    };

    it("enqueues the durable cancellation op inside tx1, keyed to the additional transaction", async () => {
      mocks.bookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);
      mocks.txBookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.txPaymentTransactionFindFirst).toHaveBeenCalledWith({
        where: {
          paymentId: "payment_1",
          stripePaymentIntentId: "pi_additional_1",
        },
        // #4132: no order - the intent id is unique, so at most one row matches.
        select: { id: true, amountCents: true },
      });
      expect(mocks.enqueuePaymentIntentCancellationRecovery).toHaveBeenCalledWith({
        bookingId: "booking_1",
        paymentId: "payment_1",
        paymentTransactionId: "ptx_additional_1",
        paymentIntentId: "pi_additional_1",
        amountCents: 2500,
        store: mocks.lastTx,
      });
      // Ordered before any external Stripe work.
      expect(
        mocks.enqueuePaymentIntentCancellationRecovery.mock.invocationCallOrder[0]
      ).toBeLessThan(
        mocks.cancelPaymentIntentIfCancellableWithResult.mock.invocationCallOrder[0]
      );
    });

    it("keeps the durable op even when the Phase-2 best-effort Stripe cancel fails", async () => {
      mocks.bookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);
      mocks.txBookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);
      mocks.cancelPaymentIntentIfCancellableWithResult.mockRejectedValueOnce(
        new Error("stripe unavailable")
      );

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      // The claim stands and the debt to cancel the intent is durable.
      expect(result.status).toBe(200);
      expect(mocks.enqueuePaymentIntentCancellationRecovery).toHaveBeenCalledTimes(1);
    });

    it("does not enqueue when there is no outstanding additional intent", async () => {
      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.enqueuePaymentIntentCancellationRecovery).not.toHaveBeenCalled();
    });

    it("skips the enqueue (webhook guard remains the backstop) when no transaction row exists for the intent", async () => {
      mocks.bookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);
      mocks.txBookingFindUnique.mockResolvedValueOnce(bookingWithOutstandingAdditional);
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.enqueuePaymentIntentCancellationRecovery).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // F2 (#1349): the refund debt is persisted INSIDE the claim transaction,
  // BEFORE any external call, so a process death between the claim commit and
  // the Stripe refund leaves a pending recovery operation (with the frozen
  // allocation plan) instead of a silently lost refund. The processor-side
  // replay of that operation is covered in payment-recovery.test.ts.
  // ---------------------------------------------------------------------------
  // #3653 (`INV-PAY-114`), fix round: a joiner cancelling a booking the group
  // organiser paid for by card. It used to plan zero Stripe slices (the child
  // has no transaction of its own), so nobody was refunded - or hand the JOINER
  // account credit - and it tiered off a mirror that ignored the refunds still
  // OWED, so 13000 could go back on a 10000 payment. It now writes the same
  // debt the organiser's cancel writes and runs it to the organiser's card.
  describe("a joiner cancelling a booking the organiser paid for by card (#3653)", () => {
    const CHILD = {
      id: "booking_1",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      organiserSettled: true,
      parentBookingId: "organiser_booking",
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_1",
        bookingId: "booking_1",
        source: "STRIPE",
        amountCents: 10000,
        // A reconcile zeroed the mirror; the refund rows still hold 4000.
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: null,
        manuallyMarkedPaidAt: null,
      },
    };

    beforeEach(() => {
      mocks.bookingFindUnique.mockResolvedValue(CHILD);
      mocks.txBookingFindUnique.mockResolvedValue(CHILD);
      mocks.txSettlementFindFirst.mockResolvedValue({
        id: "settlement_1",
        stripePaymentIntentId: "pi_combined",
        amountCents: 30000,
        status: "PARTIALLY_REFUNDED",
        refundPlan: null,
      });
      // 4000 already refunded to the organiser for this child...
      mocks.txPaymentRefundAggregate.mockResolvedValue({ _sum: { amountCents: 4000 } });
      mocks.txRecoveryOperationFindUnique.mockResolvedValue(null);
      // No debt names an earlier payment (ALP-1433)...
      mocks.txJoinerDebtsFindMany.mockResolvedValue([]);
      // ...and 1000 more still owed by an edit's debt.
      mocks.txRecoveryOperationFindMany.mockResolvedValue([{ paymentId: "payment_1", amountCents: 1000 }]);
      mocks.txRecoveryOperationCreate.mockImplementation(async ({ data }: { data: { amountCents: number } }) => ({
        id: "op_child_cancel",
        amountCents: data.amountCents,
      }));
      mocks.runPaymentRecoveryOperationNow.mockResolvedValue("succeeded");
      mocks.recoveryOperationFindUnique.mockResolvedValue({ status: "SUCCEEDED" });
      mocks.calculateRefundAmount.mockReturnValue({ refundAmountCents: 2500, refundPercentage: 50 });
    });

    it("tiers what remains after refunds made AND owed, and owes it to the organiser's card", async () => {
      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        // The joiner asked for account credit; the organiser paid, so no.
        "credit",
      );

      expect(result.status).toBe(200);
      // 10000 paid, 4000 refunded (by its refund rows, not the zeroed mirror),
      // 1000 owed: the policy tiers 5000, on the card tier.
      expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(5000, 30, expect.anything(), "card");
      expect(mocks.txRecoveryOperationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          idempotencyKey: "organiser_child_refund_cancel_settlement_1_booking_1",
          paymentIntentId: "pi_combined",
          paymentId: "payment_1",
          amountCents: 2500,
        }),
      });
      // #4518 (M6b): the row just written is the debt that posts, for the member who cancelled.
      expect(childRefundDoor.postOrganiserChildRefundObligation).toHaveBeenCalledWith(
        expect.anything(),
        { id: "op_child_cancel", amountCents: 2500 },
        expect.objectContaining({ origin: "APP", actorMemberId: "member_1" }),
      );
      expect(mocks.runPaymentRecoveryOperationNow).toHaveBeenCalledWith("op_child_cancel", CLUB_FORMAT_TEST);
      // Nothing else moves the money or claims it moved.
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroAccountCreditNoteOperation).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        data: {
          refundAmountCents: 2500,
          refundMethod: "card",
          organiserRefund: { method: "organiser_card", amountCents: 2500 },
          message: expect.stringContaining("organiser's card"),
        },
      });
      // #3973: made, by the debt's own status re-read after the run.
      expect(mocks.recoveryOperationFindUnique).toHaveBeenCalledWith({ where: { id: "op_child_cancel" }, select: { status: true } });
      // #3973: the joiner's email names the organiser's card, from this branch's
      // own settlement answer; the audit row still records "card", as before.
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][5]).toBe(2500);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("organiser_card");
      expect(mocks.logAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ refundMethod: "card", refundTo: "organiser" }),
        }),
      );
    });

    it.each([
      ["run failed", "failed", () => Promise.resolve({ status: "FAILED" })],
      ["run not claimed", "not-claimed", () => Promise.resolve({ status: "PENDING" })],
      // The debt's own status decides, never the run's answer.
      ["run succeeded but the debt still PENDING", "succeeded", () => Promise.resolve({ status: "PENDING" })],
      ["run succeeded but the debt not found", "succeeded", () => Promise.resolve(null)],
      // A re-read that fails after the refund neither claims it nor fails the cancel.
      ["run succeeded but the re-read threw", "succeeded", () => Promise.reject(new Error("database blip"))],
    ] as const)("#3973: %s: the refund is on its way, never \"processed\"", async (_label, outcome, reread) => {
      mocks.runPaymentRecoveryOperationNow.mockResolvedValue(outcome);
      mocks.recoveryOperationFindUnique.mockImplementation(reread);

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST);

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][5]).toBe(2500);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("organiser_card_pending");
      expect(result).toMatchObject({
        data: { refundAmountCents: 2500, refundMethod: "card", organiserRefund: { method: "organiser_card_pending", amountCents: 2500 } },
      });
    });

    it.each([
      [
        "PENDING",
        "group_cancel_refunding",
        "Booking cancelled. The group organiser's cancellation is already refunding $30.00 for this booking to the organiser's card.",
      ],
      [
        "SUCCEEDED",
        "group_cancel_refunded",
        "Booking cancelled. The group organiser's cancellation refunded $30.00 for this booking to the organiser's card.",
      ],
    ] as const)("#3973: behind the group's cancellation (its debt %s), refunds nothing of its own and names the group's refund", async (status, method, message) => {
      // The organiser's cancellation of the group already wrote this child's debt.
      mocks.txRecoveryOperationFindUnique.mockResolvedValue({ id: "op_group_cancel", amountCents: 3000, status });

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST);

      expect(result.status).toBe(200);
      expect(mocks.txRecoveryOperationCreate).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      // The email names the group's refund, never "No refund was applicable";
      // `{{refundAmount}}` stays this booking's own 0, the sentence names 3000.
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      const call = mocks.sendBookingCancelledEmail.mock.calls[0];
      expect(call[5]).toBe(0);
      expect(call[7]).toBe(method);
      expect(call[11]).toBe(3000);
      // The confirmation screen reads the same answer.
      expect(result).toMatchObject({
        data: { refundAmountCents: 0, refundMethod: "card", organiserRefund: { method, amountCents: 3000 }, message },
      });
    });

    it("clamps to what the combined payment still holds", async () => {
      // 30000 captured, 4000 refunded and 1000 owed across the group, and the
      // child's own 5000 remaining - but another child's 24000 is owed too.
      mocks.txRecoveryOperationFindMany.mockResolvedValue([
        { paymentId: "payment_1", amountCents: 1000 },
        { paymentId: "payment_other", amountCents: 24000 },
      ]);

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(mocks.txRecoveryOperationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ amountCents: 1000 }),
      });
      expect(result).toMatchObject({ data: { refundAmountCents: 1000 } });
    });

    it("MUTATION: ALP-1433: once the group has been paid again, tiers off and refunds from the earlier payment that paid for the joiner", async () => {
      mocks.txJoinerDebtsFindMany.mockResolvedValue([{ id: "debt_1", paymentIntentId: "pi_earlier", idempotencyKey: buildOrganiserChildModificationRefundKey("earlier"), createdAt: new Date("2026-06-01T00:00:00.000Z") }]);
      mocks.txMemberMoneyEventFindMany.mockResolvedValue([
        { eventKey: "group-receipt:settlement_1", journal: { lines: [{ account: "STRIPE_CLEARING", amountCents: 9000, evidence: { stripePaymentIntentId: "pi_earlier" } }] } },
      ]);
      // 1000 is owed on the earlier payment; the later one owes nobody.
      mocks.txRecoveryOperationFindMany.mockImplementation(async ({ where }: { where: { paymentIntentId: string } }) =>
        where.paymentIntentId === "pi_earlier" ? [{ paymentId: "payment_1", amountCents: 1000 }] : []);

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      // 10000 paid, 4000 refunded, 1000 still owed: 5000 is tiered, not 6000.
      expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(5000, 30, expect.anything(), "card");
      expect(mocks.txRecoveryOperationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ paymentIntentId: "pi_earlier", amountCents: 2500 }),
      });
    });

    it("MUTATION: ALP-1433: refunds nothing, and never out of the later payment, when the app's rows do not prove the earlier one", async () => {
      mocks.txJoinerDebtsFindMany.mockResolvedValue([{ id: "debt_1", paymentIntentId: "pi_earlier", idempotencyKey: buildOrganiserChildModificationRefundKey("earlier"), createdAt: new Date("2026-06-01T00:00:00.000Z") }]);
      mocks.txMemberMoneyEventFindMany.mockResolvedValue([]);

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(mocks.txRecoveryOperationCreate).not.toHaveBeenCalled();
      expect(mocks.runPaymentRecoveryOperationNow).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      expect(result).toMatchObject({ data: { refundAmountCents: 0 } });
    });

    it("refunds nothing when the organiser's payment no longer holds money", async () => {
      mocks.txSettlementFindFirst.mockResolvedValue({
        id: "settlement_1",
        stripePaymentIntentId: "pi_combined",
        amountCents: 30000,
        status: "REFUNDED",
        refundPlan: null,
      });

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(mocks.txRecoveryOperationCreate).not.toHaveBeenCalled();
      expect(mocks.runPaymentRecoveryOperationNow).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      expect(result).toMatchObject({ data: { refundAmountCents: 0 } });
    });
  });

  describe("card refund debt persisted inside the claim transaction (#1349)", () => {
    it("MUTATION (#4516 probe 12): a journal refusal of the claim's R05 is never caught: the cancel fails before Stripe is asked", async () => {
      receiptDoors.postRefundObligation.mockRejectedValueOnce(new Error("member-money plan refused: test"));
      await expect(cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card")).rejects.toThrow("member-money plan refused");
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    });

    it("enqueues the recovery operation with the frozen plan inside tx1, before the Stripe call", async () => {
      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      // Enqueued exactly once, ON THE TX CLIENT (atomic with the CANCELLED
      // flip), carrying the plan frozen from the under-lock read.
      expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledWith({
        bookingId: "booking_1",
        paymentId: "payment_1",
        amountCents: 5000,
        allocationPlan: [{ paymentTransactionId: "ptx_1", amountCents: 5000 }],
        store: mocks.lastTx,
      });
      // The plan derivation also ran on the tx client.
      expect(mocks.planStripeRefundAllocation).toHaveBeenCalledWith({
        paymentId: "payment_1",
        amountCents: 5000,
        store: mocks.lastTx,
        heldBackByTransaction: new Map(),
      });
      // Ordering: debt persisted BEFORE the external Stripe call.
      expect(
        mocks.enqueueBookingCancellationRefundRecovery.mock
          .invocationCallOrder[0]
      ).toBeLessThan(
        mocks.refundPaymentTransactions.mock.invocationCallOrder[0]
      );
      // The inline refund executes the SAME frozen slices, so inline and cron
      // replay mint identical Stripe idempotency keys — AND (#1494) send a
      // byte-identical request body: the metadata is the shared
      // { bookingId, reason: "cancellation" } shape with NO refundPercentage,
      // so the cron replay (which cannot reconstruct that per-cancellation
      // value) matches this original and Stripe replays instead of rejecting
      // the reused key with idempotency_error. Asserted as an exact object.
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith({
        paymentId: "payment_1",
        amountCents: 5000,
        allocation: [{ paymentTransactionId: "ptx_1", amountCents: 5000 }],
        format: CLUB_FORMAT_TEST,
        metadata: {
          bookingId: "booking_1",
          reason: "cancellation",
        },
        idempotencyKeyPrefix: "booking_cancel_refund_booking_1",
        obligation: { scope: "cancellation", id: "booking_1" }, // #4516: the debt its slices reserve against
      });
      // Happy path closes the operation.
      expect(
        mocks.markBookingCancellationRefundRecoverySucceeded
      ).toHaveBeenCalledWith({ idempotencyKey: "booking_cancel_refund_recovery_booking_1", sentPlan: [{ paymentTransactionId: "ptx_1", amountCents: 5000 }], madeBy: [expect.objectContaining({ refundId: "re_1" })], store: CLOSE_TX });
      expect(
        mocks.markBookingCancellationRefundRecoverySucceeded.mock
          .invocationCallOrder[0]
      ).toBeGreaterThan(
        mocks.refundPaymentTransactions.mock.invocationCallOrder[0]
      );
    });

    it("simulated process death between claim commit and Stripe call: the debt already exists and nothing closes it (crash-window regression)", async () => {
      // The closest a unit test gets to a hard process kill: the Stripe call
      // never runs (rejects immediately). The invariant under test is that the
      // recovery operation was ALREADY persisted in tx1 — so a real crash at
      // this point leaves a PENDING op the cron replays — and that no code
      // path marks it SUCCEEDED or double-enqueues afterwards.
      mocks.refundPaymentTransactions.mockRejectedValueOnce(
        new Error("process died before the Stripe call")
      );

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      // The cancel claim stands (booking CANCELLED)...
      expect(result.status).toBe(200);
      expect(mocks.bookingUpdate).toHaveBeenCalledWith({
        where: { id: "booking_1" },
        data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
      });
      // ...and the debt was persisted in-tx BEFORE the refund attempt, with
      // the plan the cron will replay under the same
      // booking_cancel_refund_<bookingId> Stripe key prefix.
      expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: "booking_1",
          amountCents: 5000,
          allocationPlan: [{ paymentTransactionId: "ptx_1", amountCents: 5000 }],
          store: mocks.lastTx,
        })
      );
      expect(
        mocks.markBookingCancellationRefundRecoverySucceeded
      ).not.toHaveBeenCalled();
    });

    it("does not enqueue a recovery operation for credit refunds (ledger writes are already in-tx)", async () => {
      const credit = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "credit"
      );
      expect(credit.status).toBe(200);
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
    });

    it("does not enqueue a recovery operation for a zero-refund cancel (nothing is due)", async () => {
      mocks.calculateRefundAmount.mockReturnValueOnce({
        refundAmountCents: 0,
        refundPercentage: 0,
      });

      const zero = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );
      expect(zero.status).toBe(200);
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
    });

    it("refunds only what the ledger shows refundable when the frozen plan falls short of the policy-due amount (mirror drift)", async () => {
      // The Payment mirror says 5000c is due but the transaction ledger can
      // only cover 3000c. The plan freezes 3000c; the inline refund executes
      // exactly that; the shortfall is logged, never thrown.
      mocks.planStripeRefundAllocation.mockResolvedValueOnce({
        slices: [{ paymentTransactionId: "ptx_1", amountCents: 3000 }],
        plannedAmountCents: 3000,
        totalRefundableCents: 3000,
      });

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.enqueueBookingCancellationRefundRecovery).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 3000,
          allocationPlan: [{ paymentTransactionId: "ptx_1", amountCents: 3000 }],
        })
      );
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 3000,
          allocation: [{ paymentTransactionId: "ptx_1", amountCents: 3000 }],
        })
      );
    });

    it("enqueues nothing when the single-flight claim is lost (409 loser moves no money and records no debt)", async () => {
      mocks.txBookingFindUnique.mockResolvedValueOnce({
        id: "booking_1",
        memberId: "member_1",
        lodgeId: "lodge_1",
        status: "CANCELLED",
        finalPriceCents: 10000,
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
        payment: {
          id: "payment_1",
          bookingId: "booking_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
          changeFeeCents: 0,
          creditAppliedCents: 0,
          stripePaymentIntentId: "pi_1",
        },
      });

      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(409);
      expect(mocks.planStripeRefundAllocation).not.toHaveBeenCalled();
      expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
    });
  });

  it("does not restore credit twice when a retry loses the single-flight claim (#1160)", async () => {
    const bookingWithCredit = {
      id: "booking_credit",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: {
        id: "payment_credit",
        bookingId: "booking_credit",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 3000,
        stripePaymentIntentId: "pi_credit",
      },
    };
    // Both attempts pass the outer guard on a stale PAID read.
    mocks.bookingFindUnique.mockResolvedValue(bookingWithCredit);
    // First attempt claims (re-read PAID); the retry's re-read sees CANCELLED.
    //
    // THREE stubs for two attempts, and the middle one is #2576's: the claim
    // transaction now also reconciles the hosting review, which re-reads the booking
    // through the same `tx`. A two-value sequence handed that read the CANCELLED row
    // during the FIRST attempt, so the retry fell through to the default and
    // returned 200 — the single-flight guard looked broken when only the double's
    // call ordering had moved. The tail value covers the retry and anything after
    // it, so this no longer counts reads.
    mocks.txBookingFindUnique
      .mockResolvedValueOnce(bookingWithCredit)
      .mockResolvedValueOnce(bookingWithCredit)
      .mockResolvedValue({ ...bookingWithCredit, status: "CANCELLED" });
    // The 3000 applied credit is tiered to 1500 (#1164); restoreCreditFromBooking
    // receives that tiered amount as its 4th (override) arg.
    mocks.calculateAppliedCreditRestore.mockReturnValue({
      creditRestoredCents: 1500,
      creditRestorePercentage: 50,
    });
    mocks.restoreCreditFromBooking.mockResolvedValue(1500);

    const first = await cancelBooking(
      "booking_credit",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );
    const second = await cancelBooking(
      "booking_credit",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
    // The restore now passes the tiered override (#1164) as the 4th arg.
    expect(mocks.restoreCreditFromBooking).toHaveBeenCalledWith(
      "member_1",
      "booking_credit",
      expect.anything(),
      1500,
      undefined,
      expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
    );
    // The tiered restored amount is threaded to the cancellation email (8th arg)
    // so the member sees the policy-adjusted restore, not the full applied sum.
    expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledWith(
      { bookingId: "booking_credit", recipientMemberId: "member_1" },
      "member@example.com",
      "Alice",
      expect.anything(),
      expect.anything(),
      5000,
      CLUB_FORMAT_TEST,
      "card",
      1500,
      // The booking's lodge. This read `undefined` while the fixture carried no
      // lodgeId — which Booking.lodgeId being NOT NULL means never happens.
      "lodge_1",
      "cancellation-policy",
      5000,
      // #4097: nothing beside the card refund.
      { bankCents: 0, checkCents: 0 },
    );
  });

  it("cancels a paid booking with a 0% refund policy inside the single-flight claim (#1160)", async () => {
    // The zero-refund branch's status flip now happens in tx1; no money
    // movement remains in Phase 2.
    mocks.calculateRefundAmount.mockReturnValueOnce({
      refundAmountCents: 0,
      refundPercentage: 0,
    });

    const result = await cancelBooking(
      "booking_1",
      "member_1",
      "MEMBER",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card"
    );

    expect(result).toEqual({
      status: 200,
      data: expect.objectContaining({
        success: true,
        refundAmountCents: 0,
        refundPercentage: 0,
      }),
    });
    expect(mocks.bookingUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.bookingUpdate).toHaveBeenCalledWith({
      where: { id: "booking_1" },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
  });

  describe("#4084: an own-card refund is reported made only once Stripe has made it", () => {
    // The states the Booking Modified doors are driven through (#4070); the
    // cancel's email and confirmation take the same answer (`ownCardRefundMade`).
    // A thrown call, or (#4083, `INV-PAY-128`) a refund Stripe refused, records
    // an inline error and leaves the pre-persisted recovery operation open; the
    // cancel queues nothing new, the debt committed with the claim.
    it.each(OWN_CARD_REFUND_STATES)("$label", async ({ answer, rowOpen, inlineError, destination }) => {
      primeOwnCardRefund(mocks.refundPaymentTransactions, answer);
      const method = destination === "own" ? "card" : "card_pending";

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][5]).toBe(5000);
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe(method);
      // The result and the audit row still say "card"; only the wording follows Stripe's answer.
      expect(result).toMatchObject({
        data: { refundAmountCents: 5000, refundMethod: "card", ownCardRefund: { method, amountCents: 5000 } },
      });
      expect(result).toMatchObject({ data: { message: expect.stringContaining(method === "card" ? "processed" : "on its way") } });
      expect(mocks.logAudit).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ refundMethod: "card" }) }),
      );
      expect(mocks.recordBookingCancellationRefundRecoveryInlineError).toHaveBeenCalledTimes(inlineError ? 1 : 0);
      expect(mocks.markBookingCancellationRefundRecoverySucceeded).toHaveBeenCalledTimes(rowOpen ? 0 : 1);
      // #4145: REFUNDED only with the close that recorded the refund made; one
      // still owed is the runner's to record when its close moves the row.
      const refunded = mocks.recordBookingEvent.mock.calls.filter(([event]) => event.type === "REFUNDED");
      expect(refunded).toEqual(rowOpen ? [] : [[{ bookingId: "booking_1", type: "REFUNDED", actorMemberId: "member_1", amountCents: 5000, reason: "50% refunded to the original payment method." }]]);
    });

    it("#4145: writes no REFUNDED event when its close loses the row - the runner's close recorded it", async () => {
      mocks.markBookingCancellationRefundRecoverySucceeded.mockResolvedValueOnce({ count: 0 });
      mocks.recoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_1", status: "SUCCEEDED", attempts: 1 });

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(mocks.markBookingCancellationRefundRecoverySucceeded).toHaveBeenCalledTimes(1);
      expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "REFUNDED" }));
    });

    it("a zero plan calls neither Stripe nor recovery, and (#4097) records the whole refund, to check when nothing holds it", async () => {
      mocks.planStripeRefundAllocation.mockResolvedValueOnce({ slices: [], plannedAmountCents: 0, totalRefundableCents: 0 });

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.enqueueBookingCancellationRefundRecovery).not.toHaveBeenCalled();
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("card");
      expect(mocks.sendBookingCancelledEmail.mock.calls[0][12]).toEqual({ bankCents: 0, checkCents: 5000 });
      expect(mocks.txManualRefundTaskCreateMany).toHaveBeenCalledTimes(1);
      expect(mocks.txManualRefundTaskCreateMany).toHaveBeenCalledWith({
        data: [expect.objectContaining({ amountCents: 5000, raisedAmountCents: 5000, occurrenceKey: "cancel-card-shortfall:booking_1:check" })],
        skipDuplicates: true,
      });
      // #4516 (M4d review B): MUTATION - the part to check's R05 posts with it, for exactly its cents.
      expect(receiptDoors.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(mocks.lastTx, expect.anything(), expect.objectContaining({
        bookingId: "booking_1", taskId: "task_shortfall", amountCents: 5000, debtorRead: "booking-row" }));
      // Nothing went to the card, so nothing is recorded as refunded to it.
      expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "REFUNDED" }));
      // Nothing holds it, so no bank transfer is promised.
      expect(result).toMatchObject({
        data: {
          refundAmountCents: 5000,
          ownCardRefund: { method: "card", amountCents: 0, toCheckCents: 5000 },
          message: expect.stringContaining("The club will be in touch about the $50.00 refund."),
        },
      });
      expect(result).not.toMatchObject({ data: { message: expect.stringContaining("bank transfer") } });
    });

    describe("#4097 (`INV-PAY-129`): what the card refund plan cannot carry is recorded, split by what holds it", () => {
      const prime = (plannedAmountCents: number) =>
        mocks.planStripeRefundAllocation.mockResolvedValueOnce({
          slices: [{ paymentTransactionId: "txn_1", amountCents: plannedAmountCents }],
          plannedAmountCents,
          totalRefundableCents: plannedAmountCents,
        });
      /** The payment's captured non-card charges, as the raise reads them; every other read sees none. */
      const nonCardCharges = (headroomCents: number) =>
        mocks.txPaymentTransactionFindMany.mockImplementation(async (args: { select?: { stripePaymentIntentId?: unknown } }) =>
          args?.select?.stripePaymentIntentId
            ? [{ id: "txn_bank", source: "INTERNET_BANKING", stripePaymentIntentId: null, amountCents: headroomCents, refundedAmountCents: 0 }]
            : [],
        );

      it("a partial plan whose rest the non-card charges hold raises ONE bank task, inside the claim, and promises a bank transfer", async () => {
        prime(3000);
        nonCardCharges(2000);

        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(result.status).toBe(200);
        expect(mocks.txManualRefundTaskCreateMany).toHaveBeenCalledTimes(1);
        expect(mocks.txManualRefundTaskCreateMany).toHaveBeenCalledWith({
          data: [
            expect.objectContaining({
              bookingId: "booking_1",
              paymentId: "payment_1",
              amountCents: 2000,
              raisedAmountCents: 2000,
              kind: "CANCELLED_BOOKING_HAND_BACK",
              occurrenceKey: "cancel-card-shortfall:booking_1",
            }),
          ],
          skipDuplicates: true,
        });
        // #4516 (M4d review B): MUTATION - the bank part's R05 posts with it, for exactly its cents.
        expect(receiptDoors.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(mocks.lastTx, expect.anything(), expect.objectContaining({
          bookingId: "booking_1", taskId: "task_shortfall", amountCents: 2000, debtorRead: "booking-row" }));
        // On the claim's own transaction client, so it commits with the CANCELLED flip.
        expect(mocks.txManualRefundTaskCreateMany.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.refundPaymentTransactions.mock.invocationCallOrder[0],
        );
        // The card's own refund is what the plan carries, and its event says it is a part.
        expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 3000 }));
        expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("payment_1", 3000, expect.objectContaining({ refundMethod: "card" }));
        expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
          expect.objectContaining({ type: "REFUNDED", amountCents: 3000, reason: "$30.00 of the 50% refund ($50.00) refunded to the original payment method." }),
        );
        // Frozen on the CANCELLED event for the booking page.
        expect(mocks.txBookingEventCreate).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ snapshot: expect.objectContaining({ cardShortfall: { cardCents: 3000, bankCents: 2000, checkCents: 0 } }) }) }),
        );
        const emailCall = mocks.sendBookingCancelledEmail.mock.calls[0];
        expect(emailCall[5]).toBe(5000);
        expect(emailCall[7]).toBe("card");
        expect(emailCall[11]).toBe(5000);
        expect(emailCall[12]).toEqual({ bankCents: 2000, checkCents: 0 });
        expect(result).toMatchObject({
          data: {
            refundAmountCents: 5000,
            ownCardRefund: { method: "card", amountCents: 3000, byHandCents: 2000 },
            message:
              "Booking cancelled. 50% refund of $50.00: A refund of $30.00 has been processed to your original payment method, and the club will refund the remaining $20.00 to you by bank transfer.",
          },
        });
        expect(mocks.logAudit).toHaveBeenCalledWith(
          expect.objectContaining({
            metadata: expect.objectContaining({ cardRefundCents: 3000, bankCents: 2000, checkCents: 0, shortfallTaskIds: ["task_shortfall"] }),
          }),
        );
      });

      it("splits the rest: what the non-card charges hold by bank transfer, the remainder to check", async () => {
        prime(3000);
        nonCardCharges(500);

        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        const calls = mocks.txManualRefundTaskCreateMany.mock.calls as unknown as Array<[{ data: Array<{ occurrenceKey: string; amountCents: number }> }]>;
        const raised = calls.map(([{ data }]) => [data[0]!.occurrenceKey, data[0]!.amountCents]);
        expect(raised).toEqual([
          ["cancel-card-shortfall:booking_1", 500],
          ["cancel-card-shortfall:booking_1:check", 1500],
        ]);
        expect(result).toMatchObject({
          data: {
            ownCardRefund: { amountCents: 3000, byHandCents: 500, toCheckCents: 1500 },
            message: expect.stringContaining(
              "A refund of $30.00 has been processed to your original payment method; the club will refund $5.00 to you by bank transfer and will be in touch about the remaining $15.00.",
            ),
          },
        });
      });

      it("alerts the officers once, straight after the claim commits, and says when the member was not emailed", async () => {
        prime(3000);

        await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledTimes(1);
        expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledWith(
          expect.objectContaining({ bookingId: "booking_1", refundAmountCents: 2000, situation: "card-refund-shortfall" }),
          CLUB_FORMAT_TEST,
        );
        expect(mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0].reason).toContain("$20.00 to check before paying");
        expect(mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0].reason).toContain("The member is being sent a cancellation email");
        expect(mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0].reason).toContain("may still be going through");
        // Before the promo cleanup, the first thing after the commit.
        expect(mocks.sendAdminManualRefundTaskAlert.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.refundPaymentTransactions.mock.invocationCallOrder[0],
        );
      });

      it("an officer cancelling on the member's behalf reads the member's card in the result", async () => {
        prime(3000);
        nonCardCharges(2000);

        const result = await cancelBooking("booking_1", "officer_1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(result).toMatchObject({
          data: { message: expect.stringContaining("processed to the member's original payment method, and the club will refund the remaining $20.00 to the member by bank transfer.") },
        });
      });

      it("a re-driven cancel loses the claim and raises and alerts nothing more", async () => {
        prime(3000);
        await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");
        mocks.txBookingFindUnique.mockResolvedValue({ ...(await mocks.txBookingFindUnique.mock.results[0].value), status: "CANCELLED" });

        const replay = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(replay.status).not.toBe(200);
        expect(mocks.txManualRefundTaskCreateMany).toHaveBeenCalledTimes(1);
        expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledTimes(1);
      });

      it("MUTATION: raises nothing off the card branch - a hand-settled payment's cancel raises only its own hand-back", async () => {
        const base = (await mocks.txBookingFindUnique()) as { payment: Record<string, unknown> };
        const manual = { ...base, payment: { ...base.payment, manuallyMarkedPaidAt: new Date("2026-06-01T00:00:00.000Z") } };
        mocks.bookingFindUnique.mockResolvedValue(manual);
        mocks.txBookingFindUnique.mockResolvedValue(manual);
        mocks.txManualRefundTaskCreate.mockResolvedValue({ id: "task_cash" });
        prime(0);

        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(result).toMatchObject({ status: 200, data: { refundMethod: "manual" } });
        expect(mocks.txManualRefundTaskCreate).toHaveBeenCalledTimes(1);
        expect(mocks.txManualRefundTaskCreateMany).not.toHaveBeenCalled();
        // #4516 (M4d review B): MUTATION - the cash hand-back's R05 posts beside its task, on the claim's client, once.
        expect(receiptDoors.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(mocks.lastTx, expect.anything(), expect.objectContaining({
          bookingId: "booking_1", taskId: "task_cash", amountCents: mocks.txManualRefundTaskCreate.mock.calls[0][0].data.amountCents, debtorRead: "booking-row" }));
        expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledTimes(1);
        expect(mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0].situation).toBeUndefined();
      });

      it("#3949 (owner decision, 22 Oct 2026): a joiner's own cancel of a place the organiser paid for by internet banking raises the organiser's hand-back, emails the organiser wording and alerts with it", async () => {
        const base = (await mocks.txBookingFindUnique()) as { payment: Record<string, unknown> };
        const child = { ...base, organiserSettled: true, parentBookingId: "organiser_booking", payment: { ...base.payment, source: "INTERNET_BANKING", manuallyMarkedPaidAt: null } };
        mocks.bookingFindUnique.mockResolvedValue(child);
        mocks.txBookingFindUnique.mockResolvedValue(child);
        mocks.txManualRefundTaskCreate.mockResolvedValue({ id: "task_organiser" });
        prime(0);

        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit");

        expect(result).toMatchObject({ status: 200, data: { refundMethod: "manual", organiserRefund: { method: "organiser_by_hand" } } });
        const reason = mocks.txManualRefundTaskCreate.mock.calls[0][0].data.reason as string;
        expect(reason).toContain("the group organiser (Olive Organiser) paid for it by internet banking");
        expect(reason).toContain("to the group organiser by bank transfer");
        expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("organiser_by_hand");
        expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledTimes(1);
        const alert = mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0] as { situation: string; memberName: string; reason: string };
        expect(alert.situation).toBe("joiner-cancel-organiser");
        // Review round 4: the Organiser row names the organiser, as #4042's alert does; the reason names the joiner;
        // officer-facing words cite no issue numbers.
        expect(alert.memberName).toBe("Olive Organiser");
        expect(alert.reason).toMatch(/cancelled their own place in the group/);
        for (const words of [reason, alert.reason]) expect(words).not.toMatch(/#\d/);
      });

      describe("ALP-1161 (`INV-PAY-044`): a booking an organisation owns", () => {
        const primeOrganisation = async (payment: Record<string, unknown>) => {
          const base = (await mocks.txBookingFindUnique()) as { payment: Record<string, unknown> };
          const owned = { ...base, memberId: null, member: null, organisationId: "org_1", organisation: { id: "org_1", name: "Hill School", email: "office@hill.example" }, payment: { ...base.payment, ...payment } };
          mocks.bookingFindUnique.mockResolvedValue(owned);
          mocks.txBookingFindUnique.mockResolvedValue(owned);
        };

        it.each(["card", "credit"] as const)("MUTATION: its bank transfer is handed back by hand and names it, with %s asked for", async (method) => {
          await primeOrganisation({ source: "INTERNET_BANKING", manuallyMarkedPaidAt: null });
          mocks.txManualRefundTaskCreate.mockResolvedValue({ id: "task_org" });

          const result = await cancelBooking("booking_1", "officer_1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, method);

          expect(result).toMatchObject({ status: 200, data: { refundMethod: "manual", message: expect.stringContaining("to pay back to the organisation (Hill School) by bank transfer") } });
          expect(mocks.txManualRefundTaskCreate).toHaveBeenCalledTimes(1);
          const raised = mocks.txManualRefundTaskCreate.mock.calls[0][0].data as { reason: string; amountCents: number };
          expect(receiptDoors.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(mocks.lastTx, expect.anything(), expect.objectContaining({ taskId: "task_org", amountCents: raised.amountCents }));
          expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
          expect(mocks.sendAdminManualRefundTaskAlert).toHaveBeenCalledTimes(1);
          const alert = mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0] as { situation: string; memberName: string; reason: string };
          expect(alert).toMatchObject({ situation: "organisation-cancellation", memberName: "Hill School" });
          const audit = mocks.logAudit.mock.calls.map(([row]) => row as { details?: string; metadata?: { refundTo?: string } }).find((row) => row.metadata?.refundTo === "organisation");
          for (const words of [raised.reason, alert.reason, audit?.details ?? ""]) {
            expect(words).toMatch(/the organisation( that owns it)? \(Hill School\)/);
            expect(words).not.toMatch(/\bcash\b|#\d|ALP-/);
          }
        });

        it("MUTATION: a bank transfer with a disputed card charge beside it is the treasurer's to check, not the organisation's to be paid", async () => {
          await primeOrganisation({ source: "INTERNET_BANKING", manuallyMarkedPaidAt: null });
          mocks.txManualRefundTaskCreate.mockResolvedValue({ id: "task_org" });
          const undisputed = disputeHold.now;
          disputeHold.now = { cents: 2000, disputes: [{ stripeDisputeId: "dp_1", status: "needs_response" }] };
          try {
            const result = await cancelBooking("booking_1", "officer_1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "card");
            expect(result).toMatchObject({ status: 200, data: { refundMethod: "manual", message: expect.stringContaining("The organisation's card payment for this booking is disputed") } });
          } finally {
            disputeHold.now = undisputed;
          }

          expect(mocks.sendAdminManualRefundTaskAlert.mock.calls[0][0]).toMatchObject({ situation: "disputed-card-cancellation" });
          expect((mocks.txManualRefundTaskCreate.mock.calls[0][0].data as { reason: string }).reason).toContain("dp_1");
          const audit = mocks.logAudit.mock.calls.map(([row]) => row as { metadata?: Record<string, unknown> }).find((row) => row.metadata?.stripeDisputeIds);
          expect(audit?.metadata).not.toHaveProperty("refundTo");
        });

        it("MUTATION: its card payment goes back to that card with credit asked for, and a part the card cannot take names the organisation", async () => {
          await primeOrganisation({});
          prime(3000);
          nonCardCharges(2000);

          const result = await cancelBooking("booking_1", "officer_1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, "credit");

          expect(result).toMatchObject({
            status: 200,
            data: { refundMethod: "card", message: expect.stringContaining("processed to the organisation's original payment method, and the club will refund the remaining $20.00 to the organisation by bank transfer.") },
          });
          expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 3000 }));
          expect(mocks.txManualRefundTaskCreate).not.toHaveBeenCalled();
        });
      });

      it("a refund the plan carries in full raises no task and no alert", async () => {
        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(result).toMatchObject({ data: { ownCardRefund: { method: "card", amountCents: 5000 } } });
        expect(result).not.toMatchObject({ data: { ownCardRefund: { byHandCents: expect.anything() } } });
        expect(mocks.txManualRefundTaskCreateMany).not.toHaveBeenCalled();
        expect(mocks.sendAdminManualRefundTaskAlert).not.toHaveBeenCalled();
        expect(mocks.sendBookingCancelledEmail.mock.calls[0][12]).toEqual({ bankCents: 0, checkCents: 0 });
        expect(mocks.recordBookingEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "REFUNDED", reason: "50% refunded to the original payment method." }));
      });

      it("a partial plan whose card refund threw is on its way, beside the remainder", async () => {
        prime(3000);
        nonCardCharges(2000);
        mocks.refundPaymentTransactions.mockRejectedValueOnce(new Error("Stripe unavailable"));

        const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("card_pending");
        expect(result).toMatchObject({
          data: {
            ownCardRefund: { method: "card_pending", amountCents: 3000, byHandCents: 2000 },
            message: expect.stringContaining("A refund of $30.00 is on its way to your original payment method, and the club will refund the remaining $20.00"),
          },
        });
      });
    });

    it("a partial refund that threw is on its way, not processed", async () => {
      mocks.refundPaymentTransactions.mockRejectedValueOnce(new mocks.PartialRefundError(4000));

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(mocks.sendBookingCancelledEmail.mock.calls[0][7]).toBe("card_pending");
      expect(result).toMatchObject({ data: { ownCardRefund: { method: "card_pending", amountCents: 5000 } } });
    });
  });

  describe("the cancellation's ledger lines post inside the claim (#3611)", () => {
    it("posts what the policy keeps: the unrefunded tier share of the paid slice", async () => {
      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(200);
      expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledTimes(1);
      expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith({
        store: mocks.lastTx,
        // #4627: the context resolved before the claim's transaction.
        journal: expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
        bookingId: "booking_1",
        lodgeId: "lodge_1",
        keptCents: 10000 - 5000,
        policyKeptCents: 10000 - 5000,
        site: "booking-cancel:paid",
      });
      // After the claim's flip, in the same transaction.
      expect(mocks.bookingUpdate.mock.invocationCallOrder[0]).toBeLessThan(
        cancellationLedger.postCancellationLedgerLines.mock.invocationCallOrder[0]!,
      );
    });

    it("adds the part of the applied credit the tier did not restore", async () => {
      const withCredit = {
        ...(await mocks.txBookingFindUnique()),
        payment: { ...(await mocks.txBookingFindUnique()).payment, creditAppliedCents: 2000 },
      };
      mocks.bookingFindUnique.mockResolvedValue(withCredit);
      mocks.txBookingFindUnique.mockResolvedValue(withCredit);
      mocks.calculateAppliedCreditRestore.mockReturnValue({ creditRestoredCents: 1000, creditRestorePercentage: 50 });
      mocks.restoreCreditFromBooking.mockResolvedValue(1000);
      appliedCredit.deriveBookingAppliedCreditCents.mockResolvedValueOnce(2000);

      await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith(
        expect.objectContaining({ keptCents: 10000 - 5000 + (2000 - 1000), site: "booking-cancel:paid" }),
      );
    });

    it("follows the restore actually made where it differs from the prediction, and says so", async () => {
      const withCredit = {
        ...(await mocks.txBookingFindUnique()),
        payment: { ...(await mocks.txBookingFindUnique()).payment, creditAppliedCents: 2000 },
      };
      mocks.bookingFindUnique.mockResolvedValue(withCredit);
      mocks.txBookingFindUnique.mockResolvedValue(withCredit);
      mocks.calculateAppliedCreditRestore.mockReturnValue({ creditRestoredCents: 1000, creditRestorePercentage: 50 });
      // The restore wrote nothing (a replayed restore returns 0).
      mocks.restoreCreditFromBooking.mockResolvedValue(0);
      appliedCredit.deriveBookingAppliedCreditCents.mockResolvedValueOnce(2000);

      await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith(
        expect.objectContaining({ keptCents: 10000 - 5000 + 2000, site: "booking-cancel:paid" }),
      );
    });

    it("D1: applied rows the mirror does not count are kept beyond the policy — warned, passed to the post, and frozen", async () => {
      const logger = (await import("@/lib/logger")).default;
      appliedCredit.deriveBookingAppliedCreditCents.mockResolvedValueOnce(3000);

      await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith(
        expect.objectContaining({ keptCents: 5000 + 3000, policyKeptCents: 5000 }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ledgerKeptCents: 8000, policyKeptCents: 5000, paidAboveRefundableCents: 0, appliedCreditBeyondMirrorCents: 3000 }),
        expect.stringContaining("beyond what its policy keeps"),
      );
      const snapshot = mocks.txBookingEventCreate.mock.calls.find((call) => call[0].data.type === "CANCELLED")?.[0].data.snapshot;
      expect(snapshot.ledger).toEqual({ keptCents: 8000, policyKeptCents: 5000, keptBeyondPolicyCents: 3000, appliedCreditCents: 3000, creditRestoredCents: 0, appliedCreditBaseCents: 0 });
      // The member's narrative figure is untouched.
      expect(snapshot.retainedAmountCents).toBe(5000);
    });

    it("posts nothing when the single-flight claim is lost", async () => {
      mocks.txBookingFindUnique.mockResolvedValueOnce({
        ...(await mocks.bookingFindUnique()),
        status: "CANCELLED",
      });

      const result = await cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

      expect(result.status).toBe(409);
      expect(cancellationLedger.postCancellationLedgerLines).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // #3639 (`INV-PAY-106`): the CANCELLED event's policy snapshot is the decision
  // record the Stripe webhook reads before it refunds a late notice, and on a
  // 0%-tier cancel it is the only one. It is written INSIDE the claim, so it
  // commits with the CANCELLED flip: no notice can find the booking cancelled
  // and the decision missing.
  // -------------------------------------------------------------------------
  describe("the CANCELLED event commits with the claim (#3639)", () => {
    function cancelledEventWrites() {
      return mocks.txBookingEventCreate.mock.calls.filter(
        (call) => call[0]?.data?.type === "CANCELLED"
      );
    }

    function expectNoPostCommitCancelledEvent() {
      expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "CANCELLED" })
      );
    }

    it("writes the 0%-tier snapshot inside the claim, after the flip, with the content the post-commit write used", async () => {
      mocks.calculateRefundAmount.mockReturnValueOnce({
        refundAmountCents: 0,
        refundPercentage: 0,
      });

      await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(cancelledEventWrites()).toHaveLength(1);
      expect(mocks.txBookingEventCreate).toHaveBeenCalledWith({
        data: {
          bookingId: "booking_1",
          type: "CANCELLED",
          actorMemberId: "member_1",
          amountCents: 10000,
          reason: null,
          snapshot: {
            policySummary:
              "Cancelled 30 day(s) before check-in: no refund was due under the policy in effect at the time.",
            refundMethod: "card",
            refundPercentage: 0,
            paidAmountCents: 10000,
            settledAmountCents: 0,
            retainedAmountCents: 10000,
            changeFeeCents: 0,
            // #3611: what the ledger was told the club keeps, frozen with the decision.
            ledger: { keptCents: 10000, policyKeptCents: 10000, keptBeyondPolicyCents: 0, appliedCreditCents: 0, creditRestoredCents: 0, appliedCreditBaseCents: 0 },
            // #3835: what the tier ran on, and the reviews settled before it.
            tierRefundMethod: "card",
            refundableBaseCents: 10000,
            completedReviewTaskIds: [],
          },
        },
      });
      // Same transaction as the claim, and after the CANCELLED flip in it.
      expect(
        mocks.bookingUpdate.mock.invocationCallOrder[0]
      ).toBeLessThan(mocks.txBookingEventCreate.mock.invocationCallOrder[0]);
      expectNoPostCommitCancelledEvent();
    });

    it("writes the card-refund snapshot inside the claim, before any Stripe call", async () => {
      await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(cancelledEventWrites()).toHaveLength(1);
      expect(cancelledEventWrites()[0][0].data.snapshot).toEqual({
        policySummary:
          "Cancelled 30 day(s) before check-in: 50% card refund under the policy in effect at the time.",
        refundMethod: "card",
        refundPercentage: 50,
        paidAmountCents: 10000,
        settledAmountCents: 5000,
        retainedAmountCents: 5000,
        changeFeeCents: 0,
        ledger: { keptCents: 5000, policyKeptCents: 5000, keptBeyondPolicyCents: 0, appliedCreditCents: 0, creditRestoredCents: 0, appliedCreditBaseCents: 0 },
        tierRefundMethod: "card",
        refundableBaseCents: 10000,
        completedReviewTaskIds: [],
      });
      expect(
        mocks.txBookingEventCreate.mock.invocationCallOrder[0]
      ).toBeLessThan(mocks.refundPaymentTransactions.mock.invocationCallOrder[0]);
      expectNoPostCommitCancelledEvent();
      // The REFUNDED event still follows the money, after commit.
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "REFUNDED" })
      );
    });

    it("writes the credit-refund snapshot inside the claim", async () => {
      await cancelBooking(
        "booking_1",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "credit"
      );

      expect(cancelledEventWrites()).toHaveLength(1);
      expect(cancelledEventWrites()[0][0].data.snapshot).toEqual(
        expect.objectContaining({
          policySummary:
            "Cancelled 30 day(s) before check-in: 50% credit refund under the policy in effect at the time.",
          refundMethod: "credit",
          settledAmountCents: 5000,
          retainedAmountCents: 5000,
          // #3835: the CREDIT tier is what this cancel ran on.
          tierRefundMethod: "credit",
        })
      );
      expectNoPostCommitCancelledEvent();
    });

    it("rolls the cancellation back when the event cannot be written, rather than committing a cancel with no record of its decision", async () => {
      mocks.calculateRefundAmount.mockReturnValueOnce({
        refundAmountCents: 0,
        refundPercentage: 0,
      });
      mocks.txBookingEventCreate.mockRejectedValueOnce(
        new Error("could not write booking event")
      );

      await expect(
        cancelBooking(
          "booking_1",
          "member_1",
          "MEMBER",
          "127.0.0.1",
          CLUB_FORMAT_TEST,
          "card"
        )
      ).rejects.toThrow("could not write booking event");

      // Nothing after the claim ran: no refund, no audit of a cancellation.
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.logAudit).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: "booking.cancel" })
      );
    });
  });

  // -------------------------------------------------------------------------
  // Authorization widening + refund parity (issue #1313, owner-approved option
  // A2). A Booking Officer (bookings:edit) may cancel a booking they do not own
  // with the SAME authority as a Full Admin. `hasBookingsEditAccess` widens ONLY
  // the authorization gate; the refund plan keys off booking state + policy
  // tier, never the actor role, so an officer cancel and a Full-Admin cancel are
  // byte-identical in money, Stripe path, email, and audit (only the actor id
  // differs). These inherit the outer beforeEach (a PAID booking owned by
  // "member_1" with a fixed 50% / 5000c card refund plan).
  // -------------------------------------------------------------------------
  describe("authorization widening + refund parity (issue #1313 option A2)", () => {
    it("lets a non-owner Booking Officer (bookings:edit) cancel and refund exactly as the owner does", async () => {
      const result = await cancelBooking(
        "booking_1",
        "officer-1", // NOT the owner (member_1)
        "USER", // an officer keeps their honest legacy authorization role
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { hasBookingsEditAccess: true }
      );

      expect(result).toMatchObject({
        status: 200,
        data: expect.objectContaining({
          success: true,
          refundAmountCents: 5000,
          refundMethod: "card",
        }),
      });
      // Refund lands on the OWNER's original payment (payment_1), actor-independent.
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "payment_1", amountCents: 5000 })
      );
    });

    it("forbids a non-owner actor without bookings:edit (a plain member AND a read-only admin both resolve to role USER + flag false)", async () => {
      const result = await cancelBooking(
        "booking_1",
        "intruder-1",
        "USER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
        // No hasBookingsEditAccess: the member-facing route passes `false` for a
        // plain member and for a read-only admin (bookings:view, not :edit).
      );

      expect(result).toEqual({ status: 403, error: "Forbidden" });
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
      expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
    });

    it("leaves the booking owner's cancel path unchanged", async () => {
      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "USER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );
      expect(result.status).toBe(200);
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "payment_1", amountCents: 5000 })
      );
    });

    it("leaves the Full-Admin (role ADMIN) cancel path unchanged", async () => {
      const result = await cancelBooking(
        "booking_1",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );
      expect(result.status).toBe(200);
    });

    it("produces byte-identical refund, cancellation email, and audit for an officer cancel vs a Full-Admin cancel (only the actor id differs)", async () => {
      const officer = await cancelBooking(
        "booking_1",
        "officer-1",
        "USER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { hasBookingsEditAccess: true }
      );
      const admin = await cancelBooking(
        "booking_1",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      // Same money outcome (the whole success payload matches).
      expect(officer.status).toBe(200);
      expect(admin.status).toBe(200);
      if (officer.status !== 200 || admin.status !== 200) {
        throw new Error("expected both cancels to succeed");
      }
      expect(officer.data).toEqual(admin.data);
      expect(officer.data.refundAmountCents).toBe(5000);

      // Same Stripe refund: same amount, same destination payment (payment_1).
      const refundCalls = mocks.refundPaymentTransactions.mock.calls;
      expect(refundCalls).toHaveLength(2);
      expect(refundCalls[0][0]).toMatchObject({
        paymentId: "payment_1",
        amountCents: 5000,
      });
      expect(refundCalls[1][0]).toMatchObject({
        paymentId: "payment_1",
        amountCents: 5000,
      });

      // Same cancellation email to the OWNER — identical args for both actors.
      const emailCalls = mocks.sendBookingCancelledEmail.mock.calls;
      expect(emailCalls).toHaveLength(2);
      expect(emailCalls[0]).toEqual(emailCalls[1]);
      expect(emailCalls[0][1]).toBe("member@example.com");
      expect(emailCalls[0][5]).toBe(5000);

      // Same audit — identical details + settlement metadata + subjectMemberId
      // (the booking owner); ONLY the actor `memberId` differs.
      const auditCalls = mocks.logAudit.mock.calls
        .map((call) => call[0])
        .filter((entry) => entry?.action === "booking.cancel");
      expect(auditCalls).toHaveLength(2);
      const [officerAudit, adminAudit] = auditCalls;
      expect(officerAudit.memberId).toBe("officer-1");
      expect(adminAudit.memberId).toBe("admin-1");
      expect(officerAudit.subjectMemberId).toBe("member_1");
      expect(adminAudit.subjectMemberId).toBe("member_1");
      expect(officerAudit.details).toEqual(adminAudit.details);
      expect(officerAudit.metadata).toEqual(adminAudit.metadata);
    });
  });

  // ── #1705: per-cancel member-email choice (#1696 semantics) ─────────────
  describe("per-cancel member-email choice (issue #1705)", () => {
    function cancelAuditEntry() {
      return mocks.logAudit.mock.calls
        .map((call) => call[0])
        .find((entry) => entry?.action === "booking.cancel");
    }

    it("suppresses the cancellation email, audits the choice, and still refunds when a Full Admin passes notifyMember: false", async () => {
      const result = await cancelBooking(
        "booking_1",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { notifyMember: false }
      );

      expect(result.status).toBe(200);
      // The money outcome is independent of the email choice.
      expect(mocks.refundPaymentTransactions).toHaveBeenCalledWith(
        expect.objectContaining({ paymentId: "payment_1", amountCents: 5000 })
      );
      expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
      const audit = cancelAuditEntry();
      expect(audit).toBeDefined();
      expect(audit.metadata.notifyMember).toBe(false);
    });

    it("emails the member by default when an admin omits the flag (absent = notify, nothing extra recorded)", async () => {
      const result = await cancelBooking(
        "booking_1",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      expect(cancelAuditEntry()!.metadata).not.toHaveProperty("notifyMember");
    });

    it("honours the choice for a Booking Officer (bookings:edit) exactly as for a Full Admin", async () => {
      const result = await cancelBooking(
        "booking_1",
        "officer-1",
        "USER", // the officer keeps their honest legacy role (#1313 A2)
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { hasBookingsEditAccess: true, notifyMember: false }
      );

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
      expect(cancelAuditEntry()!.metadata.notifyMember).toBe(false);
    });

    it("forces notify for the booking owner — a member can never suppress their own confirmation (defence in depth behind the route 403)", async () => {
      const result = await cancelBooking(
        "booking_1",
        "member_1",
        "USER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { notifyMember: false }
      );

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
      expect(cancelAuditEntry()!.metadata).not.toHaveProperty("notifyMember");
    });

    it("suppresses the email on the account-credit settlement branch too", async () => {
      const result = await cancelBooking(
        "booking_1",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "credit",
        { notifyMember: false }
      );

      expect(result.status).toBe(200);
      // The credit still lands; only the member-facing email is skipped.
      expect(mocks.createCancellationCredit).toHaveBeenCalled();
      expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
      expect(cancelAuditEntry()!.metadata.notifyMember).toBe(false);
    });

    it("suppresses the email on a PENDING (no-payment) admin cancel", async () => {
      const today = getTodayDateOnly(CLUB_ZONE);
      const pendingBooking = {
        id: "booking_pending",
        memberId: "member_1",
        lodgeId: "lodge_1",
        status: "PENDING",
        finalPriceCents: 10000,
        checkIn: addDaysDateOnly(today, 30),
        checkOut: addDaysDateOnly(today, 32),
        member: {
          id: "member_1",
          email: "member@example.com",
          firstName: "Alice",
        },
        payment: null,
      };
      mocks.bookingFindUnique.mockResolvedValue(pendingBooking);
      mocks.txBookingFindUnique.mockResolvedValue(pendingBooking);

      const result = await cancelBooking(
        "booking_pending",
        "admin-1",
        "ADMIN",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { notifyMember: false }
      );

      expect(result.status).toBe(200);
      expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
      expect(cancelAuditEntry()!.metadata.notifyMember).toBe(false);
    });
  });

  // ── #1547: credit restore on never-captured / PENDING / no-payment cancels ──
  describe("#1547 credit lifecycle", () => {
    function neverCapturedBooking(
      overrides: Record<string, unknown> = {},
      paymentOverrides: Record<string, unknown> = {}
    ) {
      return {
        id: "bk_nc",
        memberId: "member_1",
        lodgeId: "lodge_1",
        status: "PAYMENT_PENDING",
        finalPriceCents: 8000,
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        member: {
          id: "member_1",
          email: "member@example.com",
          firstName: "Alice",
        },
        payment: {
          id: "payment_nc",
          bookingId: "bk_nc",
          amountCents: 8000,
          refundedAmountCents: 0,
          status: "PROCESSING",
          source: "STRIPE",
          changeFeeCents: 0,
          creditAppliedCents: 2000,
          stripePaymentIntentId: "pi_nc",
          xeroInvoiceId: null,
          additionalPaymentStatus: null,
          ...paymentOverrides,
        },
        ...overrides,
      };
    }

    function expectSuccess(result: Awaited<ReturnType<typeof cancelBooking>>) {
      if (result.status !== 200) {
        throw new Error(`expected 200, got ${result.status}`);
      }
      return result.data;
    }

    it("restores applied credit at 100% (no override) inside the claim on the owner's never-captured PAYMENT_PENDING scenario", async () => {
      const booking = neverCapturedBooking();
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      const data = expectSuccess(result);
      // Restore ran exactly once, inside the claim tx, with NO override. #5204:
      // no invoice, so no clearing note of its own for an overpayment return to lean on.
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledWith(
        "member_1",
        "bk_nc",
        mocks.lastTx,
        undefined,
        { callerClearsInvoice: false },
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
      // Booking flipped + payment flattened inside the claim.
      expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
        where: {
          id: "bk_nc",
          status: { in: ["PAYMENT_PENDING", "CONFIRMED", "PAID"] },
        },
        data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
      });
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "payment_nc" },
        data: { status: "FAILED" },
      });
      // Response, audit metadata, event reason, and email all carry the amount.
      expect(data.creditRestoredCents).toBe(2000);
      const auditCall = mocks.logAudit.mock.calls.find(
        (call) => call[0]?.action === "booking.cancel"
      );
      expect(auditCall?.[0].metadata.creditRestoredCents).toBe(2000);
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "CANCELLED",
          reason: expect.stringContaining(
            "$20.00 of applied account credit was returned."
          ),
        })
      );
      const emailCall = mocks.sendBookingCancelledEmail.mock.calls[0];
      expect(emailCall[7]).toBe("card");
      expect(emailCall[8]).toBe(2000);
    });

    it("returns 409 and restores nothing when the under-lock re-read finds the booking already CANCELLED", async () => {
      mocks.bookingFindUnique.mockResolvedValueOnce(neverCapturedBooking());
      mocks.txBookingFindUnique.mockResolvedValueOnce({
        ...neverCapturedBooking(),
        status: "CANCELLED",
      });
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(409);
      expect(mocks.restoreCreditFromBooking).not.toHaveBeenCalled();
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
    });

    it("returns 409 and does NOT flatten the payment when a capture won the race under the lock", async () => {
      // Outer read: never-captured -> no-refund branch. Under lock: the capture
      // landed (SUCCEEDED), so paymentEligibleForPaidCancelPath is true and the
      // claim refuses; the retry routes into the paid path (never flattened).
      mocks.bookingFindUnique.mockResolvedValueOnce(neverCapturedBooking());
      mocks.txBookingFindUnique.mockResolvedValueOnce(
        neverCapturedBooking({}, { status: "SUCCEEDED" })
      );
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(409);
      // #4316 review round 4: told a payment was just recorded, not that the
      // booking is being cancelled by someone else.
      expect(result).toMatchObject({ error: CANCEL_PAYMENT_JUST_RECORDED_MESSAGE });
      expect(mocks.restoreCreditFromBooking).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    });

    // #4316 review round 4 (F1): a lost claim on a NEVER-captured payment - the
    // shape whose won claim flips the payment FAILED - writes no FAILED flip.
    function lostNeverCapturedClaim(claimCount: number) {
      const booking = neverCapturedBooking({}, { status: "PENDING" });
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);
      mocks.paymentTransactionFindFirst.mockResolvedValue(null);
      mocks.bookingUpdateMany.mockResolvedValueOnce({ count: claimCount });
      return cancelBooking("bk_nc", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");
    }

    it("CONTROL: a won claim on a never-captured payment flips it FAILED (#4316 F1)", async () => {
      const result = await lostNeverCapturedClaim(1);

      expect(result.status).toBe(200);
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({ where: { id: "payment_nc" }, data: { status: "FAILED" } });
    });

    it("a lost claim on a never-captured payment writes no FAILED flip (#4316 F1)", async () => {
      const result = await lostNeverCapturedClaim(0);

      expect(result).toMatchObject({ status: 409, error: "This booking is already being cancelled or has been cancelled" });
      expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ data: { status: "FAILED" } }));
    });

    const pendingBooking = () => ({
      id: "bk_pending",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PENDING",
      finalPriceCents: 5000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: {
        id: "member_1",
        email: "member@example.com",
        firstName: "Alice",
      },
      payment: null,
    });

    it("restores applied credit once inside the claim on a PENDING cancel (winner)", async () => {
      const pending = pendingBooking();
      mocks.bookingFindUnique.mockResolvedValueOnce(pending);
      mocks.txBookingFindUnique.mockResolvedValueOnce(pending);
      mocks.restoreCreditFromBooking.mockResolvedValue(0);

      const result = await cancelBooking(
        "bk_pending",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST
      );

      expect(result.status).toBe(200);
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledWith(
        "member_1",
        "bk_pending",
        mocks.lastTx,
        undefined,
        undefined,
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
    });

    it("409s on a PENDING cancel with NO side effects when a capture wins the lock (loser)", async () => {
      // A capture paid the PENDING booking (markBookingPaymentSucceeded) before
      // the lock -> under-lock status PAID -> 409, no clobber.
      mocks.bookingFindUnique.mockResolvedValueOnce(pendingBooking());
      mocks.txBookingFindUnique.mockResolvedValueOnce({
        ...pendingBooking(),
        status: "PAID",
      });

      const result = await cancelBooking(
        "bk_pending",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST
      );

      expect(result.status).toBe(409);
      expect(mocks.restoreCreditFromBooking).not.toHaveBeenCalled();
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.revokePaymentLinksForBooking).not.toHaveBeenCalled();
    });

    it("still restores credit (100%) but does NOT flatten a fully-REFUNDED captured payment, and enqueues no clearing note", async () => {
      const booking = neverCapturedBooking(
        { finalPriceCents: 7000 },
        {
          amountCents: 10000,
          refundedAmountCents: 10000,
          status: "REFUNDED",
          source: "STRIPE",
          xeroInvoiceId: "inv_fr2",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      // Capture evidence is the STRIPE refund mirror; leave the ledger empty.
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      // Restore still ran at 100% (no override), but the captured payment's
      // status is preserved and no invoice-clearing note is queued. #3809: no
      // edit of this booking ran through the give-back, so it keeps main's
      // full restore (owner decision of 4 Oct 2026: never short).
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
      // #5204: and with no clearing note, an overpayment return clears what it reopens.
      expect(mocks.restoreCreditFromBooking.mock.calls[0]!.slice(3)).toEqual([
        undefined,
        { callerClearsInvoice: false },
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      ]);
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).not.toHaveBeenCalled();
    });

    it("MUTATION #3809 (F2): tiers the credit of a fully-REFUNDED captured payment reduced through the give-back, without flattening it", async () => {
      mocks.txBookingModificationFindFirst.mockResolvedValueOnce({ id: "mod_give_back" });
      const booking = neverCapturedBooking(
        { finalPriceCents: 7000 },
        {
          amountCents: 10000,
          refundedAmountCents: 10000,
          status: "REFUNDED",
          source: "STRIPE",
          xeroInvoiceId: "inv_fr2",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      // Capture evidence is the STRIPE refund mirror; leave the ledger empty.
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      // #3809 (F2): money was captured, so the credit is tiered as the paid
      // path tiers it - the override is the tier's figure - while the captured
      // payment's status is preserved and no invoice-clearing note is queued.
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
      expect(mocks.restoreCreditFromBooking.mock.calls[0]![3]).toEqual(expect.any(Number));
      expect(mocks.restoreCreditFromBooking.mock.calls[0]![4]).toEqual({ callerClearsInvoice: false });
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).not.toHaveBeenCalled();
    });

    it("bills the FULL invoice price on the clearing note (never reduced by creditAppliedCents), less only Xero-linked applied allocations", async () => {
      // Case A: no Xero-linked applied rows -> clearing = finalPrice + changeFee,
      // NOT reduced by the applied credit mirror.
      const bookingA = neverCapturedBooking(
        { id: "bk_ib", finalPriceCents: 8000 },
        {
          id: "payment_ib",
          bookingId: "bk_ib",
          source: "INTERNET_BANKING",
          status: "PROCESSING",
          changeFeeCents: 500,
          creditAppliedCents: 2000,
          stripePaymentIntentId: null,
          xeroInvoiceId: "inv_ib",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(bookingA);
      mocks.txBookingFindUnique.mockResolvedValueOnce(bookingA);
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);
      mocks.txMemberCreditAggregate.mockResolvedValueOnce({
        _sum: { amountCents: null },
      });

      const resultA = await cancelBooking(
        "bk_ib",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );
      expect(resultA.status).toBe(200);
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).toHaveBeenCalledWith(
        { bookingId: "bk_ib", refundAmountCents: 8500, clearsUnpaidInvoice: true },
        { createdByMemberId: "member_1" }
      );

      mocks.enqueueXeroModificationCreditNoteOperation.mockClear();

      // Case B: a Xero-linked applied allocation of 1500 already reduced the
      // invoice in Xero -> clearing = 8000 + 500 - 1500 = 7000 (floored at 0).
      const bookingB = neverCapturedBooking(
        { id: "bk_ib2", finalPriceCents: 8000 },
        {
          id: "payment_ib2",
          bookingId: "bk_ib2",
          source: "INTERNET_BANKING",
          status: "PROCESSING",
          changeFeeCents: 500,
          creditAppliedCents: 2000,
          stripePaymentIntentId: null,
          xeroInvoiceId: "inv_ib2",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(bookingB);
      mocks.txBookingFindUnique.mockResolvedValueOnce(bookingB);
      mocks.txMemberCreditAggregate.mockResolvedValueOnce({
        _sum: { amountCents: 1500 },
      });

      const resultB = await cancelBooking(
        "bk_ib2",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );
      expect(resultB.status).toBe(200);
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).toHaveBeenCalledWith(
        { bookingId: "bk_ib2", refundAmountCents: 7000, clearsUnpaidInvoice: true },
        { createdByMemberId: "member_1" }
      );
      expect(
        mocks.repairLegacyAppliedCreditNoteAllocationsForBooking
      ).toHaveBeenCalledWith("bk_ib2", "inv_ib2", mocks.lastTx, CLUB_FORMAT_TEST);
      expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith(
        "member_1",
        mocks.lastTx,
      );
      expect(
        mocks.lockMemberCreditLedger.mock.invocationCallOrder[0],
      ).toBeLessThan(
        mocks.repairLegacyAppliedCreditNoteAllocationsForBooking.mock
          .invocationCallOrder[0],
      );
    });

    it("sizes the clearing note net of the overpayment cents still held on the invoice, read after the restore (#5204)", async () => {
      // A note allocation of 1500 and an overpayment allocation of 2000 both
      // reduced the invoice in Xero. The cancel's restore marks the cancelled
      // overpayment cents as returning before the read, so what the loader
      // still sees held is coverage that stays: 8000 + 500 - 1500 - 2000.
      const booking = neverCapturedBooking(
        { id: "bk_cash", finalPriceCents: 8000 },
        {
          id: "payment_cash",
          bookingId: "bk_cash",
          source: "INTERNET_BANKING",
          status: "PROCESSING",
          changeFeeCents: 500,
          creditAppliedCents: 3500,
          stripePaymentIntentId: null,
          xeroInvoiceId: "inv_cash",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);
      mocks.txMemberCreditAggregate.mockResolvedValueOnce({
        _sum: { amountCents: 1500 },
      });
      mocks.txCashAllocationAggregate.mockResolvedValueOnce({
        _sum: { heldCents: 2000 },
      });

      const result = await cancelBooking(
        "bk_cash",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).toHaveBeenCalledWith(
        { bookingId: "bk_cash", refundAmountCents: 5000, clearsUnpaidInvoice: true },
        { createdByMemberId: "member_1" }
      );
      // Held cents only: cents on their way back are not coverage (`INV-PAY-017`).
      expect(mocks.txCashAllocationAggregate).toHaveBeenCalledTimes(1);
      expect(mocks.txCashAllocationAggregate).toHaveBeenCalledWith({
        where: { appliedToBookingId: "bk_cash" },
        _sum: { heldCents: true },
      });
      expect(
        mocks.restoreCreditFromBooking.mock.invocationCallOrder[0],
      ).toBeLessThan(mocks.txCashAllocationAggregate.mock.invocationCallOrder[0]);
    });

    it("clears the full invoice once every overpayment cent is on its way back (#5204)", async () => {
      // A 100% restore leaves nothing held: the return takes the allocation off
      // the invoice, so the note must close all of it, change fee included.
      const booking = neverCapturedBooking(
        { id: "bk_cash_all", finalPriceCents: 8000 },
        {
          id: "payment_cash_all",
          bookingId: "bk_cash_all",
          source: "INTERNET_BANKING",
          status: "PROCESSING",
          changeFeeCents: 500,
          creditAppliedCents: 2000,
          stripePaymentIntentId: null,
          xeroInvoiceId: "inv_cash_all",
        }
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);
      mocks.txCashAllocationAggregate.mockResolvedValueOnce({
        _sum: { heldCents: 0 },
      });

      const result = await cancelBooking(
        "bk_cash_all",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation
      ).toHaveBeenCalledWith(
        { bookingId: "bk_cash_all", refundAmountCents: 8500, clearsUnpaidInvoice: true },
        { createdByMemberId: "member_1" }
      );
    });

    it("defers cancellation before any write when clamp deallocation has not converged", async () => {
      const booking = neverCapturedBooking(
        { id: "bk_dealloc", finalPriceCents: 8000 },
        {
          id: "payment_dealloc",
          bookingId: "bk_dealloc",
          source: "INTERNET_BANKING",
          status: "PROCESSING",
          stripePaymentIntentId: null,
          xeroInvoiceId: "inv_dealloc",
        },
      );
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.findUnconvergedAppliedCreditDeallocation.mockResolvedValueOnce({
        id: "op_dealloc",
        status: "PENDING",
      });

      const result = await cancelBooking(
        "bk_dealloc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
      );

      expect(result).toEqual({
        status: 409,
        error:
          "Applied credit is still being reconciled with Xero; retry cancellation after it completes",
      });
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.paymentUpdate).not.toHaveBeenCalled();
      expect(mocks.restoreCreditFromBooking).not.toHaveBeenCalled();
      expect(
        mocks.enqueueXeroModificationCreditNoteOperation,
      ).not.toHaveBeenCalled();
    });

    it("runs the restore inside the existing claim on a no-payment WAITLISTED cancel and preserves the response field semantics", async () => {
      const waitlisted = {
        id: "bk_wl",
        memberId: "member_1",
        lodgeId: "lodge_1",
        status: "WAITLISTED",
        finalPriceCents: 4000,
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        member: {
          id: "member_1",
          email: "member@example.com",
          firstName: "Alice",
        },
        payment: null,
      };
      mocks.bookingFindUnique.mockResolvedValueOnce(waitlisted);
      mocks.txBookingFindUnique.mockResolvedValueOnce(waitlisted);
      mocks.restoreCreditFromBooking.mockResolvedValue(0);

      const result = await cancelBooking(
        "bk_wl",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST
      );

      const data = expectSuccess(result);
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledTimes(1);
      expect(mocks.restoreCreditFromBooking).toHaveBeenCalledWith(
        "member_1",
        "bk_wl",
        mocks.lastTx,
        undefined,
        undefined,
        expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
      );
      // A 0 restore leaves the field undefined (|| undefined semantics).
      expect(data.creditRestoredCents).toBeUndefined();
    });

    it("#3611: every unpaid branch posts its reversals with nothing kept, inside its own claim", async () => {
      const cases: Array<[string, Record<string, unknown>, string]> = [
        ["bk_nc", neverCapturedBooking(), "booking-cancel:unpaid"],
        ["bk_pending", pendingBooking(), "booking-cancel:pending"],
        [
          "bk_wl",
          { ...neverCapturedBooking({ id: "bk_wl", status: "WAITLISTED" }), payment: null },
          "booking-cancel:no-payment",
        ],
      ];
      for (const [id, booking, site] of cases) {
        cancellationLedger.postCancellationLedgerLines.mockClear();
        mocks.bookingFindUnique.mockResolvedValueOnce(booking);
        mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
        mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);

        const result = await cancelBooking(id, "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "card");

        expect(result.status).toBe(200);
        expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledTimes(1);
        expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith({
          store: mocks.lastTx,
          journal: expect.objectContaining({ policyVersion: "booking-ledger-bridge-1" }),
          bookingId: id,
          lodgeId: "lodge_1",
          keptCents: 0,
          site,
        });
      }
    });

    it("cleans up the promo redemption exactly once when a credit-carrying booking is cancelled (no cross-contamination)", async () => {
      const booking = neverCapturedBooking();
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);
      // A promo redemption exists for this booking.
      mocks.promoRedemptionFindFirst.mockResolvedValue({ id: "redemption_nc" });

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      // The promo cleanup fires exactly once — credit restore never disturbs the
      // promo lifecycle.
      expect(mocks.promoRedemptionFindFirst).toHaveBeenCalledTimes(1);
      expect(mocks.releaseBookingPromoRedemptions).toHaveBeenCalledTimes(1);
      // #3826: the one booking-level release, which reads and releases every
      // redemption the booking carries inside its own transaction (its
      // two-code behaviour is pinned in multi-promo-redemptions.test.ts).
      expect(mocks.releaseBookingPromoRedemptions).toHaveBeenCalledWith(
        mocks.lastTx,
        "bk_nc"
      );
    });

    it("releases nothing for a booking that carries no code (#3826)", async () => {
      const booking = neverCapturedBooking();
      mocks.bookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txBookingFindUnique.mockResolvedValueOnce(booking);
      mocks.txPaymentTransactionFindFirst.mockResolvedValueOnce(null);
      mocks.restoreCreditFromBooking.mockResolvedValue(2000);
      mocks.promoRedemptionFindFirst.mockResolvedValue(null);

      const result = await cancelBooking(
        "bk_nc",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card"
      );

      expect(result.status).toBe(200);
      expect(mocks.releaseBookingPromoRedemptions).not.toHaveBeenCalled();
    });
  });

  it("still refuses the cancellation when the hosting participant fence loses (#2619, #2623 T5)", async () => {
    // THE FENCE IS STILL ON THIS PATH, and this suite is where that stops being
    // a claim about a test double. #2623 T5 put a hosting-mode read in front of
    // the participant fence so a club with the rule switched off pays no row
    // lock on an ordinary booking write. The reverse has to keep holding: at a
    // lodge where the rule IS active, a concurrent member-lifecycle writer
    // holding the owner's `Member` row must still stop the cancellation rather
    // than let it commit around the fence.
    //
    // It is also the mutation detector for `fenceHostingPolicyFindMany`. If that
    // double is ever "simplified" to `DISABLED` or `[]`, the gate returns before
    // the fence and this cancellation succeeds — the failure the fence doubles
    // in this file exist to make impossible, and one that no other assertion
    // here would notice.
    mocks.txExecuteRaw.mockImplementation(async (statement: unknown) => {
      const sql = String(
        (statement as { strings?: readonly string[] })?.strings?.join(" ") ?? "",
      );
      if (sql.includes("FOR KEY SHARE NOWAIT")) {
        throw { driverAdapterError: { cause: { originalCode: "55P03" } } };
      }
      return undefined;
    });

    // The stable contract, not an opaque failure: the fixed retry code and its
    // 409, which is what every caller of this service already keys off.
    await expect(
      cancelBooking("booking_1", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST, "credit"),
    ).rejects.toMatchObject({
      code: "HOSTING_COVERAGE_PARTICIPANT_RETRY",
      statusCode: 409,
    });
    // And it lands before anything irreversible leaves the process. The ledger
    // writes that already ran are inside the claim transaction the throw rolls
    // back (#1160); the provider call and the member's email are not, and they
    // never happen.
    expect(mocks.refundPaymentTransactions).not.toHaveBeenCalled();
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
  });

  // #3643 (`INV-PAY-107`, orchestrator decision): an officer cancelling a
  // part-paid internet banking booking through the normal cancel path. The
  // cash Xero shows is recorded as captured money inside the claim, so the
  // paid path applies the policy to it (as credit), and the clearing note is
  // sized to what the invoices still owe.
  describe("a part-paid internet banking booking (#3643)", () => {
    const partPaidBooking = () => ({
      id: "booking_ib",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "CONFIRMED",
      finalPriceCents: 30000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_ib",
        bookingId: "booking_ib",
        source: "INTERNET_BANKING",
        amountCents: 30000,
        refundedAmountCents: 0,
        status: "PENDING",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: null,
        xeroInvoiceId: "inv_ib",
        xeroInvoiceNumber: "INV-IB",
        manuallyMarkedPaidAt: null,
        additionalPaymentStatus: null,
        reference: "IB-REF",
        internetBankingHoldUntil: null,
      },
    });
    const READ_AT = new Date("2026-06-30T23:00:00Z");
    // $300 invoice, $100 paid: $200 still owed.
    const PART_PAID = {
      kind: "paid",
      readStartedAt: READ_AT,
      invoices: [],
      fromRecordedLinkOnly: false,
      paidCents: 10000,
      cashComplete: true,
      amountDueCents: 20000,
      paidInFull: false,
    };
    const pendingPrimary = {
      id: "ptx_ib_primary",
      kind: "PRIMARY",
      source: "INTERNET_BANKING",
      status: "PENDING",
      amountCents: 30000,
      refundedAmountCents: 0,
    };
    const orgBooking = () => ({
      ...partPaidBooking(),
      memberId: null,
      member: null,
      organisationId: "org_1",
      organisation: { name: "School", email: "school@example.com" },
    });

    beforeEach(() => {
      const booking = partPaidBooking();
      mocks.bookingFindUnique.mockResolvedValue(booking);
      mocks.txBookingFindUnique.mockResolvedValue(partPaidBooking());
      mocks.readHoldPaymentEvidence.mockResolvedValue(PART_PAID);
      mocks.hasRecordedInvoicePayment.mockResolvedValue(false);
      mocks.txPaymentFindUnique.mockResolvedValue({
        ...booking.payment,
        transactions: [pendingPrimary],
      });
      mocks.reconcilePaymentAggregates.mockResolvedValue({
        ...booking.payment,
        amountCents: 10000,
        status: "SUCCEEDED",
      });
      mocks.recordInternetBankingPaymentTransaction.mockResolvedValue({
        ...booking.payment,
        amountCents: 10000,
        status: "SUCCEEDED",
      });
      mocks.calculateRefundAmount.mockReturnValue({
        refundAmountCents: 5000,
        refundPercentage: 50,
      });
      mocks.alertExpiredHold.mockResolvedValue(undefined);
      mocks.txManualRefundTaskFindFirst.mockResolvedValue(null);
      mocks.txManualRefundTaskCreate.mockResolvedValue({ id: "task_review" });
    });

    const cancelAs = (role: string, hasBookingsEditAccess = false) =>
      cancelBooking(
        "booking_ib",
        "member_1",
        role,
        "127.0.0.1",
        CLUB_FORMAT_TEST,
        "card",
        { hasBookingsEditAccess },
      );

    it("records the part payment as captured, refunds the policy share as credit, and queues the unpaid rest in the claim", async () => {
      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({
        status: 200,
        data: { refundMethod: "credit", refundAmountCents: 5000 },
      });
      expect(mocks.txPaymentTransactionUpdate).toHaveBeenCalledWith({
        where: { id: "ptx_ib_primary" },
        data: expect.objectContaining({
          amountCents: 10000,
          status: "SUCCEEDED",
          reason: "xero_part_payment_recognised_at_cancel",
        }),
      });
      // #3640's order: the Payment row is locked before the receipt row is written.
      expect(mocks.lockPaymentForRefundedTotal).toHaveBeenCalledWith(mocks.lastTx, "payment_ib");
      expect(mocks.lockPaymentForRefundedTotal.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.txPaymentTransactionUpdate.mock.invocationCallOrder[0],
      );
      expect(mocks.calculateRefundAmount).toHaveBeenCalledWith(10000, 30, expect.anything(), "credit");
      expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: "FAILED" } }),
      );
      // D2: the clearing note for the unpaid rest commits with the claim.
      expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledTimes(1);
      expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
        {
          bookingId: "booking_ib",
          refundAmountCents: 20000,
          clearsUnpaidInvoice: true,
          clearsUnpaidBalance: true,
        },
        { createdByMemberId: "member_1", store: mocks.lastTx },
      );
      // D1: the re-check asked only about payments recorded since the read.
      expect(mocks.hasRecordedInvoicePayment).toHaveBeenCalledWith(
        { paymentId: "payment_ib", bookingId: "booking_ib", since: READ_AT },
        mocks.lastTx,
      );
      expect(mocks.readHoldPaymentEvidence.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.prismaTransaction.mock.invocationCallOrder[0],
      );
    });

    it("refuses when a further payment lands after the read ($100 read, then $200 arrives)", async () => {
      mocks.hasRecordedInvoicePayment.mockResolvedValue(true);

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 409 });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("refuses the claim when the payment changed since the read (already captured)", async () => {
      mocks.txPaymentFindUnique.mockResolvedValue({
        ...partPaidBooking().payment,
        transactions: [{ ...pendingPrimary, status: "SUCCEEDED" }],
      });

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 409 });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
    });

    it("turns a lone FAILED internet banking row into the receipt instead of adding a second (D6)", async () => {
      mocks.txPaymentFindUnique.mockResolvedValue({
        ...partPaidBooking().payment,
        transactions: [{ ...pendingPrimary, status: "FAILED" }],
      });

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 200 });
      expect(mocks.txPaymentTransactionUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "ptx_ib_primary" } }),
      );
      expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    });

    it("refuses two internet banking rows rather than guessing which is the receipt (D6)", async () => {
      mocks.txPaymentFindUnique.mockResolvedValue({
        ...partPaidBooking().payment,
        transactions: [pendingPrimary, { ...pendingPrimary, id: "ptx_ib_old", status: "FAILED" }],
      });

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 409 });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      expect(mocks.recordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
    });

    it("throws rather than commit a receipt when the claim is refused after recording it (D7)", async () => {
      // The recorded payment re-derives as still PENDING: not paid-path eligible.
      mocks.reconcilePaymentAggregates.mockResolvedValue({
        ...partPaidBooking().payment,
        status: "PENDING",
      });

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 409 });
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      // A throw, so the real transaction rolls the recorded receipt back; a
      // normal return would have committed it.
      await expect(mocks.prismaTransaction.mock.results[0]!.value).rejects.toThrow(
        "payment changed",
      );
    });

    it("DECISION 2: an officer cancels an unsizable payment as unpaid, with no clearing note, and alerts the treasurer", async () => {
      const linkOnly = {
        ...PART_PAID,
        fromRecordedLinkOnly: true,
        cashComplete: false,
        amountDueCents: null,
      };
      mocks.readHoldPaymentEvidence.mockResolvedValue(linkOnly);
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);

      const result = await cancelAs("MEMBER", true);

      expect(result).toMatchObject({ status: 200, data: { refundAmountCents: 0 } });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      // A full note would over-clear: the repair tool lists it instead.
      expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.alertExpiredHold).toHaveBeenCalledWith(
        expect.objectContaining({ id: "payment_ib", bookingId: "booking_ib" }),
        linkOnly,
        "cancelled-payment-recorded",
        expect.anything(),
      );
    });

    // Owner decision 28 Sep 2026: the cancel also raises one hand-back task,
    // inside the claim, with no amount and the payment named by the marker.
    it("DECISION 2: the cancel raises exactly one part-payment review task, in the claim transaction", async () => {
      mocks.readHoldPaymentEvidence.mockResolvedValue({
        ...PART_PAID,
        fromRecordedLinkOnly: true,
        cashComplete: false,
        amountDueCents: null,
      });
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 200 });
      expect(mocks.txManualRefundTaskFindFirst).toHaveBeenCalledWith({
        where: { partPaymentReviewPaymentId: "payment_ib" },
        select: { id: true },
      });
      expect(mocks.txManualRefundTaskCreate).toHaveBeenCalledTimes(1);
      const [{ data }] = mocks.txManualRefundTaskCreate.mock.calls[0];
      expect(data).toEqual({
        bookingId: "booking_ib",
        partPaymentReviewPaymentId: "payment_ib",
        kind: "CANCELLED_BOOKING_HAND_BACK",
        reason: expect.stringContaining("Xero could not give the amount paid exactly."),
      });
      expect(data.reason).toContain("close this item");
      expect(data.reason).not.toContain("paid back");
      // No amount, no raised amount, no paymentId: the database refuses them.
      expect(data).not.toHaveProperty("amountCents");
      expect(data).not.toHaveProperty("paymentId");
      expect(data.reason.length).toBeLessThanOrEqual(500);
      // Inside the claim: the cancel's own transaction wrote it.
      expect(mocks.lastTx).not.toBeNull();
      expect(mocks.txManualRefundTaskCreate.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.bookingUpdateMany.mock.invocationCallOrder[0],
      );
    });

    it("DECISION 2: a replay that finds the payment's review raises no second task", async () => {
      mocks.readHoldPaymentEvidence.mockResolvedValue({
        ...PART_PAID,
        fromRecordedLinkOnly: true,
        cashComplete: false,
        amountDueCents: null,
      });
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);
      mocks.txManualRefundTaskFindFirst.mockResolvedValue({ id: "task_existing" });

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 200 });
      expect(mocks.txManualRefundTaskCreate).not.toHaveBeenCalled();
    });

    it("DECISION 2: a member's own cancel of such a booking is sent to the club", async () => {
      mocks.readHoldPaymentEvidence.mockResolvedValue({
        ...PART_PAID,
        fromRecordedLinkOnly: true,
        cashComplete: false,
        amountDueCents: null,
      });

      const result = await cancelAs("MEMBER");

      expect(result).toMatchObject({ status: 409, error: expect.stringContaining("contact the club") });
      expect(mocks.prismaTransaction).not.toHaveBeenCalled();
    });

    it("DECISION 2: an organisation's part-paid booking is cancelled as unpaid by an officer and alerted, never credited", async () => {
      mocks.bookingFindUnique.mockResolvedValue(orgBooking());
      mocks.txBookingFindUnique.mockResolvedValue(orgBooking());
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 200 });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      expect(mocks.createCancellationCredit).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.alertExpiredHold).toHaveBeenCalledWith(
        expect.anything(),
        PART_PAID,
        "cancelled-payment-recorded",
        expect.anything(),
      );
      expect(mocks.txManualRefundTaskCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          partPaymentReviewPaymentId: "payment_ib",
          reason: expect.stringContaining("belongs to an organisation"),
        }),
      });
    });

    it("still cancels an unpaid internet banking booking the never-captured way", async () => {
      mocks.readHoldPaymentEvidence.mockResolvedValue({
        kind: "unpaid",
        readStartedAt: READ_AT,
        invoices: [],
      });
      mocks.txPaymentTransactionFindFirst.mockResolvedValue(null);

      const result = await cancelAs("ADMIN");

      expect(result).toMatchObject({ status: 200, data: { refundAmountCents: 0 } });
      expect(mocks.txPaymentTransactionUpdate).not.toHaveBeenCalled();
      expect(mocks.alertExpiredHold).not.toHaveBeenCalled();
      expect(mocks.txManualRefundTaskCreate).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
        { bookingId: "booking_ib", refundAmountCents: 30000, clearsUnpaidInvoice: true },
        { createdByMemberId: "member_1" },
      );
    });
  });
});


describe("cancelBooking detaches the held booking-request pointer (issue #1254)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.txExecuteRaw.mockResolvedValue(undefined);
    // #1311 (follow-up to #1334): the no-payment claim re-reads the FULL booking
    // row under the advisory lock and sources its downstream reconcile / audit /
    // email / waitlist from THAT read. By default the under-lock re-read returns
    // the same still-held row the outer read saw, so the claim succeeds. The
    // concurrency test overrides the status to model a quote-accept winning the
    // lock race.
    mocks.txBookingFindUnique.mockResolvedValue({
      id: "held-1",
      memberId: "owner-1",
      lodgeId: "lodge_1",
      status: "AWAITING_REVIEW",
      finalPriceCents: 1000,
      checkIn: new Date("2026-08-01"),
      checkOut: new Date("2026-08-03"),
      member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
      payment: null,
    });
    // The no-payment claim now runs inside a $transaction callback (under the
    // advisory lock); the paid branches use the array form. Support both with a
    // full mock tx client so the claim can $executeRaw the lock, re-read, flip
    // status, and detach the held-request pointer inside the transaction.
    mocks.prismaTransaction.mockImplementation(
      async (
        arg: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>,
      ) => {
        if (typeof arg === "function") {
          // #2619: the hosting participant fence locks the participant Member
          // rows and then re-reads them, plus each source booking's owner and
          // lodge, to detect drift under the lock. Model both reads — the
          // booking side replays whatever this tx's own findUnique served, so
          // the no-drift case matches by construction.
          const fenceBooking = recordingBookingDouble((args) =>
            mocks.txBookingFindUnique(args),
          );
          const mockTx = {
            $queryRaw: vi.fn().mockResolvedValue([{ held: true }]),
            bookingEvent: { create: mocks.txBookingEventCreate, findMany: async () => [] },
            // #3835: the reviews settled before the cancel, frozen on its event.
            manualRefundTask: { findMany: vi.fn().mockResolvedValue([]) },
            bookingModification: { findFirst: mocks.txBookingModificationFindFirst, findMany: vi.fn(async () => []) },
            $executeRaw: mocks.txExecuteRaw,
            promoRedemption: { findFirst: mocks.promoRedemptionFindFirst },
            member: { findMany: fenceMemberFindMany() },
            // #2623 T5: the seam reads the lodge's hosting mode before the fence, so
            // the double answers with an ACTIVE one and the fence above stays on the
            // path. See `fenceHostingPolicyFindMany`.
            adultMemberHostingPolicy: { findMany: fenceHostingPolicyFindMany() },
            booking: {
              findUnique: fenceBooking.findUnique,
              findMany: fenceBooking.findMany,
              update: mocks.bookingUpdate,
              updateMany: mocks.bookingUpdateMany,
            },
            bookingRequest: {
              updateMany: mocks.bookingRequestUpdateMany,
            },
            payment: {
              update: mocks.paymentUpdate,
            },
          };
          return arg(mockTx);
        }
        return Promise.all(arg);
      },
    );
    mocks.bookingUpdate.mockResolvedValue({});
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.bookingRequestUpdateMany.mockResolvedValue({ count: 1 });
    mocks.promoRedemptionFindFirst.mockResolvedValue(null);
    mocks.sendBookingCancelledEmail.mockResolvedValue(undefined);
    mocks.processWaitlistForDates.mockResolvedValue(undefined);
    // #1547: no-payment branches call restoreCreditFromBooking (no-op here);
    // pin the return so the cancellation email's 7th arg is deterministic.
    mocks.restoreCreditFromBooking.mockResolvedValue(0);
  });

  it("nulls heldBookingId on the owning request when a held AWAITING_REVIEW booking is cancelled", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "held-1",
      memberId: "owner-1",
      lodgeId: "lodge_1",
      status: "AWAITING_REVIEW",
      finalPriceCents: 1000,
      checkIn: new Date("2026-08-01"),
      checkOut: new Date("2026-08-03"),
      member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
      payment: null,
    });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    // The dangling pointer is detached so a later re-quote creates a fresh hold
    // instead of reusing this now-cancelled row.
    expect(mocks.bookingRequestUpdateMany).toHaveBeenCalledWith({
      where: { heldBookingId: "held-1" },
      data: { heldBookingId: null, version: { increment: 1 } },
    });
  });

  // #1255 RR-2 (Option A): the admin "Release hold" action passes
  // suppressCustomerNotification so the requester is NOT emailed a cancellation
  // for a hold being administratively released.
  const heldBooking = {
    id: "held-1",
    memberId: "owner-1",
    status: "AWAITING_REVIEW" as const,
    finalPriceCents: 1000,
    checkIn: new Date("2026-08-01"),
    checkOut: new Date("2026-08-03"),
    lodgeId: "lodge-1",
    member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
    payment: null,
  };

  it("sends the cancellation email for a held booking when notification is NOT suppressed", async () => {
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    // The email/audit/waitlist all source from the under-lock `fresh` read
    // (#1311 follow-up to #1334), so the tx re-read must carry the same
    // lodgeId as the outer snapshot for this assertion to be meaningful.
    mocks.txBookingFindUnique.mockResolvedValue({ ...heldBooking });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledWith(
      { bookingId: "held-1", recipientMemberId: "owner-1" },
      "req@example.com",
      "Req",
      heldBooking.checkIn,
      heldBooking.checkOut,
      0,
      CLUB_FORMAT_TEST,
      "card",
      0,
      "lodge-1",
    );
  });

  it("suppresses the cancellation email but still detaches + audits when suppressCustomerNotification is true", async () => {
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });

    const result = await cancelBooking(
      "held-1",
      "admin-1",
      "ADMIN",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card",
      { suppressCustomerNotification: true },
    );

    expect(result.status).toBe(200);
    // The customer email is skipped...
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
    // ...but the hold is still released: pointer detached and cancellation audited.
    expect(mocks.bookingRequestUpdateMany).toHaveBeenCalledWith({
      where: { heldBookingId: "held-1" },
      data: { heldBookingId: null, version: { increment: 1 } },
    });
    expect(mocks.logAudit).toHaveBeenCalled();
  });
});

// #1311: the no-payment cancel path must be a status-guarded claim-first under
// the SAME booking advisory lock the quote-accept path takes, so cancelling a
// held AWAITING_REVIEW booking can never clobber a concurrent accept that has
// already converted it to PENDING.
describe("cancelBooking no-payment claim-first (issue #1311)", () => {
  const heldBooking = {
    id: "held-1",
    memberId: "owner-1",
    lodgeId: "lodge_1",
    status: "AWAITING_REVIEW" as const,
    finalPriceCents: 1000,
    checkIn: new Date("2026-08-01"),
    checkOut: new Date("2026-08-03"),
    member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
    payment: null,
  };

  function lockWasAcquired() {
    return mocks.txExecuteRaw.mock.calls.some((call) =>
      String((call as unknown[])[0]).includes("pg_advisory_xact_lock"),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.txExecuteRaw.mockResolvedValue(undefined);
    mocks.prismaTransaction.mockImplementation(
      async (
        arg: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>,
      ) => {
        if (typeof arg === "function") {
          // #2619: the hosting participant fence locks the participant Member
          // rows and then re-reads them, plus each source booking's owner and
          // lodge, to detect drift under the lock. Model both reads — the
          // booking side replays whatever this tx's own findUnique served, so
          // the no-drift case matches by construction.
          const fenceBooking = recordingBookingDouble((args) =>
            mocks.txBookingFindUnique(args),
          );
          const mockTx = {
            $queryRaw: vi.fn().mockResolvedValue([{ held: true }]),
            bookingEvent: { create: mocks.txBookingEventCreate, findMany: async () => [] },
            // #3835: the reviews settled before the cancel, frozen on its event.
            manualRefundTask: { findMany: vi.fn().mockResolvedValue([]) },
            bookingModification: { findFirst: mocks.txBookingModificationFindFirst, findMany: vi.fn(async () => []) },
            $executeRaw: mocks.txExecuteRaw,
            promoRedemption: { findFirst: mocks.promoRedemptionFindFirst },
            member: { findMany: fenceMemberFindMany() },
            // #2623 T5: the seam reads the lodge's hosting mode before the fence, so
            // the double answers with an ACTIVE one and the fence above stays on the
            // path. See `fenceHostingPolicyFindMany`.
            adultMemberHostingPolicy: { findMany: fenceHostingPolicyFindMany() },
            booking: {
              findUnique: fenceBooking.findUnique,
              findMany: fenceBooking.findMany,
              update: mocks.bookingUpdate,
              updateMany: mocks.bookingUpdateMany,
            },
            bookingRequest: { updateMany: mocks.bookingRequestUpdateMany },
            payment: { update: mocks.paymentUpdate },
          };
          return arg(mockTx);
        }
        return Promise.all(arg);
      },
    );
    mocks.bookingUpdate.mockResolvedValue({});
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.bookingRequestUpdateMany.mockResolvedValue({ count: 1 });
    mocks.promoRedemptionFindFirst.mockResolvedValue(null);
    mocks.sendBookingCancelledEmail.mockResolvedValue(undefined);
    mocks.processWaitlistForDates.mockResolvedValue(undefined);
    // #1547: no-payment branches call restoreCreditFromBooking (no-op here).
    mocks.restoreCreditFromBooking.mockResolvedValue(0);
  });

  it("takes the advisory lock, re-reads status under it, then flips a still-held booking to CANCELLED", async () => {
    // Winner path: both the outer read and the under-lock re-read see
    // AWAITING_REVIEW, so the claim commits. The under-lock read now returns the
    // full row (its data feeds the downstream reconcile/audit/email/waitlist).
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    mocks.txBookingFindUnique.mockResolvedValue({ ...heldBooking });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    // The advisory lock is acquired inside the claim tx — this is the only part
    // of the fix a mocked-prisma unit test can pin, and it is what serialises
    // cancel against the quote-accept path (booking-request.ts).
    expect(lockWasAcquired()).toBe(true);
    // The status is re-read under the lock and then flipped exactly once.
    expect(mocks.txBookingFindUnique).toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "held-1",
        status: { in: ["WAITLISTED", "WAITLIST_OFFERED", "AWAITING_REVIEW"] },
      },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
        waitlistOfferedAt: null,
        waitlistOfferExpiresAt: null,
        waitlistPosition: null,
        // Cross-lodge offer residue is cleared on cancel too (ADR-004 / Low).
        waitlistOfferedLodgeId: null,
        waitlistOfferedPriceCents: null,
        waitlistOfferMinimumStayBasis: null,
      },
    });
  });

  it("returns 409 and clobbers NOTHING when a concurrent quote-accept converts the hold under the lock", async () => {
    // Interleave: the cancel's stale outer read still saw AWAITING_REVIEW (so it
    // passed the outer status guard and entered the no-payment branch), but by
    // the time it wins the advisory lock the concurrent quote-accept has already
    // committed AWAITING_REVIEW -> PENDING and released the lock. The under-lock
    // re-read therefore sees PENDING. Absent this re-read the code would have
    // flipped the just-accepted PENDING booking to CANCELLED — the exact clobber
    // #1311 closes.
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    mocks.txBookingFindUnique.mockResolvedValue({ status: "PENDING" });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    // The loser gets a real 409, never a false 200.
    expect(result.status).toBe(409);
    // The lock WAS taken and the status WAS re-read under it — proving the guard,
    // not luck, caught the race.
    expect(lockWasAcquired()).toBe(true);
    expect(mocks.txBookingFindUnique).toHaveBeenCalled();
    // NOTHING was clobbered or side-effected: no status flip, no pointer detach,
    // no bed reconcile side effects, no audit, no email, no waitlist re-process.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.bookingRequestUpdateMany).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
    expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
  });

  it("returns 409 when another cancel already claimed the booking (re-read sees CANCELLED)", async () => {
    // The other race direction: a concurrent cancel won the lock first and
    // committed CANCELLED. Our re-read under the lock sees CANCELLED (not in the
    // no-payment set), so we abort as a pure no-op rather than double-cancelling.
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    mocks.txBookingFindUnique.mockResolvedValue({ status: "CANCELLED" });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(409);
    expect(lockWasAcquired()).toBe(true);
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
  });

  // #1311 follow-up to #1334: the winner path must source its downstream
  // reconcile / audit / cancellation email / waitlist re-process from the
  // authoritative UNDER-LOCK read, not the stale pre-lock outer read. Diverge
  // the two reads: the outer read carries stale member + dates, the under-lock
  // read carries the authoritative member + dates (both WAITLIST_OFFERED, so the
  // claim commits and the waitlist branch runs). Every observable downstream
  // consumer must use the under-lock values.
  it("sources the cancellation email, audit, and waitlist from the under-lock fresh row, not the stale outer read", async () => {
    const staleCheckIn = new Date("2026-09-01");
    const staleCheckOut = new Date("2026-09-03");
    const freshCheckIn = new Date("2026-10-05");
    const freshCheckOut = new Date("2026-10-07");

    // Stale pre-lock read: passed the outer status guard, then the row was
    // (hypothetically) re-quoted under a new member/date window before the lock.
    mocks.bookingFindUnique.mockResolvedValue({
      id: "held-1",
      memberId: "owner-1",
      status: "WAITLIST_OFFERED",
      finalPriceCents: 1000,
      checkIn: staleCheckIn,
      checkOut: staleCheckOut,
      lodgeId: "lodge-stale",
      member: { id: "owner-1", email: "stale@example.com", firstName: "Stale" },
      payment: null,
    });
    // Authoritative under-lock read: still in the no-payment set (claim wins).
    mocks.txBookingFindUnique.mockResolvedValue({
      id: "held-1",
      memberId: "owner-1",
      status: "WAITLIST_OFFERED",
      finalPriceCents: 1000,
      checkIn: freshCheckIn,
      checkOut: freshCheckOut,
      lodgeId: "lodge-fresh",
      waitlistOfferedLodgeId: null,
      member: { id: "owner-1", email: "fresh@example.com", firstName: "Fresh" },
      payment: null,
    });

    const result = await cancelBooking("held-1", "admin-1", "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    expect(lockWasAcquired()).toBe(true);

    // Email uses the UNDER-LOCK member + dates, never the stale outer read.
    expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledTimes(1);
    expect(mocks.sendBookingCancelledEmail).toHaveBeenCalledWith(
      { bookingId: "held-1", recipientMemberId: "owner-1" },
      "fresh@example.com",
      "Fresh",
      freshCheckIn,
      freshCheckOut,
      0,
      CLUB_FORMAT_TEST,
      "card",
      0,
      "lodge-fresh",
    );
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalledWith(
      { bookingId: "held-1", recipientMemberId: "owner-1" },
      "stale@example.com",
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );

    // Waitlist re-process (WAITLIST_OFFERED) uses the under-lock dates + lodge.
    expect(mocks.processWaitlistForDates).toHaveBeenCalledWith({
      checkIn: freshCheckIn,
      checkOut: freshCheckOut,
      lodgeId: "lodge-fresh",
    }, CLUB_FORMAT_TEST);

    // Audit metadata (checkIn/checkOut/statusBefore) is derived from the
    // under-lock row: the ISO dates match the fresh window, not the stale one.
    const auditMetadata = mocks.logAudit.mock.calls[0][0].metadata;
    expect(auditMetadata.checkIn).toBe(freshCheckIn.toISOString());
    expect(auditMetadata.checkOut).toBe(freshCheckOut.toISOString());
    expect(auditMetadata.checkIn).not.toBe(staleCheckIn.toISOString());
  });

  // Low fix (ADR-004): cancelling a WAITLIST_OFFERED booking must clear ALL
  // FOUR offer fields, including the cross-lodge offered lodge and price —
  // otherwise the cancelled row keeps stale offered-lodge residue.
  it("clears all four offer fields and re-offers at the offered lodge when cancelling a cross-lodge WAITLIST_OFFERED booking", async () => {
    const offered = {
      id: "held-1",
      memberId: "owner-1",
      status: "WAITLIST_OFFERED",
      finalPriceCents: 1000,
      checkIn: new Date("2026-09-01"),
      checkOut: new Date("2026-09-03"),
      lodgeId: "lodge-a",
      waitlistOfferedLodgeId: "lodge-b",
      waitlistOfferedPriceCents: 34000,
      member: { id: "owner-1", email: "owner@example.com", firstName: "Owner" },
      payment: null,
    };
    mocks.bookingFindUnique.mockResolvedValue({ ...offered });
    mocks.txBookingFindUnique.mockResolvedValue({ ...offered });

    const result = await cancelBooking("held-1", "owner-1", "USER", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "held-1",
        status: { in: ["WAITLISTED", "WAITLIST_OFFERED", "AWAITING_REVIEW"] },
      },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
        waitlistOfferedAt: null,
        waitlistOfferExpiresAt: null,
        waitlistPosition: null,
        waitlistOfferedLodgeId: null,
        waitlistOfferedPriceCents: null,
        waitlistOfferMinimumStayBasis: null,
      },
    });
    // ALP-1261: the place given up was at lodge B, so the pass runs there, read
    // from the row before the update above cleared it.
    expect(mocks.processWaitlistForDates).toHaveBeenCalledTimes(1);
    expect(mocks.processWaitlistForDates).toHaveBeenCalledWith(
      { checkIn: offered.checkIn, checkOut: offered.checkOut, lodgeId: "lodge-b" },
      CLUB_FORMAT_TEST,
    );
  });
});

// #1406: opt-in caller guard (`requireRequestHold`) for the two "release a held
// request" paths — the admin "Release hold" route and `declineBookingRequest`.
// They expect an AWAITING_REVIEW hold. cancelBooking dispatches its branch from
// an OUTER, un-locked read, so a concurrent quote-accept can flip the hold
// AWAITING_REVIEW -> PENDING before that read runs. Without the guard the
// PENDING snapshot would fall into the generic PENDING branch — which is
// UNLOCKED and has NO status re-guard — and cancel the just-accepted booking,
// revoking its brand-new payment links. The guard refuses (409, no side effect)
// BEFORE branch dispatch. It is opt-in: callers cancelling genuine PENDING
// bookings never pass it and are unaffected.
describe("cancelBooking requireRequestHold guard (issue #1406)", () => {
  const heldBooking = {
    id: "held-1",
    memberId: "owner-1",
    lodgeId: "lodge_1",
    status: "AWAITING_REVIEW" as const,
    finalPriceCents: 1000,
    checkIn: new Date("2026-08-01"),
    checkOut: new Date("2026-08-03"),
    member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
    payment: null,
  };

  function lockWasAcquired() {
    return mocks.txExecuteRaw.mock.calls.some((call) =>
      String((call as unknown[])[0]).includes("pg_advisory_xact_lock"),
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.txExecuteRaw.mockResolvedValue(undefined);
    mocks.prismaTransaction.mockImplementation(
      async (
        arg: ((tx: unknown) => Promise<unknown>) | Array<Promise<unknown>>,
      ) => {
        if (typeof arg === "function") {
          // #2619: the hosting participant fence locks the participant Member
          // rows and then re-reads them, plus each source booking's owner and
          // lodge, to detect drift under the lock. Model both reads — the
          // booking side replays whatever this tx's own findUnique served, so
          // the no-drift case matches by construction.
          const fenceBooking = recordingBookingDouble((args) =>
            mocks.txBookingFindUnique(args),
          );
          const mockTx = {
            $queryRaw: vi.fn().mockResolvedValue([{ held: true }]),
            bookingEvent: { create: mocks.txBookingEventCreate, findMany: async () => [] },
            // #3835: the reviews settled before the cancel, frozen on its event.
            manualRefundTask: {
              findMany: vi.fn().mockResolvedValue([]),
              // #3827 (`INV-PAY-117`): no open edit refund hand-back on file.
              aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })),
            },
            bookingModification: { findFirst: mocks.txBookingModificationFindFirst, findMany: vi.fn(async () => []) },
            $executeRaw: mocks.txExecuteRaw,
            promoRedemption: { findFirst: mocks.promoRedemptionFindFirst },
            member: { findMany: fenceMemberFindMany() },
            // #2623 T5: the seam reads the lodge's hosting mode before the fence, so
            // the double answers with an ACTIVE one and the fence above stays on the
            // path. See `fenceHostingPolicyFindMany`.
            adultMemberHostingPolicy: { findMany: fenceHostingPolicyFindMany() },
            booking: {
              findUnique: fenceBooking.findUnique,
              findMany: fenceBooking.findMany,
              update: mocks.bookingUpdate,
              updateMany: mocks.bookingUpdateMany,
            },
            bookingRequest: { updateMany: mocks.bookingRequestUpdateMany },
            payment: {
              update: mocks.paymentUpdate,
              // #3793: the re-read under the Payment row lock.
              findUnique: lockedPaymentReReadDouble(mocks.txBookingFindUnique),
            },
          };
          return arg(mockTx);
        }
        return Promise.all(arg);
      },
    );
    mocks.bookingUpdate.mockResolvedValue({});
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.bookingRequestUpdateMany.mockResolvedValue({ count: 1 });
    mocks.promoRedemptionFindFirst.mockResolvedValue(null);
    mocks.sendBookingCancelledEmail.mockResolvedValue(undefined);
    mocks.processWaitlistForDates.mockResolvedValue(undefined);
    mocks.revokePaymentLinksForBooking.mockResolvedValue(undefined);
    // #1547: the PENDING / no-payment claims call restoreCreditFromBooking.
    mocks.restoreCreditFromBooking.mockResolvedValue(0);
  });

  it("refuses with 409 and clobbers NOTHING when the outer read shows the hold already accepted (PENDING)", async () => {
    // A concurrent quote-accept already flipped the hold AWAITING_REVIEW ->
    // PENDING, so cancelBooking's own outer read sees PENDING. Absent the guard
    // this would dispatch into the unlocked generic PENDING branch and cancel
    // the just-accepted booking + revoke its brand-new payment links.
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking, status: "PENDING" });

    const result = await cancelBooking(
      "held-1",
      "admin-1",
      "ADMIN",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card",
      { requireRequestHold: true },
    );

    // Real 409 loser, never a false 200.
    expect(result.status).toBe(409);
    // The guard fired BEFORE any branch dispatch: no transaction, no status
    // flip to CANCELLED, and — critically — no payment-link revocation on the
    // just-accepted booking. Nothing was clobbered.
    expect(mocks.prismaTransaction).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.revokePaymentLinksForBooking).not.toHaveBeenCalled();
    expect(mocks.bookingRequestUpdateMany).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
    expect(mocks.sendBookingCancelledEmail).not.toHaveBeenCalled();
    expect(mocks.processWaitlistForDates).not.toHaveBeenCalled();
  });

  it("cancels a genuine AWAITING_REVIEW hold normally and detaches heldBookingId", async () => {
    // Both reads see AWAITING_REVIEW: the guard passes, the no-payment
    // claim-first branch runs, the hold is released and its pointer detached.
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    mocks.txBookingFindUnique.mockResolvedValue({ ...heldBooking });

    const result = await cancelBooking(
      "held-1",
      "admin-1",
      "ADMIN",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card",
      { requireRequestHold: true },
    );

    expect(result.status).toBe(200);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "held-1",
        status: { in: ["WAITLISTED", "WAITLIST_OFFERED", "AWAITING_REVIEW"] },
      },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
        waitlistOfferedAt: null,
        waitlistOfferExpiresAt: null,
        waitlistPosition: null,
        // Cross-lodge offer residue is cleared on cancel too (ADR-004 / Low).
        waitlistOfferedLodgeId: null,
        waitlistOfferedPriceCents: null,
        waitlistOfferMinimumStayBasis: null,
      },
    });
    // The booking-request pointer to this hold is detached at the source (#1254).
    expect(mocks.bookingRequestUpdateMany).toHaveBeenCalledWith({
      where: { heldBookingId: "held-1" },
      data: { heldBookingId: null, version: { increment: 1 } },
    });
  });

  it("still refuses with 409 (no clobber) when the outer read is AWAITING_REVIEW but the under-lock re-read finds PENDING", async () => {
    // The accept committed AFTER cancel's outer read but BEFORE cancel won the
    // advisory lock. The guard passed (outer read was AWAITING_REVIEW); the
    // existing #1311 under-lock re-read (NO_PAYMENT_CANCELLABLE_STATUSES guard)
    // is the second half of the fix and catches it here.
    mocks.bookingFindUnique.mockResolvedValue({ ...heldBooking });
    mocks.txBookingFindUnique.mockResolvedValue({ status: "PENDING" });

    const result = await cancelBooking(
      "held-1",
      "admin-1",
      "ADMIN",
      "127.0.0.1",
      CLUB_FORMAT_TEST,
      "card",
      { requireRequestHold: true },
    );

    expect(result.status).toBe(409);
    expect(lockWasAcquired()).toBe(true);
    expect(mocks.txBookingFindUnique).toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.revokePaymentLinksForBooking).not.toHaveBeenCalled();
    expect(mocks.bookingRequestUpdateMany).not.toHaveBeenCalled();
    expect(mocks.logAudit).not.toHaveBeenCalled();
  });

  it("regression: WITHOUT the option, a genuine PENDING member booking is still cancelled via the generic PENDING branch", async () => {
    // The opt-in guard must not touch the legitimate PENDING callers (member
    // self-cancel, deletion cleanup, split-cascade). A member cancelling their
    // own PENDING booking with no option passed still flows through the generic
    // PENDING branch and cancels normally.
    const pendingBooking = {
      id: "pending-1",
      memberId: "owner-1",
      lodgeId: "lodge_1",
      status: "PENDING",
      finalPriceCents: 1000,
      checkIn: new Date("2026-08-01"),
      checkOut: new Date("2026-08-03"),
      member: { id: "owner-1", email: "req@example.com", firstName: "Req" },
      payment: null,
    };
    mocks.bookingFindUnique.mockResolvedValue(pendingBooking);
    // #1547: the generic PENDING branch is now a claim-first tx that re-reads
    // under lock(1); mirror the outer read so the claim commits.
    mocks.txBookingFindUnique.mockResolvedValue(pendingBooking);

    const result = await cancelBooking("pending-1", "owner-1", "USER", "127.0.0.1", CLUB_FORMAT_TEST);

    expect(result.status).toBe(200);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "pending-1", status: "PENDING" },
      data: {
        status: "CANCELLED",
        adminCapacityHoldAt: null,
        adminCapacityHoldByMemberId: null,
        wholeLodgeHold: false,
        wholeLodgeHoldAt: null,
        wholeLodgeHoldByMemberId: null,
      },
    });
  });

  // ── #177: exclusive whole-lodge hold release on terminal transition ──────
  describe("releases the exclusive whole-lodge hold on cancel (issue #177)", () => {
    const heldPaidBooking = {
      id: "booking_held",
      memberId: "member_1",
      lodgeId: "lodge_1",
      status: "PAID",
      finalPriceCents: 10000,
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      // A capacity-holding booking carrying an exclusive whole-lodge hold.
      wholeLodgeHold: true,
      wholeLodgeHoldAt: new Date("2026-07-01"),
      wholeLodgeHoldByMemberId: "admin_9",
      member: { id: "member_1", email: "member@example.com", firstName: "Alice" },
      payment: {
        id: "payment_1",
        bookingId: "booking_held",
        amountCents: 10000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
        changeFeeCents: 0,
        creditAppliedCents: 0,
        stripePaymentIntentId: "pi_1",
      },
    };

    it("clears the hold fields in the same update as the status flip", async () => {
      mocks.bookingFindUnique.mockResolvedValue(heldPaidBooking);
      mocks.txBookingFindUnique.mockResolvedValue(heldPaidBooking);

      const result = await cancelBooking(
        "booking_held",
        "member_1",
        "MEMBER",
        "127.0.0.1",
        CLUB_FORMAT_TEST,
      );

      expect(result.status).toBe(200);
      expect(mocks.bookingUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "booking_held" },
          data: expect.objectContaining({
            status: "CANCELLED",
            wholeLodgeHold: false,
            wholeLodgeHoldAt: null,
            wholeLodgeHoldByMemberId: null,
          }),
        }),
      );
    });

    it("records a booking.exclusiveHold.released audit noting the auto-release", async () => {
      mocks.bookingFindUnique.mockResolvedValue(heldPaidBooking);
      mocks.txBookingFindUnique.mockResolvedValue(heldPaidBooking);

      await cancelBooking("booking_held", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST);

      const released = mocks.logAudit.mock.calls.find(
        (call) => call[0]?.action === "booking.exclusiveHold.released",
      );
      expect(released).toBeDefined();
      expect(released![0]).toMatchObject({
        entityType: "Booking",
        entityId: "booking_held",
        metadata: expect.objectContaining({
          previouslyHeldByMemberId: "admin_9",
        }),
      });
    });

    it("does NOT record a released audit when the booking held nothing (no re-arm surprise)", async () => {
      const unheld = { ...heldPaidBooking, wholeLodgeHold: false, wholeLodgeHoldAt: null, wholeLodgeHoldByMemberId: null };
      mocks.bookingFindUnique.mockResolvedValue(unheld);
      mocks.txBookingFindUnique.mockResolvedValue(unheld);

      await cancelBooking("booking_held", "member_1", "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST);

      const released = mocks.logAudit.mock.calls.find(
        (call) => call[0]?.action === "booking.exclusiveHold.released",
      );
      expect(released).toBeUndefined();
    });
  });
});
