import { beforeEach, describe, expect, it, vi } from "vitest";
// #5238: these cases pin the save's own writes, driven through the route, not
// the door's rule that a save carries its preview's figures (pinned by
// `modify-quoted-figures.test.ts`), so their figure-less bodies still reach it.
// ALP-1230: no credit note stands beside these payments' rows.
// ALP-1442: these fakes never change the row they answer with, so what the last step makes of a
// booking left free is proved in `unpaid-free-stay.realdb.test.ts`; here, that the door asks it.
const leftFreeAsked = vi.hoisted(() => vi.fn());
vi.mock("@/lib/free-hold-settle", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/free-hold-settle");
  return { ...actual, settleFreeHoldAfterEdit: (...args: Parameters<typeof actual.settleFreeHoldAfterEdit>) => {
    leftFreeAsked(args[2].leftFree, args[2].refuseWithoutBeds);
    return actual.settleFreeHoldAfterEdit(...args);
  } };
});

vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("@/lib/__tests__/support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/edit-quoted-figures", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/edit-quoted-figures")),
  requireEditQuotedFigures: () => {},
}));

// Fakes below model a correctly locked caller: the caller-held lock checks
// (#4929) are proven against PostgreSQL in bed-allocation-lock-held.realdb.test.ts.
vi.mock("@/lib/global-lock-held", () => ({ assertGlobalLockHeld: vi.fn() }));
// ALP-1033: no open card refund row owes a charge of these payments; the card plan's hold-back is the superseded one alone.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
  (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));
vi.mock("@/lib/lodge-capacity-lock", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/lodge-capacity-lock")),
  assertLodgeCapacityLockHeld: vi.fn(),
}));

// ALP-1099: the member-guest notifier, loaded lazily after the edit is saved. A
// getter, so a case can make the load itself fail; the match is wrapped so a case
// can owe a notice.
const mockMemberGuestNotifierLoads = vi.hoisted(() => vi.fn());
vi.mock("@/lib/member-guest-consent-notifications", () => ({
  get sendMemberGuestAddNotifications() {
    mockMemberGuestNotifierLoads();
    return vi.fn();
  },
  get sendMemberGuestWithdrawnNotifications() {
    mockMemberGuestNotifierLoads();
    return vi.fn();
  },
}));
vi.mock("@/lib/member-guest-add-policy", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-guest-add-policy");
  return {
    ...actual,
    matchMemberGuestNotificationRows: vi.fn(actual.matchMemberGuestNotificationRows),
  };
});

// ALP-1492 (`INV-LIFE-074`): the family notice's real dispatcher runs; only the
// send and the "who do we write to" lookup are doubles.
const familyNotice = vi.hoisted(() => ({ send: vi.fn(), recipients: vi.fn() }));
vi.mock("@/lib/email/family-booking", () => ({ sendFamilyMemberBookingAddedEmail: familyNotice.send }));
vi.mock("@/lib/member-guest-delegate", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-guest-delegate")),
  familyAdultDelegateResolver: { resolveNotificationRecipients: familyNotice.recipients },
}));

const mockPlanStripeRefundAllocation = vi.hoisted(() => vi.fn());
import type { OfficerWorkPartyCorrection } from "@/lib/booking-batch-work-party-correction";
import { NextRequest } from "next/server";
import { addGuestsInEditBooking } from "@/lib/__tests__/support/edit-booking-add-guests";
import { z } from "zod";
import { requireCalendarDate } from "@/lib/club-time";
import {
  MISSING_NIGHTLY_RATE_MESSAGE,
  MissingNightlyRateError,
  missingNightlyRateOfficerMessage,
} from "@/lib/policies/missing-nightly-rate";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { expectNothingWritten } from "./support/expect-nothing-written";
import { ORGANISER_REFUND_DEBT_STATES, primeOrganiserRefundDebt } from "./support/organiser-refund-debt-reread";
import { expectPrePersistedEditRefund, ownCardRefundPlan, OWN_CARD_REFUND_STATES, primeOwnCardRefund } from "./support/own-card-refund-outcome";

// #3123 (`INV-LOCK-004`) — the CLUB's day, resolved by the caller BEFORE it opens
// its transaction and threaded in. Pinned to the frozen clock's club day, so
// these fixtures answer exactly as they did while the guard read the club's zone
// for itself.
const FIXTURE_CLUB_DAY = requireCalendarDate("2026-07-01");

const mockTransaction = vi.fn();
const mockPaymentUpdate = vi.fn();
const mockMemberFindUnique = vi.fn();
const mockCreatePaymentIntent = vi.fn();
const mockFindOrCreateCustomer = vi.fn();
const mockCheckCapacity = vi.fn();
const mockCalculateBookingPrice = vi.fn();
const mockCalculatePromoDiscountForGuestRates = vi.fn();
const mockValidateAndCalculatePromoDiscount = vi.fn(async () => {
  const discount = mockCalculatePromoDiscountForGuestRates();
  return {
    discount: {
      adjustmentTargets: [],
      discountCents: discount?.discountCents ?? 0,
      priceAdjustmentCents:
        discount?.priceAdjustmentCents ?? -(discount?.discountCents ?? 0),
      freeNightsUsed: discount?.freeNightsUsed ?? 0,
      eligibleGuestCount: discount?.eligibleGuestCount ?? 0,
      allocations: discount?.allocations ?? [],
    },
    beneficiaryMemberIds: [],
  };
});
const mockAuth = vi.fn();
const mockRefundPaymentTransactions = vi.fn();
const mockApplyLocalRefundAllocation = vi.fn();
const mockUpsertPaymentIntentTransaction = vi.fn();
const mockPaymentTransactionUpdateMany = vi.fn();
const mockEnqueuePaymentIntentCancellationRecovery = vi.fn();
/**
 * #3341: the ledger read `queueSupersededAdditionalIntentCancellationRows` makes
 * for the live ADDITIONAL asks a mint retires. PR #543 added this double as a
 * bare `[]`, which made the supersede a no-op in every case here; `[]` is honest
 * only while the fixture carries no live ask, and the carry case below answers
 * it with the row it retires.
 */
const mockSupersedeRead = vi.fn();
const mockRunPaymentRecoveryOperationNow = vi.fn();
// #3653: the organiser child refund's post-commit lookup of its own debt.
const mockRecoveryOperationFindUnique = vi.fn().mockResolvedValue(null);
const mockProcessPaymentRecoveryOperations = vi.fn();
const mockEnqueueBookingModificationRefundRecovery = vi.fn();
const mockMarkBookingModificationRefundRecoverySucceeded = vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(async () => ({ count: 1 }));
// #4992: a refused or part-made own-card refund re-plans the edit's pre-persisted row.
const mockRecoveryOperationUpdateMany = vi.fn<(...args: unknown[]) => Promise<{ count: number }>>(async () => ({ count: 1 }));
const mockEnqueueAdditionalPaymentIntentRecovery = vi.fn();
const mockLoadCancellationPolicy = vi.fn();
const mockAssertLinkedBookingMembersCanBeBooked = vi.fn().mockResolvedValue(undefined);
const mockGetBookingGuestValidationErrorResponse = vi.fn(
  (error: { message: string }): Record<string, unknown> => ({
    error: error.message,
  })
);
const mockEnqueueXeroBookingInvoiceOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_booking", message: "queued" });
const mockEnqueueXeroBookingInvoiceUpdateOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_booking_update", message: "queued" });
const mockEnqueueXeroSupplementaryInvoiceOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_supplementary", message: "queued" });
const mockEnqueueXeroModificationCreditNoteOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_mod_credit_note", message: "queued" });
const mockEnqueueXeroRefundCreditNoteOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_refund_credit_note", message: "queued" });
const mockEnqueueXeroModificationAccountCreditNoteOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_mod_account_credit_note", message: "queued" });
const mockKickQueuedXeroOutboxOperationsIfConnected = vi.fn().mockResolvedValue(null);
const mockRecordSkippedXeroBookingInvoiceUpdateOperation = vi.fn().mockResolvedValue({ queueOperationId: "op_skip", message: "skipped" });
const mockReconcileAdultMemberHostingReviewWithSiblings = vi
  .fn()
  .mockResolvedValue(undefined);

const mockBookingGuestValidationError = class BookingGuestValidationError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
};

// #3599: the credit rows' ledger lines are posted by one sync, proved in its own
// suites and against Postgres; this suite tests what it always tested.
// #3582: an edit's and a review closure's ledger lines are posted by one sync,
// proved in its own suites and against Postgres; this suite tests what it
// always tested.
// #5061 follow-up: no capture here is disputed; the edit's hold is proved in
// `stripe-dispute-edit.realdb.test.ts`.
vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  paymentDisputedCaptureCents: async () => ({ cents: 0, disputes: [] }),
}));
vi.mock("@/lib/booking-ledger-modification-sync", () => ({
  postModificationLedgerLines: vi.fn().mockResolvedValue(undefined),
  postReviewClosureLedgerLines: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/booking-ledger-credit-sync", () => ({
  syncBookingLedgerCredits: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()),
);
vi.mock("@/lib/prisma", () => ({
  prisma: {
    refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
    manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })), findMany: vi.fn().mockResolvedValue([]) },
    paymentRecoveryOperation: {
      findUnique: (...args: unknown[]) => mockRecoveryOperationFindUnique(...args),
      updateMany: (...args: unknown[]) => mockRecoveryOperationUpdateMany(...args),
      // #3954: no increase is waiting on its mint's recovery for a reduction to net off.
      findMany: vi.fn(async () => []),
    },
    $transaction: (...args: unknown[]) => {
      const fn = args[0];
      if (typeof fn === "function") return (mockTransaction as (cb: unknown) => unknown)(fn);
      return Promise.resolve();
    },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    booking: {
      // The ordinary-edit Xero lock-date guard's advisory pre-transaction
      // read (#1729); null skips the guard (the in-transaction re-read owns
      // the 404).
      findUnique: vi.fn().mockResolvedValue(null),
    },
    payment: {
      update: mockPaymentUpdate,
      // #3980: an edit that read no invoice link claims the payment row.
      updateMany: vi.fn(async () => ({ count: 1 })),
      // #4036: with no stored customer, the door resolves the booking owner's
      // as the recovery runner does (`readAskMintPayment`, `resolveAskCustomerId`).
      findUnique: vi.fn(async () => ({
        additionalAmountCents: 0,
        additionalPaymentStatus: null,
        stripeCustomerId: null,
        booking: {
          organisationId: null,
          member: { id: "m1", email: "alice@example.com", firstName: "Alice", lastName: "Member" },
          organisation: null,
        },
      })),
    },
    paymentTransaction: {
      updateMany: mockPaymentTransactionUpdateMany,
      findMany: (...args: unknown[]) => mockSupersedeRead(...args),
      // #3954 round 7: the door re-reads its new intent (`isMintedAskStillLive`).
      findUnique: vi.fn().mockResolvedValue({ status: "PENDING", withdrawnAt: null }),
    },
    member: {
      findUnique: mockMemberFindUnique,
      findMany: vi.fn(async () => []),
    },
    notificationPreference: { findMany: vi.fn(async () => []) },
    memberFieldsSettings: { findUnique: vi.fn(async () => null) },
  },
}));

// #4518 (M6b): a joiner's R05 posts on PostgreSQL (`organiser-child-refund.realdb.test.ts`); here, that the door hands its debt over.
const childRefundDoor = vi.hoisted(() => ({ postOrganiserChildRefundObligation: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("@/lib/organiser-child-refund-obligation", () => childRefundDoor);
// #4516 (M4d): a hand-back's R05 is the journal's (`member-money-hand-backs.test.ts`); here, that the edit asks for it.
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postHandBackObligation: vi.fn(async () => null),
  postUnjournaledBookingCreditApplications: vi.fn(async () => {}),
  postMemberCreditGrant: vi.fn(async () => null),
}));
const { mockProcessWaitlist } = vi.hoisted(() => ({ mockProcessWaitlist: vi.fn(async (...args: unknown[]) => void args) }));
vi.mock("@/lib/waitlist", () => ({ processWaitlistForDates: mockProcessWaitlist }));

vi.mock("@/lib/auth", () => ({
  auth: mockAuth,
}));

vi.mock("@/lib/capacity", () => ({
  checkCapacity: mockCheckCapacity,
  checkCapacityForGuestRanges: mockCheckCapacity,
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/pricing", () => ({
  calculateBookingPrice: mockCalculateBookingPrice,
}));

// #2363: the save path now consults the minimum-stay policy set for non-admin
// actors. This suite is about money and mocks `@/lib/prisma` and `@/lib/pricing`
// down to the members it needs, so the real evaluator cannot run here (it reads
// `minimumStayPolicy` and `getStayNights`). A compliant answer keeps every case
// below on the subject it was written for; the enforcement itself is pinned in
// booking-batch-modification-minimum-stay.test.ts and modify-minimum-stay.test.ts.
vi.mock("@/lib/booking-policies", () => ({
  validateMinimumStay: vi
    .fn()
    .mockResolvedValue({ valid: true, violations: [] }),
  formatViolationsDetail: vi.fn(() => ""),
}));

vi.mock("@/lib/adult-member-hosting-review", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/adult-member-hosting-review");
  return {
    ...actual,
    reconcileAdultMemberHostingReviewWithSiblings: (...args: unknown[]) =>
      mockReconcileAdultMemberHostingReviewWithSiblings(...args),
  };
});

vi.mock("@/lib/change-fee", () => ({
  calculateChangeFee: vi.fn().mockReturnValue({ feeCents: 0 }),
}));

vi.mock("@/lib/cancellation", () => ({
  daysUntilDate: vi.fn().mockReturnValue(30),
  loadCancellationPolicy: (...args: unknown[]) => mockLoadCancellationPolicy(...args),
  getNonMemberHoldPolicy: vi.fn().mockResolvedValue({
    enabled: true,
    holdDays: 7,
    source: "default",
  }),
  calculateDualRefundAmounts: (
    paidAmountCents: number,
    _daysUntilCheckIn: number,
    policyRules: Array<{
      refundPercentage: number;
      creditRefundPercentage: number;
      fixedFeeCents?: number;
      creditFixedFeeCents?: number;
    }>
  ) => {
    const tier = policyRules[0] ?? {
      refundPercentage: 0,
      creditRefundPercentage: 0,
      fixedFeeCents: 0,
      creditFixedFeeCents: 0,
    };
    return {
      cardRefundAmountCents: Math.max(
        0,
        Math.round((paidAmountCents * tier.refundPercentage) / 100) -
          (tier.fixedFeeCents ?? 0)
      ),
      cardRefundPercentage: tier.refundPercentage,
      creditRefundAmountCents: Math.max(
        0,
        Math.round((paidAmountCents * tier.creditRefundPercentage) / 100) -
          (tier.creditFixedFeeCents ?? 0)
      ),
      creditRefundPercentage: tier.creditRefundPercentage,
    };
  },
  getNonMemberHoldDays: vi.fn().mockResolvedValue(7),
}));

vi.mock("@/lib/promo", () => ({
  calculatePromoDiscountForGuestRates: mockCalculatePromoDiscountForGuestRates,
  validateAndCalculatePromoDiscount: mockValidateAndCalculatePromoDiscount,
  validatePromoCodeRules: vi.fn().mockReturnValue(null),
  shouldPersistPromoRedemption: vi.fn().mockReturnValue(true),
  redeemPromoCode: vi.fn(),
  replacePromoRedemptionAllocations: vi.fn(),
  // #2299: the promo path row-locks each PromoCode it may charge or
  // refund before reading or writing any usage cap.
  lockPromoCodeRowsForUpdate: vi.fn(),
  lockAndRefreshPromoCodeUsage: vi.fn(
    async (_tx: unknown, promoCode: unknown) => promoCode
  ),
  deletePromoRedemptionAndAdjustCount: vi.fn(),
  releaseBookingPromoRedemptions: vi.fn().mockResolvedValue(0),
  // #3827: an edit stores the booker's order for the codes it keeps.
  writePromoApplicationOrder: vi.fn(),
  releasePromoRedemptions: vi.fn().mockResolvedValue(undefined),
  getMemberFreeNightsUsed: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/stripe", () => ({
  processRefund: vi.fn(),
  createPaymentIntent: mockCreatePaymentIntent,
  findOrCreateCustomer: mockFindOrCreateCustomer,
}));
vi.mock("@/lib/payment-transactions", () => ({
  PartialRefundError: class PartialRefundError extends Error {
    completedRefundCents = 0;
  },
  planStripeRefundAllocation: mockPlanStripeRefundAllocation,
  refundPaymentTransactions: (...args: unknown[]) =>
    mockRefundPaymentTransactions(...args),
  applyLocalRefundAllocation: (...args: unknown[]) =>
    mockApplyLocalRefundAllocation(...args),
  upsertPaymentIntentTransaction: (...args: unknown[]) =>
    mockUpsertPaymentIntentTransaction(...args),
  // #4442: the mint's queue takes the Payment row; nothing to wait on here.
  lockPaymentForRefundedTotal: vi.fn(),
  // #5290 (PR #5650 review): the raise's intentless-row writer; the realdb suites prove what it writes.
  seedUnevidencedCardCapture: vi.fn(async () => null),
}));
vi.mock("@/lib/payment-recovery", () => ({
  enqueuePaymentIntentCancellationRecovery: (...args: unknown[]) =>
    mockEnqueuePaymentIntentCancellationRecovery(...args),
  // The supersede's immediate cancel. Omitted, vitest's missing-export throw
  // fired inside the minter's try/catch and read as a failed mint (#3341).
  runPaymentRecoveryOperationNow: (...args: unknown[]) =>
    mockRunPaymentRecoveryOperationNow(...args),
  processPaymentRecoveryOperations: (...args: unknown[]) =>
    mockProcessPaymentRecoveryOperations(...args),
  enqueueBookingModificationRefundRecovery: (...args: unknown[]) =>
    mockEnqueueBookingModificationRefundRecovery(...args),
  // #4992: the edit's own close of its pre-persisted card refund row.
  markBookingModificationRefundRecoverySucceeded: (...args: unknown[]) =>
    mockMarkBookingModificationRefundRecoverySucceeded(...args),
  enqueueAdditionalPaymentIntentRecovery: (...args: unknown[]) =>
    mockEnqueueAdditionalPaymentIntentRecovery(...args),
}));

vi.mock("@/lib/audit", () => ({
  logAudit: vi.fn(),
}));

vi.mock("@/lib/email", () => ({
  sendBookingModifiedEmail: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/chore-cleanup", () => ({
  cleanupChoreAssignmentsForDateChange: vi.fn().mockResolvedValue({
    choreWarnings: [],
  }),
  cleanupChoreAssignmentsForGuestStayRanges: vi.fn().mockResolvedValue({
    choreWarnings: [],
  }),
}));

vi.mock("@/lib/xero-supplementary-invoices", () => ({
  createXeroSupplementaryInvoice: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-modification-credit-notes", () => ({
  createXeroCreditNoteForModification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: mockEnqueueXeroBookingInvoiceOperation,
  enqueueXeroBookingInvoiceUpdateOperation: mockEnqueueXeroBookingInvoiceUpdateOperation,
  enqueueXeroModificationCreditNoteOperation: mockEnqueueXeroModificationCreditNoteOperation,
  enqueueXeroRefundCreditNoteOperation: mockEnqueueXeroRefundCreditNoteOperation,
  enqueueXeroModificationAccountCreditNoteOperation: mockEnqueueXeroModificationAccountCreditNoteOperation,
  kickQueuedXeroOutboxOperationsIfConnected: mockKickQueuedXeroOutboxOperationsIfConnected,
  recordSkippedXeroBookingInvoiceUpdateOperation: mockRecordSkippedXeroBookingInvoiceUpdateOperation,
}));
// #5288: an edit's primary invoice is queued only while the Xero module is on
// (`queueEditPrimaryInvoice`); these route tests run with it on.
vi.mock("@/lib/xero-invoicing-guard", () => ({ isXeroInvoicingEnabled: vi.fn(async () => true) }));
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({
  enqueueXeroSupplementaryInvoiceOperation: mockEnqueueXeroSupplementaryInvoiceOperation,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/age-tier-schema", () => ({
  ageTierEnum: z.enum(["INFANT", "CHILD", "YOUTH", "ADULT", "NOT_APPLICABLE"]),
  bookableAgeTierEnum: z.enum(["INFANT", "CHILD", "YOUTH", "ADULT"]),
}));

vi.mock("@/lib/booking-guests", () => {
  return {
    assertLinkedBookingMembersCanBeBooked: mockAssertLinkedBookingMembersCanBeBooked,
    BookingGuestValidationError: mockBookingGuestValidationError,
    getBookingGuestValidationErrorResponse: mockGetBookingGuestValidationErrorResponse,
    normalizeBookingGuestInputs: vi.fn((guests: unknown) => guests),
    // MG3 (#2308) C1: `markCrossFamilyGuestsOnBooking` re-derives the D-8 marker
    // over the WHOLE proposed party from this function. These fixtures are about
    // pricing/payment rather than family boundaries, and were written when every
    // member-linked guest in them was family scope, so an empty boundary states
    // that assumption explicitly. The C1 behaviour itself is covered by
    // `member-guest-cross-family-refusals.test.ts` and by the source contract in
    // `review-findings-contracts.test.ts`.
    computeMemberGuestBoundary: vi.fn().mockResolvedValue({
      scopeByMemberId: new Map(),
      beyondFamilyMemberIds: [],
    }),
    resolveLinkedBookingMembers: vi.fn().mockResolvedValue([]),
    // MG2 (#2307): the batch path resolves through the boundary-carrying
    // variant now; an empty boundary means "every guest is family scope".
    resolveLinkedBookingMembersWithBoundary: vi.fn().mockResolvedValue({
      members: new Map(),
      boundary: { scopeByMemberId: new Map(), beyondFamilyMemberIds: [] },
    }),
  };
});

vi.mock("@/lib/booking-member-guest-subscriptions", () => ({
  findUnpaidMemberGuestNames: vi.fn().mockResolvedValue([]),
}));

function makeBooking(overrides: Record<string, unknown> = {}) {
  const booking = {
    id: "bk1",
    memberId: "m1",
    checkIn: new Date("2026-08-20"),
    checkOut: new Date("2026-08-22"),
    status: "PAID",
    totalPriceCents: 5000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    finalPriceCents: 5000,
    hasNonMembers: false,
    nonMemberHoldUntil: null,
    guests: [
      {
        id: "g1",
        bookingId: "bk1",
        firstName: "Alice",
        lastName: "Member",
        ageTier: "ADULT",
        isMember: true,
        memberId: "m1" as string | null,
        priceCents: 5000,
      },
    ],
    payment: {
      id: "pay_1",
      bookingId: "bk1",
      amountCents: 5000,
      source: "STRIPE",
      status: "SUCCEEDED",
      stripePaymentIntentId: "pi_original" as string | null,
      xeroInvoiceId: "inv_primary",
      stripeCustomerId: null,
      refundedAmountCents: 0,
      changeFeeCents: 0,
      additionalAmountCents: 0,
      additionalPaymentStatus: null,
    },
    member: {
      id: "m1",
      email: "alice@example.com",
      firstName: "Alice",
      lastName: "Member",
    },
    promoRedemptions: [],
    ...overrides,
  };
  return {
    ...booking,
    guests: reconcilingNightRows(booking, booking.guests),
  };
}

/**
 * Give every fixture guest stored night rows that reconcile with their total
 * (#3166), unless the case supplied its own.
 *
 * A whole-guest operation can reconcile these historical rows to the stored
 * guest total. Since #3277 an operation that consumes individual nights needs
 * `SOLD` or `OFFICER_PRICED` provenance; those tests opt in explicitly through
 * `withSoldNightProvenance`. Cases that genuinely mean unreadable history pass
 * `nights` themselves, which this leaves untouched.
 *
 * The rows are an even split with the remainder on the first night, so they sum
 * to the stored total EXACTLY — an approximate split would not reconcile, and a
 * fixture that parks silently would take every assertion below down with it.
 */
function reconcilingNightRows<G extends Record<string, unknown>>(
  booking: { checkIn: Date; checkOut: Date },
  guests: G[],
): G[] {
  return guests.map((guest) => {
    if (Array.isArray(guest.nights)) {
      return {
        ...guest,
        nights: guest.nights.map((night) => ({
          priceSource: "UNKNOWN" as const,
          ...(night as Record<string, unknown>),
        })),
      };
    }
    const start = (guest.stayStart ?? booking.checkIn) as Date;
    const end = (guest.stayEnd ?? booking.checkOut) as Date;
    const nights: Date[] = [];
    for (
      let day = new Date(start.getTime());
      day < end;
      day = new Date(day.getTime() + 86_400_000)
    ) {
      nights.push(new Date(day.getTime()));
    }
    const total = (guest.priceCents as number | undefined) ?? 0;
    const base = nights.length === 0 ? 0 : Math.floor(total / nights.length);
    return {
      ...guest,
      nights: nights.map((stayDate, index) => ({
        stayDate,
        priceCents: index === 0 ? total - base * (nights.length - 1) : base,
        priceSource: "EVEN_SPLIT" as const,
      })),
    };
  });
}

function withSoldNightProvenance<T>(booking: T): T {
  const guests = (booking as {
    guests: Array<{ nights: Array<{ priceSource: string }> }>;
  }).guests;
  for (const guest of guests) {
    for (const night of guest.nights) night.priceSource = "SOLD";
  }
  return booking;
}

function makeTx(booking: ReturnType<typeof makeBooking>) {
  const createdGuests: Array<Record<string, unknown>> = [];

  return {
    // #1881 — the batch service now takes the global lock(1) via $executeRaw.
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    // #2299 — the promo path row-locks each PromoCode it may charge or refund
    // before reading or writing any cap. Since #2289 that lock is
    // `$executeRaw`SELECT 1 … FOR UPDATE``: a constant, never a raw read.
    $queryRaw: vi.fn().mockResolvedValue([]),
    lodge: {
      findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }),
    },
    // #1982: default lodge capacity is a self-healed DB override.
    lodgeSettings: { findUnique: async () => ({ capacity: 100 }) },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    booking: {
      findUnique: vi.fn().mockResolvedValue(booking),
      update: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...booking,
          ...data,
          guests: [...booking.guests, ...createdGuests],
          payment: booking.payment,
        })
      ),
    },
    bookingGuest: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
        const guest = { id: "g2", ...data };
        createdGuests.push(guest);
        return Promise.resolve(guest);
      }),
      update: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
    },
    // Per-night stay rows (issue #713) re-synced on every guest write.
    // #3276: the night adjustment build-up writer reads and rewrites these.
    bookingGuestNightAdjustment: {
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingGuestNight: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    groupDiscountSetting: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // #3954: no increase is waiting on its mint's recovery for a reduction to net off.
    paymentRecoveryOperation: { findMany: vi.fn(async () => []) },
    refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
    manualRefundTask: {
      // #3827 (`INV-PAY-117`): no open edit refund hand-back on file.
      aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })),
      findFirst: vi.fn().mockResolvedValue(null),
      // #4516 (M4d): the internet-banking reduction's task, read back for its R05.
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "hand-back-1", amountCents: 5000 }),
      // No edit raises a review since #4317; kept so a case asserting that
      // nothing was created reads a real double.
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "task_1" }),
      // #3827 (D-3813-6): an internet-banking reduction's officer refund task.
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingModification: {
      create: vi.fn().mockResolvedValue({ id: "mod_1" }),
    },
    bookingRequest: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    promoRedemption: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue(null),
      delete: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue(undefined),
    },
    promoCode: (() => {
      const FREE100 = {
        id: "promo_1",
        code: "FREE100",
        type: "PERCENTAGE",
        valueCents: null,
        percentOff: 100,
        freeNights: null,
        active: true,
        validFrom: null,
        validUntil: null,
        maxRedemptions: null,
        currentRedemptions: 0,
        membersOnly: false,
        singleUse: false,
        assignments: [],
      };
      return {
        update: vi.fn().mockResolvedValue(undefined),
        findUnique: vi.fn().mockResolvedValue(FREE100),
        // #3827: an applied code is resolved by code, then re-read by id under
        // its lock — both reads answer with the same row here.
        findMany: vi.fn().mockResolvedValue([FREE100]),
      };
    })(),
    choreAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
      delete: vi.fn().mockResolvedValue(undefined),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    payment: {
      update: vi.fn().mockResolvedValue(undefined),
      // #3980: an edit that read no invoice link claims the payment row.
      updateMany: vi.fn(async () => ({ count: 1 })),
      // #4442: the mint's queue re-reads the live ask it carries on this transaction - the fixture's own mirror.
      findUnique: vi.fn(async () => booking.payment ?? null),
      upsert: vi.fn().mockResolvedValue({
        id: booking.payment?.id ?? "pay_zero",
        amountCents: 0,
        status: "SUCCEEDED",
      }),
    },
    memberCredit: {
      findUnique: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockResolvedValue({ id: "credit_1" }),
      update: vi.fn().mockResolvedValue({ id: "credit_1" }),
      // F1 (#1887): applyLifecycleTransitions now reads the applied-credit
      // ledger for every pre-payment modification (status-gated, not the payment
      // mirror). These fixtures carry no applied credit, so the aggregate nets to
      // 0 and the clamp stays a no-op.
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: 0 } }),
    },
    paymentTransaction: {
      // #4442: the supersede's read of the live asks now runs in the mint's
      // queue transaction; it is answered by the suite's ledger as before.
      findMany: vi.fn((args: { where?: { stripePaymentIntentId?: { not?: unknown } } }) =>
        args?.where?.stripePaymentIntentId?.not !== undefined ? mockSupersedeRead(args) : Promise.resolve([]),
      ),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    season: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: "season_1",
          startDate: new Date("2026-04-01"),
          endDate: new Date("2026-10-31"),
          // Membership-type-keyed rates (#1930, E4). calculateBookingPrice is
          // mocked in this suite, so the values are inert; the shape must match
          // so toSeasonRateData does not crash.
          membershipTypeRates: [
            {
              membershipTypeId: "type-full",
              ageTier: "ADULT",
              pricePerNightCents: 2500,
            },
            {
              membershipTypeId: "type-nonmember",
              ageTier: "ADULT",
              pricePerNightCents: 5000,
            },
          ],
        },
      ]),
    },
    // Rate resolver (#1930, E4) delegates.
    member: { findMany: vi.fn().mockResolvedValue([]) },
    seasonalMembershipAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    membershipType: {
      findMany: vi.fn().mockResolvedValue([
        { id: "type-nonmember", key: "NON_MEMBER" },
        { id: "type-full", key: "FULL" },
      ]),
    },
  };
}

/**
 * A `calculateBookingPrice` double that prices EXACTLY the nights it is handed,
 * at a per-night rate that depends only on whether the guest is a member, and
 * returns each amount attached to the night it belongs to.
 *
 * The in-progress cases below used to hand this mock a canned answer per call, in
 * call order: guest 1's old window, guest 1's new window, then the added guest.
 * #2756 made the planner price the whole PARTY in one pass per window rather than
 * one pass per guest — the group discount depends on how many people are in the
 * lodge that night, which a per-guest call can never see — and read each guest's
 * slice back out BY NIGHT. So a canned answer per call now describes neither the
 * right number of calls nor the right nights. Deriving the answer from the input
 * fixes both and changes no arithmetic: these fixtures are flat-rate bookings
 * whose stored totals divide exactly, and the rates are the ones the canned
 * answers already implied (2500 a night for the member, 3000 for the non-member
 * guest being added).
 */
function pricesNightsHandedIn(memberRateCents: number, nonMemberRateCents: number) {
  return (
    checkIn: Date,
    checkOut: Date,
    guests: Array<{ isMember?: boolean; nights?: ReadonlyArray<Date> | null }>,
  ) => {
    const breakdowns = guests.map((guest) => {
      const nights =
        guest.nights && guest.nights.length > 0
          ? [...guest.nights]
          : eachNightBetween(checkIn, checkOut);
      const rateCents = guest.isMember ? memberRateCents : nonMemberRateCents;
      return {
        priceCents: nights.length * rateCents,
        perNightCents: nights.map(() => rateCents),
        nightDates: nights,
      };
    });
    return {
      guests: breakdowns,
      totalPriceCents: breakdowns.reduce((sum, g) => sum + g.priceCents, 0),
    };
  };
}

/** `[checkIn, checkOut)` as nights — half-open, the departure morning excluded. */
function eachNightBetween(checkIn: Date, checkOut: Date): Date[] {
  const nights: Date[] = [];
  for (
    let night = new Date(checkIn.getTime());
    night < checkOut;
    night = new Date(night.getTime() + 86_400_000)
  ) {
    nights.push(new Date(night.getTime()));
  }
  return nights;
}

/**
 * #3232 (`INV-LOCK-004`): a caller that supplies the transaction owns the reads
 * that must happen before it opens — the member-guest policy, the
 * subscription-lockout mode and the Xero lock dates, the last of which is an
 * outbound HTTPS request on a cold cache. The service refuses a caller
 * transaction without them rather than doing that work under the caller's locks,
 * so every tx-mode case here hands them in. `not-applicable` is what a club with
 * the Xero module off, or no retroactive check-in, really resolves to.
 */
const TX_MODE_PRE_TRANSACTION = {
  memberGuestPolicy: { enabled: false, requiresConsent: false },
  subscriptionLockoutMode: "off",
  xeroLockDates: { kind: "not-applicable" },
  guestDietarySeeding: { seedFromProfile: false },
} as never;

describe("PUT /api/bookings/[id]/modify", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  mockPlanStripeRefundAllocation.mockImplementation(ownCardRefundPlan);
    mockCalculateBookingPrice.mockReset();
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });
    mockAuth.mockResolvedValue({
      user: { id: "m1", role: "MEMBER", accessRoles: [{ role: "USER" }], email: "alice@example.com" },
    });
    mockCheckCapacity.mockResolvedValue({
      available: true,
      minAvailable: 10,
      nightDetails: [],
    });
    mockMemberFindUnique.mockResolvedValue({
      id: "m1",
      email: "alice@example.com",
      firstName: "Alice",
    });
    mockFindOrCreateCustomer.mockResolvedValue({ id: "cus_new" });
    mockCreatePaymentIntent.mockResolvedValue({
      id: "pi_batch",
      client_secret: "pi_batch_secret",
    });
    mockPaymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
    mockEnqueuePaymentIntentCancellationRecovery.mockResolvedValue({
      id: "recovery_1",
    });
    mockSupersedeRead.mockResolvedValue([]);
    mockRunPaymentRecoveryOperationNow.mockResolvedValue("succeeded");
    mockEnqueueBookingModificationRefundRecovery.mockResolvedValue({
      id: "recovery_refund",
    });
    mockEnqueueAdditionalPaymentIntentRecovery.mockResolvedValue({
      id: "recovery_additional",
    });
    mockLoadCancellationPolicy.mockResolvedValue([
      {
        daysBeforeStay: 0,
        refundPercentage: 100,
        creditRefundPercentage: 100,
        fixedFeeCents: 0,
        creditFixedFeeCents: 0,
      },
    ]);
    mockProcessPaymentRecoveryOperations.mockResolvedValue({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      retried: 0,
      skipped: 0,
    });
    mockRefundPaymentTransactions.mockResolvedValue({
      refunds: [],
      totalRefundedAmountCents: 0,
    });
    mockUpsertPaymentIntentTransaction.mockResolvedValue(undefined);
    mockCalculatePromoDiscountForGuestRates.mockReturnValue({
      discountCents: 0,
      priceAdjustmentCents: 0,
      freeNightsUsed: 0,
    });
    mockAssertLinkedBookingMembersCanBeBooked.mockResolvedValue(undefined);
    mockGetBookingGuestValidationErrorResponse.mockImplementation((error: { message: string }) => ({
      error: error.message,
    }));
  });

  it("passes stored night prices to the pricing engine on batch edits (#1036)", async () => {
    const booking = makeBooking();
    (booking.guests as Array<Record<string, unknown>>)[0].nights = [
      { stayDate: new Date("2026-06-01"), priceCents: 2500, priceSource: "SOLD" },
      { stayDate: new Date("2026-06-02"), priceCents: 2500, priceSource: "SOLD" },
    ];
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    mockCalculateBookingPrice.mockImplementation(((_ci: unknown, _co: unknown, guests: unknown[]) => ({
      totalPriceCents: guests.length * 5000,
      guests: guests.map(() => ({
        priceCents: 5000,
        perNightCents: [2500, 2500],
        nightDates: [],
      })),
    })) as any);

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ addGuests: [{ firstName: "New", lastName: "Guest", ageTier: "ADULT", isMember: true }] }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });
    expect(response.status).toBe(200);

    const pricedGuestLists = mockCalculateBookingPrice.mock.calls.map(
      (call) => call[2] as Array<Record<string, unknown>>,
    );
    const fullPartyCall = pricedGuestLists.find((guests) =>
      guests?.some((guest) => guest.bookingGuestId === "g1"),
    );
    expect(fullPartyCall?.find((guest) => guest.bookingGuestId === "g1")).toEqual(
      expect.objectContaining({
        lockedNightPrices: [
          expect.objectContaining({ priceCents: 2500 }),
          expect.objectContaining({ priceCents: 2500 }),
        ],
      }),
    );
    // First test in the file: the route's dynamic import (grown by #2307's
    // member-guest modules) counts against this test's clock, like the two
    // 10_000 timeouts below.
  }, 10_000);

  it("tx-mode (#2525): runs the modification on the caller's tx and DEFERS post-commit", async () => {
    const booking = makeBooking();
    (booking.guests as Array<Record<string, unknown>>)[0].nights = [
      { stayDate: new Date("2026-06-01"), priceCents: 2500, priceSource: "SOLD" },
      { stayDate: new Date("2026-06-02"), priceCents: 2500, priceSource: "SOLD" },
    ];
    const tx = makeTx(booking);
    // Deliberately DO NOT stub mockTransaction: in tx-mode the service MUST run
    // the DB work on the supplied tx and must open NO transaction of its own — if
    // it did, the default mock returns undefined and the assertions below fail.
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 10000,
      guests: [
        { priceCents: 5000, perNightCents: [2500, 2500], nightDates: [] },
        { priceCents: 5000, perNightCents: [2500, 2500], nightDates: [] },
      ],
    });

    const { modifyBookingBatch } = await import(
      "@/lib/booking-batch-modification-service"
    );
    const result = await modifyBookingBatch({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      bookingId: "bk1",
      actor: { id: "m1", role: "USER" },
      input: {
        addGuests: [
          { firstName: "New", lastName: "Guest", ageTier: "ADULT", isMember: true },
        ],
      } as never,
      ipAddress: "127.0.0.1",
      tx: tx as never,
      preTransaction: TX_MODE_PRE_TRANSACTION,
    });

    // Ran inside the caller's transaction — the service opened NONE of its own.
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(tx.booking.update).toHaveBeenCalled();
    // Post-commit provider work is deferred, and the provider-derived fields are
    // null until the caller runs it.
    expect(typeof result.deferredPostCommit).toBe("function");
    expect(result.additionalPaymentClientSecret).toBeNull();
    expect(result.stripeRefundId).toBeNull();
    // The deferred thunk runs the post-commit work (idempotent, returns void).
    await expect(result.deferredPostCommit!()).resolves.toBeUndefined();
    // #4030: a member's own edit that adds a guest names them in the change email.
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail).mock.calls.at(-1)?.[0].addedGuests).toEqual([
      expect.objectContaining({ firstName: "New", lastName: "Guest" }),
    ]);
  }, 10_000);

  it("ALP-1219: a later after-commit step that throws does not lose the offer pass", async () => {
    const booking = makeBooking();
    Object.assign(booking.guests[0]!, { isMember: false, memberId: null });
    const tx = makeTx(booking);
    // The row the edit leaves behind, read last: the booking gave up its last night.
    const after = { ...booking, checkOut: new Date(booking.checkOut.getTime() - 86_400_000) };
    tx.booking.findUnique.mockImplementation(async (args: { select?: { originBookingRequest?: unknown } }) =>
      args.select?.originBookingRequest ? after : booking,
    );
    const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
    const result = await modifyBookingBatch({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      bookingId: "bk1",
      actor: { id: "m1", role: "USER" },
      input: { guestUpdates: [{ guestId: "g1", firstName: "Alicia", lastName: "Member" }] } as never,
      ipAddress: "127.0.0.1",
      tx: tx as never,
      preTransaction: TX_MODE_PRE_TRANSACTION,
    });
    expect(mockProcessWaitlist).not.toHaveBeenCalled();
    const { logAudit } = await import("@/lib/audit");
    vi.mocked(logAudit).mockImplementationOnce(() => {
      throw new Error("audit down");
    });
    await expect(result.deferredPostCommit!()).rejects.toThrow("audit down");
    expect(mockProcessWaitlist).toHaveBeenCalledTimes(1);
  });

  // #1771, ALP-1282: a stale overbooking stamp would suppress a legitimate cancel,
  // and a lost one lets a booking an officer let in be cancelled for being over.
  describe("the overbooking stamp", () => {
    const EARLIER = { capacityOverriddenAt: new Date("2026-06-01"), capacityOverriddenByMemberId: "officer" };
    const CLEARED = { capacityOverriddenAt: null, capacityOverriddenByMemberId: null };

    /** What the edit writes to the booking row, from a booking carrying an earlier stamp. */
    async function written(
      input: Record<string, unknown>,
      stored: Record<string, unknown> = {},
      officerWorkPartyCorrection?: OfficerWorkPartyCorrection,
    ) {
      const booking = makeBooking({ ...EARLIER, ...stored });
      Object.assign(booking.guests[0]!, { isMember: false, memberId: null });
      const tx = makeTx(booking);
      mockTransaction.mockImplementation((run: (client: typeof tx) => unknown) => run(tx));
      mockCalculateBookingPrice.mockImplementation(((_ci: unknown, _co: unknown, guests: unknown[]) => ({
        totalPriceCents: guests.length * 5000,
        guests: guests.map(() => ({ priceCents: 5000, perNightCents: [2500, 2500], nightDates: [] })),
      })) as any);
      const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
      await modifyBookingBatch({
        format: CLUB_FORMAT_TEST,
        todayAtClub: FIXTURE_CLUB_DAY,
        bookingId: "bk1",
        actor: { id: "second-officer", role: "ADMIN" },
        input: input as never,
        ipAddress: "127.0.0.1",
        ...(officerWorkPartyCorrection
          ? { officerWorkPartyCorrection, tx: tx as never, preTransaction: TX_MODE_PRE_TRANSACTION }
          : {}),
      });
      return tx.booking.update.mock.calls[0]![0].data;
    }

    it.each([
      ["a corrected name", { guestUpdates: [{ guestId: "g1", firstName: "Alicia", lastName: "Member" }] }],
      ["a saved credit choice", { applyCreditCents: 0 }],
    ])("is left alone by %s, which checks no beds", async (_what, input) => {
      const data = await written(input);
      expect(data.capacityOverriddenAt).toBeUndefined();
      expect(data.capacityOverriddenByMemberId).toBeUndefined();
    });

    // ALP-1384: it holds its beds, so no guest, night or bed was looked at.
    it("is left alone by an officer's work-party correction of a booking that holds its beds", async () => {
      const data = await written({ promoCodes: [] }, {}, { workPartyEventId: "wp1", promoCodeId: "wp-promo", direction: "remove" });
      expect(mockCheckCapacity).not.toHaveBeenCalled();
      expect(data.capacityOverriddenAt).toBeUndefined();
      expect(data.capacityOverriddenByMemberId).toBeUndefined();
    });

    // Set up by hand; what the officer date shift writes too. Nobody checked the new nights.
    it("is cleared by an officer's edit of a waitlisted booking, which holds no beds and checks none", async () => {
      const data = await written({ checkIn: "2026-08-24", checkOut: "2026-08-26" }, { status: "WAITLISTED", payment: null });
      expect(mockCheckCapacity).not.toHaveBeenCalled();
      expect(data).toMatchObject(CLEARED);
    });

    it("is cleared by an edit that fits, even one that also corrects a name", async () => {
      const addGuests = [{ firstName: "New", lastName: "Guest", ageTier: "ADULT", isMember: true }];
      expect(await written({ addGuests })).toMatchObject(CLEARED);
      expect(
        await written(
          { addGuests, guestUpdates: [{ guestId: "g1", firstName: "Alicia", lastName: "Member" }] },
          { status: "PAYMENT_PENDING", payment: null },
        ),
      ).toMatchObject(CLEARED);
    });

    it("is written afresh by an edit an officer lets in over capacity", async () => {
      mockCheckCapacity.mockResolvedValueOnce({
        available: false,
        minAvailable: -1,
        nightDetails: [{ date: new Date("2026-08-24"), availableBeds: -1, wholeLodgeHeld: false }],
      });
      const data = await written(
        { checkIn: "2026-08-24", checkOut: "2026-08-26", adminOverride: true, pricingMode: "recalculate", confirmOverCapacity: true },
      );
      expect(data).toMatchObject({ capacityOverriddenAt: expect.any(Date), capacityOverriddenByMemberId: "second-officer" });
      expect(data.capacityOverriddenAt).not.toEqual(EARLIER.capacityOverriddenAt);
    });
  });

  /**
   * #3232 D2: A WAIVED CHANGE FEE IS NOT AN UNMARKED ZERO.
   *
   * Nothing recorded that a waiver had happened — no flag, no reason — so "no fee
   * was due" and "we waived it because our own supervision rule compelled this
   * move" were the same 0 in the modification row, the audit trail and the Xero
   * leg. A treasurer reconciling change-fee income against the club setting had
   * nothing to reconcile against, and the dragged booking's history read as an
   * ordinary member-initiated edit to a booking the member never asked to move.
   */
  it("records that a waived change fee was WAIVED, and only when it was", async () => {
    async function runWith(waiveChangeFee: boolean, chargeableFeeCents: number) {
      const tx = makeTx(makeBooking());
      mockCalculateBookingPrice.mockReturnValue({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500], nightDates: [] }],
      });
      // WHAT THE MOVE WOULD ATTRACT IF NOBODY WAIVED IT. The waiver is only a
      // waiver against a fee that existed, so this is the variable the third case
      // below turns to zero (#3232 D2, fix round).
      const { calculateChangeFee } = await import("@/lib/change-fee");
      vi.mocked(calculateChangeFee).mockReturnValue({
        feeCents: chargeableFeeCents,
      } as never);
      const { logAudit } = await import("@/lib/audit");
      vi.mocked(logAudit).mockClear();
      const { modifyBookingBatch } = await import(
        "@/lib/booking-batch-modification-service"
      );
      const result = await modifyBookingBatch({
        format: CLUB_FORMAT_TEST,
        todayAtClub: FIXTURE_CLUB_DAY,
        bookingId: "bk1",
        actor: { id: "m1", role: "USER" },
        // A REAL DATE MOVE, because an edit that does not move the check-in never
        // reaches the fee band at all — which is exactly how the first version of
        // this test recorded a "waiver" of a fee that was never chargeable.
        input: { checkIn: "2026-08-24", checkOut: "2026-08-26" } as never,
        ipAddress: "127.0.0.1",
        tx: tx as never,
        preTransaction: TX_MODE_PRE_TRANSACTION,
        ...(waiveChangeFee ? { waiveChangeFee: true } : {}),
      });
      await result.deferredPostCommit!();
      const row = vi.mocked(tx.bookingModification.create).mock.calls[0]?.[0] as
        | { data: { newData: Record<string, unknown> } }
        | undefined;
      const audit = vi
        .mocked(logAudit)
        .mock.calls.find(
          (call) =>
            (call[0] as { action: string }).action === "booking.modify.batch",
        )?.[0] as { metadata: Record<string, unknown> } | undefined;
      return {
        newData: row?.data.newData,
        metadata: audit?.metadata,
        changeFeeCents: result.changeFeeCents,
      };
    }

    const waived = await runWith(true, 2_500);
    expect(waived.newData?.changeFeeWaived).toBe(true);
    expect(waived.newData?.changeFeeWaivedReason).toBe(
      "LINKED_MOVE_SUPERVISION_RULE",
    );
    expect(waived.metadata?.changeFeeWaived).toBe(true);
    expect(waived.metadata?.changeFeeWaivedReason).toBe(
      "LINKED_MOVE_SUPERVISION_RULE",
    );
    // The waiver reached the MONEY, not only the label beside it.
    expect(waived.changeFeeCents).toBe(0);

    // And ABSENT on an ordinary edit, so a query for waived fees is a query for
    // the key rather than a guess at which zeroes meant something.
    const ordinary = await runWith(false, 2_500);
    expect(ordinary.newData).toBeDefined();
    expect(ordinary.newData).not.toHaveProperty("changeFeeWaived");
    expect(ordinary.metadata).toBeDefined();
    expect(ordinary.metadata).not.toHaveProperty("changeFeeWaived");
    expect(ordinary.changeFeeCents).toBe(2_500);

    /*
      AND ABSENT WHERE THERE WAS NOTHING TO WAIVE (#3232 fix round).

      The flag is passed for every booking the linked move drags along, whatever
      that booking's own fee band says. Recording a waiver from the flag ALONE
      therefore over-counted exactly the number the field exists for — the one a
      treasurer reconciles against the club setting — and wrote "we waived it
      because our own supervision rule compelled this move" into the history of a
      booking that was never going to be charged anything. Same zero on the money
      either way, which is precisely why the marker has to come from the fee that
      was suppressed rather than from the request that asked.
    */
    const nothingToWaive = await runWith(true, 0);
    expect(nothingToWaive.changeFeeCents).toBe(0);
    expect(nothingToWaive.newData).toBeDefined();
    expect(nothingToWaive.newData).not.toHaveProperty("changeFeeWaived");
    expect(nothingToWaive.metadata).toBeDefined();
    expect(nothingToWaive.metadata).not.toHaveProperty("changeFeeWaived");
  }, 10_000);

  it("real service path preserves sparse added-guest nights and forwards both hosting approvals", async () => {
    const booking = withSoldNightProvenance(makeBooking());
    const tx = makeTx(booking);
    const sparseNight = new Date("2026-08-21T00:00:00.000Z");
    mockCalculateBookingPrice.mockImplementation(
      ((_checkIn: unknown, _checkOut: unknown, guests: Array<{ nights?: Date[] }>) => ({
        totalPriceCents: 8000,
        guests: guests.map((guest, index) =>
          index === 0
            ? {
                priceCents: 5000,
                perNightCents: [2500, 2500],
                nightDates: [
                  new Date("2026-08-20T00:00:00.000Z"),
                  new Date("2026-08-21T00:00:00.000Z"),
                ],
              }
            : {
                priceCents: 3000,
                perNightCents: [3000],
                nightDates: guest.nights ?? [],
              },
        ),
      })) as never,
    );

    const { modifyBookingBatch } = await import(
      "@/lib/booking-batch-modification-service"
    );
    const result = await modifyBookingBatch({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      bookingId: "bk1",
      actor: { id: "officer-1", role: "ADMIN" },
      input: {
        addGuests: [
          {
            firstName: "Sparse",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
            nights: ["2026-08-21"],
          },
        ],
      },
      approvedExceptionAdultMemberHostingDecision: {
        byMemberId: "officer-1",
        reason: "Approved adult-member hosting exception req-1.",
      },
      hostingCoverageOverride: {
        acknowledged: true,
        reason: "Confirmed alternate supervision plan.",
        strandedStateKey: `v1:${"a".repeat(64)}`,
      },
      ipAddress: "127.0.0.1",
      tx: tx as never,
      preTransaction: TX_MODE_PRE_TRANSACTION,
    });

    expect(result.priceDiffCents).toBe(3000);
    expect(tx.bookingGuestNight.createMany).toHaveBeenCalledWith({
      data: [
        {
          bookingGuestId: "g2",
          stayDate: sparseNight,
          priceCents: 3000,
          priceSource: "SOLD",
        },
      ],
    });
    expect(tx.bookingGuest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          stayStart: sparseNight,
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
          priceCents: 3000,
        }),
      }),
    );
    expect(mockReconcileAdultMemberHostingReviewWithSiblings).toHaveBeenCalledWith(
      "bk1",
      tx,
      expect.objectContaining({
        decision: {
          byMemberId: "officer-1",
          reason: "Approved adult-member hosting exception req-1.",
        },
        dependentCoverage: "ESCALATE",
        coverageActorMemberId: "officer-1",
        coverageChange: {
          cause: "OFFICER_OVERRIDE",
          actorMemberId: "officer-1",
          reason: "Confirmed alternate supervision plan.",
          strandedStateKey: `v1:${"a".repeat(64)}`,
        },
      }),
    );

    // #4030: an officer's edit (the path a finished-stay approval runs) names the
    // added guest in the change email, with their own nights since they stay
    // only part of the booking.
    await result.deferredPostCommit?.();
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail).mock.calls.at(-1)?.[0].addedGuests).toEqual([
      expect.objectContaining({
        firstName: "Sparse",
        lastName: "Guest",
        stayStart: sparseNight,
        stayEnd: new Date("2026-08-22T00:00:00.000Z"),
      }),
    ]);
  }, 10_000);

  it("#4030 review M6: the change email names an added guest with the nights actually priced", async () => {
    const booking = withSoldNightProvenance(makeBooking());
    const tx = makeTx(booking);
    const pricedNight = new Date("2026-08-21T00:00:00.000Z");
    // The engine prices the added guest for one night of the two asked for, so
    // the row is rewritten to that night's envelope after it is created.
    mockCalculateBookingPrice.mockImplementation(
      ((_checkIn: unknown, _checkOut: unknown, guests: unknown[]) => ({
        totalPriceCents: 8000,
        guests: guests.map((_guest, index) =>
          index === 0
            ? {
                priceCents: 5000,
                perNightCents: [2500, 2500],
                nightDates: [
                  new Date("2026-08-20T00:00:00.000Z"),
                  new Date("2026-08-21T00:00:00.000Z"),
                ],
              }
            : { priceCents: 3000, perNightCents: [3000], nightDates: [pricedNight] },
        ),
      })) as never,
    );
    const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
    const result = await modifyBookingBatch({
      format: CLUB_FORMAT_TEST,
      todayAtClub: FIXTURE_CLUB_DAY,
      bookingId: "bk1",
      actor: { id: "officer-1", role: "ADMIN" },
      input: {
        addGuests: [
          {
            firstName: "Late",
            lastName: "Arrival",
            ageTier: "ADULT",
            isMember: false,
            stayStart: "2026-08-20",
            stayEnd: "2026-08-22",
          },
        ],
      },
      ipAddress: "127.0.0.1",
      tx: tx as never,
      preTransaction: TX_MODE_PRE_TRANSACTION,
    });
    await result.deferredPostCommit?.();
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail).mock.calls.at(-1)?.[0].addedGuests).toEqual([
      expect.objectContaining({
        firstName: "Late",
        stayStart: pricedNight,
        stayEnd: new Date("2026-08-22T00:00:00.000Z"),
      }),
    ]);
  }, 10_000);

  it("allows identity-only edits on a quote-priced booking without repricing (#1099)", async () => {
    // A school booking's student names must be editable; the negotiated flat
    // price must not move. Identity-only edits skip the pricing engine, so
    // the quote guard lets them through.
    const booking = makeBooking({
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Teacher",
          lastName: "InCharge",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "School Child",
          lastName: "1",
          ageTier: "YOUTH",
          isMember: false,
          memberId: null,
          priceCents: 2500,
        },
      ],
    });
    const tx = makeTx(booking);
    tx.bookingRequest.findFirst.mockResolvedValue({ id: "req_1" });
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [{ guestId: "g2", firstName: "Aroha", lastName: "Ngata" }],
      }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    // The pricing engine never runs, so the negotiated basis cannot move.
    expect(mockCalculateBookingPrice).not.toHaveBeenCalled();
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();
    // Stored totals are echoed back unchanged.
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalPriceCents: booking.totalPriceCents,
          finalPriceCents: booking.finalPriceCents,
          discountCents: booking.discountCents,
        }),
      })
    );
    // The name update itself is applied.
    expect(tx.bookingGuest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "g2" },
        data: expect.objectContaining({ firstName: "Aroha", lastName: "Ngata" }),
      })
    );
  });

  it("identity-only edits preserve prices on ordinary bookings too (#1099)", async () => {
    // Unpaid booking: the pre-existing paid-name lock stays in force for
    // non-quoted bookings and is tested elsewhere.
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      payment: {
        id: "p1",
        bookingId: "bk1",
        amountCents: 5000,
        source: "STRIPE",
        status: "PENDING",
        stripePaymentIntentId: "pi_1",
        xeroInvoiceId: null,
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 2500,
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "Bob",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
        },
      ],
    });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [{ guestId: "g2", firstName: "Robert", lastName: "Smith" }],
      }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.priceDiffCents).toBe(0);
    expect(mockCalculateBookingPrice).not.toHaveBeenCalled();
  });

  it("echoes each stored night price back unchanged on an identity-only edit (#3031)", async () => {
    // THE CONTROL for the refusal below. `buildIdentityOnlyPricing` runs no
    // pricing at all: it hands back what is already stored, and those amounts
    // are written straight onto `BookingGuestNight` by the guest-sync step. So
    // "preserves the price" has to mean byte for byte, per night — an even split
    // of the guest total would reconcile just as well, which is why these nights
    // are deliberately unequal.
    //
    // The typo fix lands on the NON-MEMBER guest (a member-linked name is not
    // editable at all), and the assertion is over BOTH guests: an identity-only
    // edit must leave the untouched guest's history alone as well as the
    // renamed one's.
    const memberNights = [
      { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 1000 },
      { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 1500 },
    ];
    const guestNights = [
      { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 900 },
      { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 1600 },
    ];
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      payment: {
        id: "p1",
        bookingId: "bk1",
        amountCents: 5000,
        source: "STRIPE",
        status: "PENDING",
        stripePaymentIntentId: "pi_1",
        xeroInvoiceId: null,
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 2500,
          nights: memberNights,
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "Bob",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
          nights: guestNights,
        },
      ],
    });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [{ guestId: "g2", firstName: "Robert", lastName: "Smith" }],
      }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    expect(mockCalculateBookingPrice).not.toHaveBeenCalled();
    expect(tx.bookingGuestNight.createMany).toHaveBeenCalledWith({
      data: [
        { bookingGuestId: "g1", stayDate: memberNights[0].stayDate, priceCents: 1000, priceSource: "UNKNOWN" },
        { bookingGuestId: "g1", stayDate: memberNights[1].stayDate, priceCents: 1500, priceSource: "UNKNOWN" },
      ],
    });
    expect(tx.bookingGuestNight.createMany).toHaveBeenCalledWith({
      data: [
        { bookingGuestId: "g2", stayDate: guestNights[0].stayDate, priceCents: 900, priceSource: "UNKNOWN" },
        { bookingGuestId: "g2", stayDate: guestNights[1].stayDate, priceCents: 1600, priceSource: "UNKNOWN" },
      ],
    });
  });

  it("refuses an identity-only edit whose night rows arrived without their price (#3031)", async () => {
    // The prohibited answer is `?? 0` — and this echo carried one, on an edit
    // whose entire promise is that it changes no money. A night loaded without
    // its price is a SELECT that did not ask for it, and defaulting would
    // replace a real sold price with a magic zero that the NEXT edit reads back
    // as evidence the member paid nothing (INV-MOD-028).
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      payment: {
        id: "p1",
        bookingId: "bk1",
        amountCents: 5000,
        source: "STRIPE",
        status: "PENDING",
        stripePaymentIntentId: "pi_1",
        xeroInvoiceId: null,
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 2500,
          nights: [
            { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 1000 },
            { stayDate: new Date("2026-08-21T00:00:00.000Z") },
          ],
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "Bob",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
          nights: [
            { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 1250 },
            { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 1250 },
          ],
        },
      ],
    });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const { default: logger } = await import("@/lib/logger");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [{ guestId: "g2", firstName: "Robert", lastName: "Smith" }],
      }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    // #1888: an untyped failure does not leak its message to the client, so
    // WHICH failure it was is asserted against the log instead of the body —
    // otherwise this case is indistinguishable from any other 400 the route can
    // produce, including the one a mis-built fixture would cause.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        err: expect.objectContaining({
          message: expect.stringContaining(
            "was loaded without its stored sold price (#3031)",
          ),
        }),
      }),
      "Batch modify failed",
    );
    expect(tx.bookingGuestNight.createMany).not.toHaveBeenCalled();
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
  });

  it("blocks batch edits on a quote-priced booking (#1032)", async () => {
    // A booking converted from a school/public booking request keeps its
    // negotiated flat total; the batch edit path would reprice every guest
    // at season rates, so it refuses with an actionable message instead.
    const booking = makeBooking();
    const tx = makeTx(booking);
    tx.bookingRequest.findFirst.mockResolvedValue({ id: "req_1" });
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ addGuests: [{ firstName: "New", lastName: "Student", ageTier: "CHILD", isMember: false }] }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("negotiated booking-request price"),
    });
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  });

  it("returns the shared profile-required shape when added linked member guests are blocked", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    mockAssertLinkedBookingMembersCanBeBooked.mockRejectedValueOnce(
      new mockBookingGuestValidationError(
        "Some member guests need their details completed or confirmed before booking.",
        403
      )
    );
    mockGetBookingGuestValidationErrorResponse.mockReturnValueOnce({
      code: "GUEST_PROFILE_REQUIRED",
      error: "Some member guests need their details completed or confirmed before booking.",
      members: [
        {
          memberId: "guest-member-1",
          name: "Bob Jones",
          canCurrentUserResolve: true,
          needsOwnLoginConfirmation: false,
          missingFields: ["Date of Birth"],
          action: "complete_details",
        },
      ],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Jones",
            ageTier: "ADULT",
            isMember: true,
            memberId: "guest-member-1",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(403);
    const data = await response.json();
    expect(data).toMatchObject({
      code: "GUEST_PROFILE_REQUIRED",
      members: [
        expect.objectContaining({
          memberId: "guest-member-1",
          action: "complete_details",
        }),
      ],
    });
    expect(mockAssertLinkedBookingMembersCanBeBooked).toHaveBeenCalledWith(
      tx,
      expect.anything(),
      "m1",
      {
        actorRole: "USER",
        onBehalfOfMemberId: null,
        // MG2 (#2307, D-8): the batch path now names which added members sit
        // beyond the family boundary; none here, so the list is empty.
        crossFamilyMemberIds: [],
      }
    );
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  }, 10_000);

  it("rejects batch add when a linked member is already booked elsewhere", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    tx.bookingGuest.findMany.mockResolvedValue([
      {
        id: "existing-guest",
        memberId: "guest-member-1",
        firstName: "Bob",
        lastName: "Jones",
        stayStart: null,
        stayEnd: null,
        nights: [],
        member: { firstName: "Bob", lastName: "Jones" },
        booking: {
          id: "existing-booking",
          memberId: "other-owner",
          status: "CONFIRMED",
          checkIn: booking.checkIn,
          checkOut: booking.checkOut,
          member: { firstName: "Other", lastName: "Owner" },
          guests: [
            { id: "existing-owner", memberId: "other-owner" },
            { id: "existing-guest", memberId: "guest-member-1" },
          ],
        },
      },
    ]);

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Jones",
            ageTier: "ADULT",
            isMember: true,
            memberId: "guest-member-1",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(409);
    const body = (await response.json()) as {
      code: string;
      conflicts: Record<string, unknown>[];
    };
    expect(body.code).toBe("BOOKING_MEMBER_NIGHT_CONFLICT");
    // #2250 at the route boundary: the actor owns bk1 and is neither the
    // clashing guest nor an admin, so the 409 names nothing about the OTHER
    // booking — not its id, owner, status, stay dates, or guest row. All they
    // get is who in their own party clashes and on which of their own nights.
    expect(body.conflicts).toEqual([
      {
        memberId: "guest-member-1",
        memberName: "Bob Jones",
        conflictingNights: expect.any(Array),
        isOwnBooking: false,
        canOpenBooking: false,
        canSelfRemove: false,
        isSelfGuest: false,
      },
    ]);
    const serialised = JSON.stringify(body);
    expect(serialised).not.toContain("existing-booking");
    expect(serialised).not.toContain("existing-guest");
    expect(serialised).not.toContain("Other Owner");
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  }, 10_000);

  it("stores the itemised lines behind the delta, summing to priceDiffCents (#3530)", async () => {
    // Alice holds two sold nights at 2500; Bob is added for the same two
    // nights at 5000. The rows the edit WRITES are re-read for the after side,
    // so the fake answers that one re-read with what the write left behind.
    const booking = makeBooking({
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 5000,
          rateMembershipTypeId: "rt-member",
          nights: [
            { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500, priceSource: "SOLD" },
            { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500, priceSource: "SOLD" },
          ],
        },
      ],
    });
    const tx = makeTx(booking);
    const writtenRows = [
      {
        id: "g1",
        firstName: "Alice",
        lastName: "Member",
        ageTier: "ADULT",
        isMember: true,
        rateMembershipTypeId: "rt-member",
        nights: [
          { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
          { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
        ],
      },
      {
        id: "g2",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        rateMembershipTypeId: "rt-non-member",
        nights: [
          { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 5000 },
          { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 5000 },
        ],
      },
    ];
    (tx.bookingGuest.findMany as ReturnType<typeof vi.fn>).mockImplementation(
      async (args: { select?: { nights?: unknown } }) =>
        args?.select?.nights ? writtenRows : [],
    );

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    // #3531: the breakdown carries the nights it priced, so the evidence gate
    // judges Alice as UNTOUCHED (kept nights) rather than as removed.
    const nightDates = [new Date("2026-08-20T00:00:00.000Z"), new Date("2026-08-21T00:00:00.000Z")];
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500], nightDates },
          { priceCents: 10000, perNightCents: [5000, 5000], nightDates },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500], nightDates }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000], nightDates }],
      });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }],
      }),
    });
    const response = await PUT(request, { params: Promise.resolve({ id: "bk1" }) });
    expect(response.status).toBe(200);

    const created = (tx.bookingModification.create as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]?.data;
    expect(created.priceDiffCents).toBe(10000);
    const lines = created.priceLines as Array<{ amountCents: number }>;
    expect(lines.reduce((sum, line) => sum + line.amountCents, 0)).toBe(created.priceDiffCents);
    expect(lines).toEqual([
      expect.objectContaining({
        kind: "GUEST_NIGHTS",
        sign: 1,
        isMember: false,
        unitCents: 5000,
        nightCount: 2,
        guestCount: 1,
        startDate: "2026-08-20",
        endExclusive: "2026-08-22",
        guestNames: ["Bob Guest"],
        amountCents: 10000,
      }),
    ]);
  });

  it("an untouched guest with evenly-split rows does not park an edit that adds another guest (#3531 3a)", async () => {
    // Alice's two rows are an even split from an import - integers that sum to
    // her stored total but were never sold night by night. She is not touched:
    // the edit adds Bob. Her money does not move and her rows are rewritten at
    // the same cents with the same provenance, so nothing parks (D-3531-1).
    const booking = makeBooking({
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 5000,
          rateMembershipTypeId: "rt-member",
          nights: [
            { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500, priceSource: "EVEN_SPLIT" },
            { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500, priceSource: "EVEN_SPLIT" },
          ],
        },
      ],
    });
    const tx = makeTx(booking);
    const writtenRows = [
      { id: "g1", firstName: "Alice", lastName: "Member", ageTier: "ADULT", isMember: true, rateMembershipTypeId: "rt-member",
        nights: [
          { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
          { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
        ] },
      { id: "g2", firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false, rateMembershipTypeId: "rt-non-member",
        nights: [
          { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 5000 },
          { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 5000 },
        ] },
    ];
    (tx.bookingGuest.findMany as ReturnType<typeof vi.fn>).mockImplementation(
      async (args: { select?: { nights?: unknown } }) =>
        args?.select?.nights ? writtenRows : [],
    );
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    // The breakdown carries the nights it priced: the evidence gate reads each
    // guest's proposed night set off it to decide what an edit surrenders or
    // adds, so a breakdown without them would make Alice look REMOVED.
    const nightDates = [new Date("2026-08-20T00:00:00.000Z"), new Date("2026-08-21T00:00:00.000Z")];
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500], nightDates },
          { priceCents: 10000, perNightCents: [5000, 5000], nightDates },
        ],
      })
      .mockReturnValueOnce({ totalPriceCents: 5000, guests: [{ priceCents: 5000, perNightCents: [2500, 2500], nightDates }] })
      .mockReturnValueOnce({ totalPriceCents: 10000, guests: [{ priceCents: 10000, perNightCents: [5000, 5000], nightDates }] });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }],
      }),
    });
    const response = await PUT(request, { params: Promise.resolve({ id: "bk1" }) });
    expect(response.status).toBe(200);
    expect(tx.manualRefundTask.create).not.toHaveBeenCalled();

    const created = (tx.bookingModification.create as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]?.data;
    expect(created.priceDiffCents).toBe(10000);
    expect(created.priceLines).toEqual([
      expect.objectContaining({ kind: "GUEST_NIGHTS", sign: 1, guestNames: ["Bob Guest"], amountCents: 10000 }),
    ]);
    // Alice's rows are rewritten exactly as they were.
    type NightWrite = { bookingGuestId: string; priceCents: number; priceSource: string };
    const nightWrites = (tx.bookingGuestNight.createMany as ReturnType<typeof vi.fn>).mock.calls.flatMap(
      (call): NightWrite[] => (call[0] as { data: NightWrite[] }).data,
    );
    expect(nightWrites.filter((row) => row.bookingGuestId === "g1").map((row) => [row.priceCents, row.priceSource])).toEqual([
      [2500, "EVEN_SPLIT"],
      [2500, "EVEN_SPLIT"],
    ]);
  });

  /**
   * #3341 — THE MODIFY DOOR'S MINT -> SUPERSEDE -> ASK, OVER A LIVE ASK. The only
   * case in this file where a price increase meets an earlier unpaid extra: the
   * booking already owes $70 through `pi_old`, and adding a guest raises $100
   * more. The member owes $170, the new intent asks for all of it and records
   * the $70 it carried, and the real supersede queues `pi_old`'s cancellation.
   */
  it("carries an earlier unpaid ask into the new intent and retires the old one", async () => {
    const base = makeBooking();
    const booking = makeBooking({
      payment: {
        ...base.payment,
        additionalAmountCents: 7000,
        additionalPaymentStatus: "PENDING",
        additionalPaymentIntentId: "pi_old",
      },
    });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    mockSupersedeRead.mockResolvedValue([
      { id: "txn_old", stripePaymentIntentId: "pi_old", amountCents: 7000 },
    ]);
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }],
        }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.additionalAmountCents).toBe(17000);
    expect(mockCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 17000,
        metadata: expect.objectContaining({ type: "modification_additional" }),
      }),
    );
    expect(mockUpsertPaymentIntentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentIntentId: "pi_batch",
        amountCents: 17000,
        carriedAskCents: 7000,
      }),
    );
    expect(mockSupersedeRead).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ paymentId: "pay_1", stripePaymentIntentId: { not: "pi_batch" } }),
      }),
    );
    expect(mockEnqueuePaymentIntentCancellationRecovery).toHaveBeenCalledWith({
      bookingId: "bk1",
      paymentId: "pay_1",
      paymentTransactionId: "txn_old",
      paymentIntentId: "pi_old",
      amountCents: 7000,
      // #4442: queued in the mint's own transaction, beside its row.
      store: expect.anything(),
    });
  });

  // #3954 round 9: the same liveness that withholds the secret.
  it("MUTATION (round 9): an increase whose ask a reduction retired is not named as due in the member's email", async () => {
    const tx = makeTx(makeBooking());
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({ totalPriceCents: 5000, guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }] })
      .mockReturnValueOnce({ totalPriceCents: 10000, guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }] });
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.paymentTransaction.findUnique).mockResolvedValueOnce({ status: "FAILED", withdrawnAt: new Date("2026-07-01T00:00:00.000Z") } as never);
    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({ addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }] }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );
    const data = await response.json();

    expect(response.status).toBe(200);
    expect(mockCreatePaymentIntent).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 10000 }));
    expect(data).not.toHaveProperty("additionalPaymentClientSecret");
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ additionalAmountCents: 0, additionalPaymentMethod: undefined }),
      expect.anything(),
    );
  });

  it("creates an additional PaymentIntent when a paid booking increases in price", async () => {
    const booking = { ...makeBooking(), lodgeId: "lodge-1" };
    const tx = makeTx(booking);
    // ALP-1219: the row the edit leaves behind, read last: the booking gave up its last night.
    const after = { ...booking, checkOut: new Date(booking.checkOut.getTime() - 86_400_000) };
    tx.booking.findUnique.mockImplementation(async (args: { select?: { originBookingRequest?: unknown } }) =>
      args.select?.originBookingRequest ? after : booking,
    );

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);

    const data = await response.json();
    expect(data.additionalAmountCents).toBe(10000);
    expect(data).not.toHaveProperty("additionalPaymentClientSecret");

    expect(mockFindOrCreateCustomer).toHaveBeenCalledWith({
      email: "alice@example.com",
      name: "Alice Member",
      memberId: "m1",
      // #4036: resolved as the recovery runner resolves it, the owner's organisation included.
      organisationId: null,
    });

    expect(mockCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 10000,
        customerId: "cus_new",
        metadata: expect.objectContaining({
          bookingId: "bk1",
          type: "modification_additional",
          reason: "batch_modify_price_increase",
        }),
      })
    );

    expect(mockUpsertPaymentIntentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_1",
        paymentIntentId: "pi_batch",
        amountCents: 10000,
        stripeCustomerId: "cus_new",
      })
    );

    await Promise.resolve();
    expect(mockEnqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
      {
        bookingId: "bk1",
        priceDiffCents: 10000,
        changeFeeCents: 0,
        bookingModificationId: "mod_1",
      },
      {
        createdByMemberId: "m1",
        paymentIntentId: "pi_batch",
        waitForConfirmedAdditionalPayment: true,
        recordPayment: true,
      }
    );
    expect(mockKickQueuedXeroOutboxOperationsIfConnected).toHaveBeenCalledWith({ limit: 1 });
    // ALP-1219: the night it freed is offered, and only once the new ask is attached to the payment.
    expect(mockProcessWaitlist).toHaveBeenCalledExactlyOnceWith(
      { checkIn: after.checkOut, checkOut: booking.checkOut, lodgeId: booking.lodgeId },
      expect.anything(),
    );
    expect(mockProcessWaitlist.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockUpsertPaymentIntentTransaction.mock.invocationCallOrder[0]!,
    );
  });

  /*
    #3502 (owner decision, 6 Oct 2026): a booking paid wholly with credit is a
    $0 SUCCEEDED card-source payment. The batch door used to read
    `hasCapturedPayment`, find "nothing captured", and send the increase to a
    supplementary invoice - which, with Xero off, does not exist. It now asks
    the member's card, with or without Xero.
  */
  it.each([
    { label: "with Xero off (no primary invoice)", xeroInvoiceId: null },
    { label: "with an issued primary invoice", xeroInvoiceId: "inv_primary" },
  ])("asks a credit-paid ($0) booking's card when it grows, $label (#3502)", async ({ xeroInvoiceId }) => {
    const base = makeBooking();
    const booking = makeBooking({
      payment: {
        ...base.payment,
        amountCents: 0,
        creditAppliedCents: 5000,
        stripePaymentIntentId: null,
        xeroInvoiceId,
      },
    });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }],
        }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.additionalAmountCents).toBe(10000);
    expect(data).not.toHaveProperty("additionalPaymentClientSecret");
    expect(mockCreatePaymentIntent).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 10000, customerId: "cus_new" }),
    );

    await Promise.resolve();
    if (xeroInvoiceId) {
      // Billed once: the supplementary invoice records the card payment.
      expect(mockEnqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: "bk1", priceDiffCents: 10000 }),
        expect.objectContaining({
          paymentIntentId: "pi_batch",
          waitForConfirmedAdditionalPayment: true,
          recordPayment: true,
        }),
      );
    } else {
      expect(mockEnqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
    }
  });

  it("enqueues durable intent recovery when additional PaymentIntent creation fails (#1096)", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });
    mockCreatePaymentIntent.mockRejectedValueOnce(new Error("stripe down"));

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    // The modification stands; the collectable arrives via the recovery cron.
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data).not.toHaveProperty("additionalPaymentClientSecret");

    expect(mockEnqueueAdditionalPaymentIntentRecovery).toHaveBeenCalledTimes(1);
    expect(mockEnqueueAdditionalPaymentIntentRecovery).toHaveBeenCalledWith({
      bookingId: "bk1",
      paymentId: "pay_1",
      // #3170: the recovery key is passed rather than derived inside, so a
      // review-completion charge can scope its own to the TASK. The ordinary
      // edit path still builds the modification-scoped key, and this pins the
      // exact string it has always used.
      idempotencyKey: "payment_recovery_additional_intent_mod_1",
      amountCents: 10000,
      stripeIdempotencyKey: "mod_batch_bk1_mod_1",
      // #3181: the edit's OWN answer to "did this booking already have a primary
      // Xero invoice", frozen here because this is the last moment it is known.
      // The replay reads it back rather than re-deriving one hours later, when
      // an invoice minted in between would make it say yes to a different
      // question.
      hadIssuedXeroInvoice: true,
    });
    // #4052: the member is told the card ask stands - its figure and its
    // method - while its retry waits, never told to pay by bank transfer.
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).toHaveBeenCalledWith(
      expect.objectContaining({ additionalAmountCents: 10000, additionalPaymentMethod: "STRIPE" }),
      expect.anything(),
    );
  });

  it("updates non-member guest names while an additional payment is outstanding", async () => {
    const booking = makeBooking({
      hasNonMembers: true,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Old",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 5000,
        },
      ],
      payment: {
        ...makeBooking().payment,
        additionalAmountCents: 2000,
        additionalPaymentStatus: "PENDING",
      },
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [
          {
            guestId: "g1",
            firstName: "New",
            lastName: "Guest",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    expect(tx.bookingGuest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "g1" },
        data: expect.objectContaining({
          firstName: "New",
          lastName: "Guest",
        }),
      })
    );
    expect(tx.bookingModification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          modificationType: "GUEST_UPDATE",
          priceDiffCents: 0,
          changeFeeCents: 0,
          previousData: expect.objectContaining({
            updatedGuests: [
              {
                guestId: "g1",
                firstName: "Old",
                lastName: "Guest",
              },
            ],
          }),
          newData: expect.objectContaining({
            updatedGuests: [
              {
                guestId: "g1",
                firstName: "New",
                lastName: "Guest",
              },
            ],
          }),
        }),
      })
    );
  });

  it("rejects swapping in a different person after the booking is fully paid (#1386)", async () => {
    // "Old Guest" -> "New Guest" is a swap (full-name edit distance 3), not a
    // spelling correction, so the paid-name lock still rejects it.
    const booking = makeBooking({
      hasNonMembers: true,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Old",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 5000,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [
          {
            guestId: "g1",
            firstName: "New",
            lastName: "Guest",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("spelling corrections"),
    });
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
  });

  it("allows an identity-preserving typo fix after the booking is fully paid (#1386)", async () => {
    // "Jhon" -> "John" is a single-transposition spelling fix on a free-text
    // non-member guest: allowed after payment, price-preserving, audited.
    const booking = makeBooking({
      hasNonMembers: true,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Jhon",
          lastName: "Doe",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 5000,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [
          {
            guestId: "g1",
            firstName: "John",
            lastName: "Doe",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    expect(tx.bookingGuest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "g1" },
        data: expect.objectContaining({
          firstName: "John",
          lastName: "Doe",
          // Price-preserving: the stored per-guest price is echoed back.
          priceCents: 5000,
        }),
      })
    );
    // Identity-only path is taken: no pricing engine, no capacity recheck.
    expect(tx.season.findMany).not.toHaveBeenCalled();
    expect(mockCheckCapacity).not.toHaveBeenCalled();
    // The booking total is untouched.
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalPriceCents: 5000,
          finalPriceCents: 5000,
        }),
      })
    );
    // Audited with the post-payment discriminator and zero price delta.
    expect(tx.bookingModification.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          modificationType: "GUEST_TYPO_FIX",
          priceDiffCents: 0,
          changeFeeCents: 0,
          previousData: expect.objectContaining({
            updatedGuests: [
              { guestId: "g1", firstName: "Jhon", lastName: "Doe" },
            ],
          }),
          newData: expect.objectContaining({
            paidNameTypoFix: true,
            updatedGuests: [
              { guestId: "g1", firstName: "John", lastName: "Doe" },
            ],
          }),
        }),
      })
    );
  });

  it("rejects a paid typo fix combined with a structural change (#1386)", async () => {
    // A structural change (here a promo code) makes the request no longer
    // identity-only, so the typo exemption does not apply and the hard lock
    // rejects the name edit with the original message.
    const booking = makeBooking({
      hasNonMembers: true,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Jhon",
          lastName: "Doe",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 5000,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [{ guestId: "g1", firstName: "John", lastName: "Doe" }],
        promoCode: "FREE100",
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("fully paid"),
    });
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
  });

  it("still rejects renaming a member-linked guest on a fully paid booking (#1386)", async () => {
    // Member-linked guests are never renamed on a booking, typo or not — the
    // #1386 exemption is only for free-text non-member guests.
    const booking = makeBooking({
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          priceCents: 5000,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        // "Alise" -> "Alice" would be a typo fix for a free-text guest, but a
        // member-linked guest is blocked outright.
        guestUpdates: [{ guestId: "g1", firstName: "Alise", lastName: "Member" }],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("Member guest names cannot be edited"),
    });
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
  });

  it("rejects the whole request atomically when one of two paid name edits is a swap (#1386)", async () => {
    // A valid typo (g1: Jhon -> John) bundled with a swap (g2: Old Guest ->
    // New Guest) must fail the entire request; neither guest may be renamed.
    const booking = makeBooking({
      hasNonMembers: true,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Jhon",
          lastName: "Doe",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "Old",
          lastName: "Guest",
          ageTier: "ADULT",
          isMember: false,
          memberId: null,
          priceCents: 2500,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        guestUpdates: [
          { guestId: "g1", firstName: "John", lastName: "Doe" },
          { guestId: "g2", firstName: "New", lastName: "Guest" },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringContaining("spelling corrections"),
    });
    // Atomic reject: neither the valid typo nor the swap is applied.
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
    expect(tx.bookingModification.create).not.toHaveBeenCalled();
  });

  it("hands a payment-pending booking to the settle step when a batch edit promo reduces the total to zero", async () => {
    // The headline agrees with the one stored $50 guest, as every writer stores
    // them (#4317 review H1 carries a gap between the two forward), so the edit
    // takes it to $150 and the code takes all of that off.
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      totalPriceCents: 5000,
      finalPriceCents: 5000,
      payment: {
        id: "pay_1",
        bookingId: "bk1",
        amountCents: 6000,
        status: "PROCESSING",
        stripePaymentIntentId: "pi_pending",
        xeroInvoiceId: null,
        stripeCustomerId: "cus_existing",
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
    });
    const tx = makeTx(booking);
    tx.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "ptx_pending",
        stripePaymentIntentId: "pi_pending",
        amountCents: 6000,
      },
    ]);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });
    mockCalculatePromoDiscountForGuestRates.mockReturnValueOnce({
      discountCents: 15000,
      freeNightsUsed: 0,
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
          },
        ],
        promoCode: "FREE100",
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.booking).toEqual({ id: "bk1", status: "PAYMENT_PENDING" });

    // The edit asked for the party's beds, so the settle step does not ask again.
    expect(leftFreeAsked).toHaveBeenCalledWith({ bedsAsked: true }, true);
    expect(tx.payment.upsert).not.toHaveBeenCalled();
    expect(tx.paymentTransaction.findMany).toHaveBeenCalledWith({
      where: {
        paymentId: "pay_1",
        kind: "PRIMARY",
        source: "STRIPE",
        status: { in: ["PENDING", "PROCESSING"] },
        stripePaymentIntentId: { not: null },
        amountCents: { gt: 0, not: 0 },
      },
      select: {
        id: true,
        stripePaymentIntentId: true,
        amountCents: true,
      },
    });
    expect(mockEnqueuePaymentIntentCancellationRecovery).toHaveBeenCalledWith({
      bookingId: "bk1",
      paymentId: "pay_1",
      paymentTransactionId: "ptx_pending",
      paymentIntentId: "pi_pending",
      amountCents: 6000,
      store: tx,
    });
    expect(mockProcessPaymentRecoveryOperations).toHaveBeenCalledWith({ limit: 1 });
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PAYMENT_PENDING",
          finalPriceCents: 0,
        }),
      })
    );
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("rolls back the modification when the in-transaction recovery enqueue throws", async () => {
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      totalPriceCents: 10000,
      finalPriceCents: 10000,
      payment: {
        id: "pay_1",
        bookingId: "bk1",
        amountCents: 6000,
        status: "PROCESSING",
        stripePaymentIntentId: "pi_pending",
        xeroInvoiceId: null,
        stripeCustomerId: "cus_existing",
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
    });
    const tx = makeTx(booking);
    tx.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "ptx_pending",
        stripePaymentIntentId: "pi_pending",
        amountCents: 6000,
      },
    ]);

    mockTransaction.mockImplementation(async (fn: (innerTx: typeof tx) => unknown) => {
      // A real prisma.$transaction would rethrow the callback error and not
      // commit the transaction. Mirror that here so the route's outer catch
      // returns a 4xx/5xx.
      return await fn(tx);
    });

    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });
    mockCalculatePromoDiscountForGuestRates.mockReturnValueOnce({
      discountCents: 15000,
      freeNightsUsed: 0,
    });
    mockEnqueuePaymentIntentCancellationRecovery.mockRejectedValueOnce(
      new Error("recovery upsert failed inside transaction")
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
          },
        ],
        promoCode: "FREE100",
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(tx.bookingModification.create).not.toHaveBeenCalled();
    expect(mockProcessPaymentRecoveryOperations).not.toHaveBeenCalled();
  });

  it("still succeeds when immediate queued Stripe recovery processing fails", async () => {
    const booking = makeBooking({
      status: "PAYMENT_PENDING",
      totalPriceCents: 10000,
      finalPriceCents: 10000,
      payment: {
        id: "pay_1",
        bookingId: "bk1",
        amountCents: 6000,
        status: "PROCESSING",
        stripePaymentIntentId: "pi_pending",
        xeroInvoiceId: null,
        stripeCustomerId: "cus_existing",
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
    });
    const tx = makeTx(booking);
    tx.paymentTransaction.findMany.mockResolvedValue([
      {
        id: "ptx_pending",
        stripePaymentIntentId: "pi_pending",
        amountCents: 6000,
      },
    ]);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 15000,
        guests: [
          { priceCents: 5000, perNightCents: [2500, 2500] },
          { priceCents: 10000, perNightCents: [5000, 5000] },
        ],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 10000,
        guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
      });
    mockCalculatePromoDiscountForGuestRates.mockReturnValueOnce({
      discountCents: 15000,
      freeNightsUsed: 0,
    });
    mockProcessPaymentRecoveryOperations.mockRejectedValueOnce(
      new Error("Stripe unavailable")
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        addGuests: [
          {
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
          },
        ],
        promoCode: "FREE100",
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    expect(mockEnqueuePaymentIntentCancellationRecovery).toHaveBeenCalled();
    expect(mockProcessPaymentRecoveryOperations).toHaveBeenCalledWith({ limit: 1 });
  });

  it("queues a primary Xero invoice update for zero-net batch date changes", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        checkIn: "2026-08-24",
        checkOut: "2026-08-26",
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.additionalAmountCents).toBe(0);
    expect(data.refundAmountCents).toBe(0);

    await Promise.resolve();
    expect(mockEnqueueXeroSupplementaryInvoiceOperation).not.toHaveBeenCalled();
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mockEnqueueXeroBookingInvoiceUpdateOperation).not.toHaveBeenCalled();
    expect(mockRecordSkippedXeroBookingInvoiceUpdateOperation).toHaveBeenCalledWith({
      bookingId: "bk1",
      bookingModificationId: "mod_1",
      reason: expect.stringContaining("Skipped primary Xero invoice update"),
      createdByMemberId: "m1",
    });
  });

  it("shortens an in-progress completed booking from NZ tomorrow without deleting past guest occupancy", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));

    try {
      const booking = makeBooking({
        status: "COMPLETED",
        checkIn: new Date("2026-08-20T00:00:00.000Z"),
        checkOut: new Date("2026-08-24T00:00:00.000Z"),
        totalPriceCents: 10000,
        finalPriceCents: 10000,
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1",
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-24T00:00:00.000Z"),
            // #3031: an in-progress edit prices from the stored sold-price rows
            // and refuses to invent an amount when there are none. Four nights
            // at 2500 summing to the stored 10000 below.
            nights: [
              { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-22T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-23T00:00:00.000Z"), priceCents: 2500 },
            ],
            priceCents: 10000,
          },
        ],
        payment: {
          id: "pay_1",
          bookingId: "bk1",
          amountCents: 10000,
          source: "STRIPE",
          status: "SUCCEEDED",
          stripePaymentIntentId: "pi_original",
          xeroInvoiceId: "inv_primary",
          stripeCustomerId: null,
          refundedAmountCents: 0,
          changeFeeCents: 0,
        },
      });
      const tx = makeTx(withSoldNightProvenance(booking));

      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx)
      );
      mockCalculateBookingPrice.mockImplementation(
        pricesNightsHandedIn(2500, 3000) as never,
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

      const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          checkOut: "2026-08-22",
          removeGuestIds: ["g1"],
          settlementMethod: "card",
        }),
      });

      const response = await PUT(request, {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.refundAmountCents).toBe(5000);
      expect(tx.bookingGuest.delete).not.toHaveBeenCalled();
      expect(tx.bookingGuest.update).toHaveBeenCalledWith({
        where: { id: "g1" },
        data: {
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
          priceCents: 5000,
        },
      });

      await Promise.resolve();
      // #3993: a card refund of a price cut is the payment's refund note, not a
      // modification note the card-paid invoice cannot take.
      expect(mockEnqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("pay_1", 5000, {
        refundMethod: "card",
        createdByMemberId: "m1",
      });
      expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("T9: prices an in-progress shortening whose rows do not add up by an even split of the stored total (#4317)", async () => {
    // The same in-progress shortening as the case above, on a strand whose
    // stored rows do not add up to its stored total (9000 against 10000) —
    // `STORED_TOTAL_MISMATCH`. #3170 parked it; #4317 values it by R3: the
    // stored $100 split evenly over the four nights, $25 each. Giving back the
    // 22nd and 23rd credits $50, and the two nights kept are written at $25.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));

    try {
      const booking = makeBooking({
        status: "COMPLETED",
        checkIn: new Date("2026-08-20T00:00:00.000Z"),
        checkOut: new Date("2026-08-24T00:00:00.000Z"),
        totalPriceCents: 10000,
        finalPriceCents: 10000,
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1",
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-24T00:00:00.000Z"),
            // Four priced nights that come to 9000, against a stored total of
            // 10000. Nothing is missing; the rows simply do not add up.
            nights: [
              { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-22T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-23T00:00:00.000Z"), priceCents: 1500 },
            ],
            priceCents: 10000,
          },
        ],
        payment: {
          id: "pay_1",
          bookingId: "bk1",
          amountCents: 10000,
          source: "STRIPE",
          status: "SUCCEEDED",
          stripePaymentIntentId: "pi_original",
          xeroInvoiceId: "inv_primary",
          stripeCustomerId: null,
          refundedAmountCents: 0,
          changeFeeCents: 0,
        },
      });
      const tx = makeTx(booking);

      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx)
      );
      mockCalculateBookingPrice.mockImplementation(
        pricesNightsHandedIn(2500, 3000) as never,
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
      const { sendBookingModifiedEmail } = await import("@/lib/email");

      const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          checkOut: "2026-08-22",
          removeGuestIds: ["g1"],
          settlementMethod: "card",
        }),
      });

      const response = await PUT(request, {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(200);
      const data = await response.json();

      // Priced: the $50 the two nights given back are worth goes back to the
      // card, through the ordinary refund and credit-note doors.
      expect(data.priceDiffCents).toBe(-5000);
      expect(data.refundAmountCents).toBe(5000);
      expect(tx.bookingGuest.update).toHaveBeenCalledWith({
        where: { id: "g1" },
        data: {
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
          priceCents: 5000,
        },
      });
      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ stayDate: Date; priceCents: number | null; priceSource: string }>;
        }
      ).data;
      expect(
        nightRows.map((row) => ({
          date: row.stayDate.toISOString().slice(0, 10),
          priceCents: row.priceCents,
          priceSource: row.priceSource,
        })),
      ).toEqual([
        { date: "2026-08-20", priceCents: 2500, priceSource: "EVEN_SPLIT" },
        { date: "2026-08-21", priceCents: 2500, priceSource: "EVEN_SPLIT" },
      ]);
      // And nothing is sent to an officer.
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();

      await Promise.resolve();
      // #3993: the card refund is the payment's refund note.
      expect(mockEnqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("pay_1", 5000, expect.objectContaining({ refundMethod: "card" }));
      expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
      expect(sendBookingModifiedEmail).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * The shared fixture for the two cases below: a strand whose rows are
   * PARTIALLY readable. Three nights carry real money and one carries a
   * negative, which INV-MOD-028 classifies as an ABSENCE of usable evidence
   * rather than as a cheap night — trusting it would invert the edit.
   *
   * Shortening the stay to the 22nd leaves the guest holding the 20th and the
   * 21st, so the edit RETAINS one readable night and one unreadable one. #3170
   * wrote NULL for the 21st and parked; #4317 values it (R2): the usable rows
   * keep their $25 and the 21st takes the $25 the stored $100 has left.
   */
  const partiallyReadableInProgressBooking = () =>
    makeBooking({
      status: "COMPLETED",
      checkIn: new Date("2026-08-20T00:00:00.000Z"),
      checkOut: new Date("2026-08-24T00:00:00.000Z"),
      totalPriceCents: 10000,
      finalPriceCents: 10000,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
          nights: [
            { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
            // Not money. Pre-#2744 arithmetic could write one of these, and it
            // is deliberately NOT a missing row: the row exists, and what it
            // holds cannot be a price.
            { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: -100 },
            { stayDate: new Date("2026-08-22T00:00:00.000Z"), priceCents: 2500 },
            { stayDate: new Date("2026-08-23T00:00:00.000Z"), priceCents: 2500 },
          ],
          priceCents: 10000,
        },
      ],
      payment: {
        id: "pay_1",
        bookingId: "bk1",
        amountCents: 10000,
        source: "STRIPE",
        status: "SUCCEEDED",
        stripePaymentIntentId: "pi_original",
        xeroInvoiceId: "inv_primary",
        stripeCustomerId: null,
        refundedAmountCents: 0,
        changeFeeCents: 0,
      },
    });

  const shortenInProgressStay = () =>
    new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        checkOut: "2026-08-22",
        removeGuestIds: ["g1"],
        settlementMethod: "card",
      }),
    });

  it("T8: values a retained night whose row is not money at its share of the total, never 0 and never NULL (#4317)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      const booking = partiallyReadableInProgressBooking();
      const tx = makeTx(booking);
      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx),
      );
      mockCalculateBookingPrice.mockImplementation(
        pricesNightsHandedIn(2500, 3000) as never,
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
      const response = await PUT(shortenInProgressStay(), {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(200);
      const data = await response.json();
      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ stayDate: Date; priceCents: number | null; priceSource: string }>;
        }
      ).data;
      const written = nightRows.map((row) => ({
        date: row.stayDate.toISOString().slice(0, 10),
        priceCents: row.priceCents,
      }));
      expect(written).toEqual([
        // Readable, so kept byte for byte.
        { date: "2026-08-20", priceCents: 2500 },
        // Not money (-100), so valued at its R2 share: $25.
        { date: "2026-08-21", priceCents: 2500 },
      ]);
      expect(nightRows[1].priceSource).toBe("EVEN_SPLIT");
      // The two nights given back ($25 each) are credited: $50.
      expect(data.priceDiffCents).toBe(-5000);
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a member correct a name on a booking with an unknown night, and preserves it (#3170)", async () => {
    // THE IDENTITY ECHO copies a booking's rows straight back on an edit that
    // changes only a name, and it used to refuse anything that was not a number.
    // A parked booking's rows now carry NULLs, and that edit is not
    // money-affecting, so it reaches the echo — which means refusing here would
    // refuse a member a typo correction on a booking whose amount an officer
    // has yet to confirm.
    //
    // Byte-for-byte preservation is the echo's whole promise, so a row that says
    // "not known" is preserved as that. Writing a number instead would invent the
    // very figure the review exists to establish.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));
    try {
      // A strand carrying a real NULL night — one a parked edit wrote earlier —
      // held by a NON-member. Two deliberate differences from the parked fixture
      // above:
      //
      //  - a member guest's name is owned by their member record and cannot be
      //    edited on a booking at all, which is a different refusal and not the
      //    one under test;
      //  - the unreadable night here is `null`, not a negative. The echo's
      //    promise is BYTE-FOR-BYTE preservation, so it echoes a negative
      //    unchanged (repairing damaged rows is #2745's audited decision, not
      //    this echo's) — and `null` is the value #3170 added, so `null` is what
      //    this case has to carry.
      const base = partiallyReadableInProgressBooking();
      const booking = {
        ...base,
        guests: [
          {
            ...base.guests[0],
            isMember: false,
            memberId: null,
            // `makeBooking`'s declared guest type does not carry `nights` — the
            // fixture builder attaches them — so the read is spelled out here
            // rather than left to inference.
            nights: (
              base.guests[0] as unknown as {
                nights: Array<{ stayDate: Date; priceCents: number | null }>;
              }
            ).nights.map((night) =>
              night.priceCents === -100
                ? {
                    stayDate: night.stayDate,
                    priceCents: null,
                    priceSource: "UNKNOWN" as const,
                  }
                : night,
            ),
          },
        ],
      };
      const tx = makeTx(booking);
      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx),
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
      const request = new NextRequest(
        "http://localhost/api/bookings/bk1/modify",
        {
          method: "PUT",
          body: JSON.stringify({
            guestUpdates: [
              { guestId: "g1", firstName: "Alicia", lastName: "Member" },
            ],
          }),
        },
      );
      const response = await PUT(request, {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(200);
      // The control: this really is the identity echo, so no pricing ran and no
      // review task was raised — a name is not a money question.
      expect(mockCalculateBookingPrice).not.toHaveBeenCalled();
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();

      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ stayDate: Date; priceCents: number | null }>;
        }
      ).data;
      expect(
        nightRows.map((row) => ({
          date: row.stayDate.toISOString().slice(0, 10),
          priceCents: row.priceCents,
        })),
      ).toEqual([
        { date: "2026-08-20", priceCents: 2500 },
        // Preserved as the absence it is, rather than refused and rather than
        // filled in.
        { date: "2026-08-21", priceCents: null },
        { date: "2026-08-22", priceCents: 2500 },
        { date: "2026-08-23", priceCents: 2500 },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds guests to an in-progress completed booking from NZ tomorrow only", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));

    try {
      const booking = makeBooking({
        status: "COMPLETED",
        checkIn: new Date("2026-08-20T00:00:00.000Z"),
        checkOut: new Date("2026-08-24T00:00:00.000Z"),
        totalPriceCents: 10000,
        finalPriceCents: 10000,
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1",
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-24T00:00:00.000Z"),
            // #3031: an in-progress edit prices from the stored sold-price rows
            // and refuses to invent an amount when there are none. Four nights
            // at 2500 summing to the stored 10000 below.
            nights: [
              { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-22T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-23T00:00:00.000Z"), priceCents: 2500 },
            ],
            priceCents: 10000,
          },
        ],
        payment: {
          id: "pay_1",
          bookingId: "bk1",
          amountCents: 10000,
          source: "STRIPE",
          status: "SUCCEEDED",
          stripePaymentIntentId: "pi_original",
          xeroInvoiceId: "inv_primary",
          stripeCustomerId: null,
          refundedAmountCents: 0,
          changeFeeCents: 0,
        },
      });
      const tx = makeTx(withSoldNightProvenance(booking));

      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx)
      );
      mockCalculateBookingPrice.mockImplementation(
        pricesNightsHandedIn(2500, 3000) as never,
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

      const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          addGuests: [
            {
              firstName: "Bob",
              lastName: "Guest",
              ageTier: "ADULT",
              isMember: false,
            },
          ],
        }),
      });

      const response = await PUT(request, {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.additionalAmountCents).toBe(6000);
      expect(tx.bookingGuest.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          bookingId: "bk1",
          firstName: "Bob",
          stayStart: new Date("2026-08-22T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
          priceCents: 6000,
        }),
      });
      // #4030: the change email names the in-progress add with the nights priced.
      const { sendBookingModifiedEmail } = await import("@/lib/email");
      await vi.waitFor(() => expect(vi.mocked(sendBookingModifiedEmail)).toHaveBeenCalled());
      expect(vi.mocked(sendBookingModifiedEmail).mock.calls.at(-1)?.[0].addedGuests).toEqual([
        expect.objectContaining({
          firstName: "Bob",
          stayStart: new Date("2026-08-22T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
        }),
      ]);

      await Promise.resolve();
      expect(mockEnqueueXeroSupplementaryInvoiceOperation).toHaveBeenCalledWith(
        {
          bookingId: "bk1",
          priceDiffCents: 6000,
          changeFeeCents: 0,
          bookingModificationId: "mod_1",
        },
        {
          createdByMemberId: "m1",
          paymentIntentId: "pi_batch",
          waitForConfirmedAdditionalPayment: true,
          recordPayment: true,
        }
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // ALP-1138: both of the planner's pricing passes, told apart by the day. `today`
  // on the 20th puts the stay under way; on the 1st it has not started.
  it.each([
    { stay: "under way", today: "2026-08-20", reader: "the member", accessRole: "USER", words: MISSING_NIGHTLY_RATE_MESSAGE },
    { stay: "under way", today: "2026-08-20", reader: "an officer", accessRole: "ADMIN", words: missingNightlyRateOfficerMessage() },
    { stay: "not started", today: "2026-08-01", reader: "the member", accessRole: "USER", words: MISSING_NIGHTLY_RATE_MESSAGE },
    { stay: "not started", today: "2026-08-01", reader: "an officer", accessRole: "ADMIN", words: missingNightlyRateOfficerMessage() },
  ])("refuses an edit that meets a missing nightly rate on a stay $stay, tells $reader why and writes nothing", async ({ today, accessRole, words }) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(`${today}T12:00:00.000Z`));

    try {
      mockAuth.mockResolvedValue({
        user: { id: "m1", role: "MEMBER", accessRoles: [{ role: accessRole }], email: "alice@example.com" },
      });
      const tx = makeTx(withSoldNightProvenance(makeBooking({
        checkIn: new Date("2026-08-20T00:00:00.000Z"),
        checkOut: new Date("2026-08-24T00:00:00.000Z"),
        guests: makeBooking().guests.map((guest) => ({
          ...guest,
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
          nights: undefined,
        })),
      })));
      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
      mockCalculateBookingPrice.mockImplementation(() => {
        throw new MissingNightlyRateError("ADULT", "type-nonmember", new Date("2026-08-22T00:00:00.000Z"));
      });

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
      const response = await PUT(
        new NextRequest("http://localhost/api/bookings/bk1/modify", {
          method: "PUT",
          body: JSON.stringify({ addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }] }),
        }),
        { params: Promise.resolve({ id: "bk1" }) },
      );

      expect(mockCalculateBookingPrice).toHaveBeenCalled();
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: words });
      expectNothingWritten(tx);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects in-progress member attempts to change check-in", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-20T12:00:00.000Z"));

    try {
      const booking = makeBooking({
        status: "COMPLETED",
        checkIn: new Date("2026-08-20T00:00:00.000Z"),
        checkOut: new Date("2026-08-24T00:00:00.000Z"),
      });
      const tx = makeTx(booking);

      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
        fn(tx)
      );

      const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

      const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          checkIn: "2026-08-21",
          checkOut: "2026-08-24",
        }),
      });

      const response = await PUT(request, {
        params: Promise.resolve({ id: "bk1" }),
      });

      expect(response.status).toBe(400);
      const data = await response.json();
      expect(data.error).toBe("Check-in cannot be changed for an in-progress booking");
      expect(tx.booking.update).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns 400 with a structured error envelope when the request body is not valid JSON", async () => {
    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: "{not json",
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    const data = await response.json();
    expect(data.error).toBe("Invalid JSON");
    expect(data.details).toEqual({
      body: ["Request body must be valid JSON"],
    });
  });

  /*
    ALP-1099: the edit is saved before either notice, so a notifier that cannot be
    loaded must not answer "failed", nor skip the refund and the audit entry.
    Mutation: load it in the service, ahead of a `try`, and this goes red.
  */
  it("answers 200, refunds and audits when the member-guest notifier cannot be loaded", async () => {
    const booking = makeBooking();
    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Mia",
        lastName: "Member",
        ageTier: "ADULT",
        isMember: true,
        memberId: "m2",
        priceCents: 5000,
        // Asked and not yet answered, so taking them off owes them a notice.
        consentStatus: "PENDING",
      } as (typeof booking.guests)[number],
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    const { matchMemberGuestNotificationRows } = await import("@/lib/member-guest-add-policy");
    vi.mocked(matchMemberGuestNotificationRows).mockReturnValueOnce([
      { bookingGuestId: "g3", targetMemberId: "m3", notification: "ADDED_NOTICE" },
    ]);
    mockMemberGuestNotifierLoads.mockImplementation(() => {
      throw new Error("module could not be loaded");
    });
    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    try {
      const response = await PUT(
        new NextRequest("http://localhost/api/bookings/bk1/modify", {
          method: "PUT",
          body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "card" }),
        }),
        { params: Promise.resolve({ id: "bk1" }) },
      );

      expect(response.status).toBe(200);
      expect((await response.json()).refundAmountCents).toBe(5000);
    } finally {
      mockMemberGuestNotifierLoads.mockReset();
    }

    expect(tx.bookingGuest.delete).toHaveBeenCalledWith({ where: { id: "g2" } });
    expect(mockRefundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 5000 }),
    );
    const { logAudit } = await import("@/lib/audit");
    expect(logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking.modify.batch" }),
    );
    const { default: logger } = await import("@/lib/logger");
    const line = { err: expect.any(Error), bookingId: "bk1" };
    expect(logger.error).toHaveBeenCalledWith(line, "Failed to dispatch member-guest add notifications");
    expect(logger.error).toHaveBeenCalledWith(line, "Failed to dispatch member-guest withdrawal notifications");
  });

  describe("a family member added in Edit Booking is told so (ALP-1492, INV-LIFE-074)", () => {
    /** The owner adds member `m5`, who stands in this relation to them. */
    async function addMember(scope: "FAMILY" | "BEYOND_FAMILY", input: Record<string, unknown> = {}) {
      const tx = makeTx(makeBooking());
      mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
      const { computeMemberGuestBoundary } = await import("@/lib/booking-guests");
      const { prisma } = await import("@/lib/prisma");
      const nightDates = [new Date("2026-08-20T00:00:00.000Z"), new Date("2026-08-21T00:00:00.000Z")];
      mockCalculateBookingPrice.mockImplementation(((_checkIn: unknown, _checkOut: unknown, guests: unknown[]) => ({
        totalPriceCents: 5000 * guests.length,
        guests: guests.map(() => ({ priceCents: 5000, perNightCents: [2500, 2500], nightDates })),
      })) as never);
      vi.mocked(computeMemberGuestBoundary).mockResolvedValue({
        scopeByMemberId: new Map([["m5", scope]]),
        beyondFamilyMemberIds: scope === "BEYOND_FAMILY" ? ["m5"] : [],
      } as never);
      vi.mocked(prisma.booking.findUnique).mockImplementation((async ({ select }: { select?: Record<string, unknown> }) =>
        select && "member" in select
          ? { id: "bk1", checkIn: new Date("2026-08-20T00:00:00.000Z"), checkOut: new Date("2026-08-22T00:00:00.000Z"), lodgeId: "lodge-1", member: { firstName: "Alice", lastName: "Member" } }
          : null) as never);
      try {
        return await addGuestsInEditBooking([
          { firstName: "Cara", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: "m5" },
        ], input);
      } finally {
        vi.mocked(computeMemberGuestBoundary).mockResolvedValue({ scopeByMemberId: new Map(), beyondFamilyMemberIds: [] } as never);
        vi.mocked(prisma.booking.findUnique).mockReset();
        vi.mocked(prisma.booking.findUnique).mockResolvedValue(null);
      }
    }

    beforeEach(() => {
      familyNotice.send.mockReset().mockResolvedValue({ status: "sent" });
      familyNotice.recipients.mockReset().mockResolvedValue([
        { memberId: "m5", email: "cara@example.test", firstName: "Cara", isTarget: true },
      ]);
    });

    it("tells them once, naming who booked", async () => {
      const response = await addMember("FAMILY");

      expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
      expect(familyNotice.send).toHaveBeenCalledTimes(1);
      expect(familyNotice.send).toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: "bk1", email: "cara@example.test", bookerName: "Alice Member", audience: { kind: "TARGET" } }),
      );
    });

    it("tells them when an officer adds them and chooses not to email the owner", async () => {
      mockAuth.mockResolvedValue({ user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
      const response = await addMember("FAMILY", { notifyMember: false });

      expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
      const { sendBookingModifiedEmail } = await import("@/lib/email");
      expect(sendBookingModifiedEmail).not.toHaveBeenCalled();
      expect(familyNotice.send).toHaveBeenCalledTimes(1);
    });

    it("sends a member from outside the family none of these: the member-guest notice is theirs", async () => {
      expect((await addMember("BEYOND_FAMILY")).status).toBe(200);
      expect(familyNotice.send).not.toHaveBeenCalled();
    });

    it("keeps the save, its money and its audit entry when the notice fails", async () => {
      const { computeMemberGuestBoundary } = await import("@/lib/booking-guests");
      const { prisma } = await import("@/lib/prisma");
      vi.mocked(prisma.member.findMany).mockRejectedValueOnce(new Error("the read failed"));
      const response = await addMember("FAMILY");

      expect(response.status).toBe(200);
      expect((await response.json()).additionalAmountCents).toBeGreaterThan(0);
      expect(familyNotice.send).not.toHaveBeenCalled();
      expect(vi.mocked(computeMemberGuestBoundary)).toHaveBeenCalled();
      const { default: logger } = await import("@/lib/logger");
      expect(logger.error).toHaveBeenCalledWith(
        { err: expect.any(Error), bookingId: "bk1" },
        "Failed to dispatch family booking-add notifications",
      );
      const { logAudit } = await import("@/lib/audit");
      expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "booking.modify.batch" }));
    });
  });

  it("leaves the refund recovery it wrote before commit owed when the Stripe refund call fails (#818, #4992)", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    // Two guests at $50 each = $100, dropping to one guest = $50 → refund $50
    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;

    mockCalculateBookingPrice
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      })
      .mockReturnValueOnce({
        totalPriceCents: 5000,
        guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
      });

    mockRefundPaymentTransactions.mockRejectedValueOnce(
      new Error("Stripe is unavailable")
    );

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "card" }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(5000);
    expect(data).not.toHaveProperty("stripeRefundId");

    expect(mockRefundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 5000 })
    );
    // #4992: written once, on the edit's transaction, before the attempt.
    expect(mockEnqueueBookingModificationRefundRecovery).toHaveBeenCalledExactlyOnceWith({
      bookingId: "bk1",
      paymentId: "pay_1",
      bookingModificationId: "mod_1",
      amountCents: 5000,
      // The recovery row carries the route's exact Stripe key prefix (#1152)
      // so retries replay identical keys.
      stripeKeyPrefix: "mod_batch_refund_bk1_mod_1",
      allocationPlan: [{ paymentTransactionId: "txn_refund", amountCents: 5000 }],
      store: tx,
    });
    expect(mockMarkBookingModificationRefundRecoverySucceeded).not.toHaveBeenCalled();
    // Nonzero price changes supersede pending primary intents stranded at
    // any other amount (#1161).
    expect(tx.paymentTransaction.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          kind: "PRIMARY",
          amountCents: { gt: 0, not: 5000 },
        }),
      }),
    );
  });

  it("keeps paid Internet Banking reductions out of Stripe refund recovery", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment = {
      ...booking.payment!,
      amountCents: 10000,
      source: "INTERNET_BANKING",
      stripePaymentIntentId: null,
      stripeCustomerId: null,
      xeroInvoiceId: "inv_ib_1",
    };

    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "card" }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(5000);
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();
    expect(mockEnqueueBookingModificationRefundRecovery).not.toHaveBeenCalled();
    // #3827 (D-3813-6, `INV-PAY-117`): nothing refunds itself, so the
    // treasurer is asked to send the $50 back - one task for this edit.
    expect(tx.manualRefundTask.createMany).toHaveBeenCalledTimes(1);
    expect(tx.manualRefundTask.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          bookingId: "bk1",
          amountCents: 5000,
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: "edit-refund-hand-back:mod_1",
        }),
      ],
      skipDuplicates: true,
    });
    // #4516 (M4d): and its refund debt posts beside it.
    const { postHandBackObligation } = await import("@/lib/member-money/doors");
    expect(vi.mocked(postHandBackObligation)).toHaveBeenCalledWith(tx, expect.anything(), expect.objectContaining({
      bookingId: "bk1", taskId: "hand-back-1", amountCents: 5000, debtorRead: "booking-row",
    }));

    await Promise.resolve();
    expect(mockEnqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "bk1",
        refundAmountCents: 5000,
        bookingModificationId: "mod_1",
        // `INV-PAY-101`: nothing was captured by Stripe, so the money the member gets back is sent by the club itself.
        refundMethod: "internet-banking",
      },
      {
        createdByMemberId: "m1",
      }
    );
    // #4070: no Stripe refund ran, so the member's own bank-transfer wording stands.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 5000, refundDestination: "own", refundByBankTransfer: "member" }),
      expect.anything(),
    );
  });

  // #4070: removing Bob refunds $50 to the member's own card. The email says
  // the refund was made only when Stripe made it; one the Stripe call could not
  // make stays owed on the row the edit wrote before it committed (#4992), and
  // is on its way.
  it.each(OWN_CARD_REFUND_STATES)("an own-card reduction's email refund destination: $label -> $destination (#4070)", async ({ answer, destination }) => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      { id: "g2", bookingId: "bk1", firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false, memberId: null, priceCents: 5000 },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });
    primeOwnCardRefund(mockRefundPaymentTransactions, answer, mockPlanStripeRefundAllocation);

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "card" }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );

    expect(response.status).toBe(200);
    expect(mockRefundPaymentTransactions).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay_1", amountCents: 5000 }));
    expectPrePersistedEditRefund(
      {
        refund: mockRefundPaymentTransactions,
        enqueue: mockEnqueueBookingModificationRefundRecovery,
        close: mockMarkBookingModificationRefundRecoverySucceeded,
      },
      { answer, destination, pendingCents: 5000, bookingModificationId: "mod_1", reservedInTransaction: true },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(sendBookingModifiedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 5000, refundDestination: destination, refundByBankTransfer: null }),
      expect.anything(),
    );
  });

  // #3653 (`INV-PAY-114`), fix round. A REAL edit door, on a joiner's booking
  // the organiser paid for by card, against an ISSUED invoice. The door used to
  // queue the ordinary modification credit note at commit - before Stripe had
  // moved anything - and the organiser child refund's executor queues the
  // refund credit note once Stripe has, so the joiner's invoice was credited
  // twice. The executor's note is the only one now; its single note per refund
  // is proved against PostgreSQL in `organiser-child-refund.realdb.test.ts`.
  /** A joiner's booking the organiser paid for by card, reduced by removing Bob: $50 back to the organiser's card. */
  async function reduceOrganiserChild() {
    const booking = makeBooking({ organiserSettled: true, parentBookingId: "organiser_bk" });
    const tx = makeTx(booking) as ReturnType<typeof makeTx> & Record<string, unknown>;
    const debtCreate = vi.fn().mockResolvedValue({ id: "op_child", amountCents: 5000 });
    Object.assign(tx, {
      groupBookingSettlement: {
        findFirst: vi.fn().mockResolvedValue({
          id: "settlement_1",
          stripePaymentIntentId: "pi_combined",
          amountCents: 20000,
          status: "SUCCEEDED",
          refundPlan: null,
        }),
      },
      paymentRefund: { aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }) },
      paymentRecoveryOperation: {
        findUnique: vi.fn().mockResolvedValue(null),
        findFirst: vi.fn().mockResolvedValue(null), // ALP-1433: no refund debt names an earlier payment
        findMany: vi.fn().mockResolvedValue([]),
        create: debtCreate,
      },
    });
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    expect(booking.payment!.xeroInvoiceId).toBe("inv_primary");

    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        // No settlement method: the organiser's card is the only disposition.
        body: JSON.stringify({ removeGuestIds: ["g2"] }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );
    return { response, debtCreate };
  }

  it("an organiser child's reduction writes its refund debt and queues no modification credit note (#3653)", async () => {
    mockRecoveryOperationFindUnique.mockResolvedValueOnce({ id: "op_child" });
    const { response, debtCreate } = await reduceOrganiserChild();

    expect(response.status).toBe(200);
    expect(debtCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        idempotencyKey: "organiser_child_refund_mod_mod_1",
        paymentIntentId: "pi_combined",
        amountCents: 5000,
      }),
    });
    // #4518 (M6b): the row just written is the debt that posts.
    expect(childRefundDoor.postOrganiserChildRefundObligation).toHaveBeenCalledWith(
      expect.anything(), { id: "op_child", amountCents: 5000 }, expect.objectContaining({ origin: "APP" }),
    );
    expect(mockRunPaymentRecoveryOperationNow).toHaveBeenCalledWith("op_child", expect.anything());
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mockEnqueueXeroModificationAccountCreditNoteOperation).not.toHaveBeenCalled();
  });

  // #4057: the real refund helper runs the debt and re-reads it after commit;
  // the email says the refund was made only when the debt says so.
  it.each(ORGANISER_REFUND_DEBT_STATES)("an organiser child's email refund destination: debt $label -> $destination (#4057)", async ({ lookupThrows, reread, runs, destination }) => {
    primeOrganiserRefundDebt(mockRecoveryOperationFindUnique, { bookingModificationId: "mod_1", debtId: "op_child", lookupThrows, reread });
    try {
      const { response } = await reduceOrganiserChild();
      expect(response.status).toBe(200);
      // A lookup that throws leaves nothing to run; the debt stays owed.
      if (runs) expect(mockRunPaymentRecoveryOperationNow).toHaveBeenCalledWith("op_child", expect.anything());
      else expect(mockRunPaymentRecoveryOperationNow).not.toHaveBeenCalledWith("op_child", expect.anything());
      await new Promise((resolve) => setTimeout(resolve, 0));
      const { sendBookingModifiedEmail } = await import("@/lib/email");
      expect(sendBookingModifiedEmail).toHaveBeenCalledWith(
        expect.objectContaining({ refundAmountCents: 5000, refundDestination: destination }),
        expect.anything(),
      );
    } finally {
      mockRecoveryOperationFindUnique.mockReset();
      mockRecoveryOperationFindUnique.mockResolvedValue(null);
    }
  });

  it("refuses a price increase on an organiser child before the edit commits (#3653)", async () => {
    const booking = makeBooking({ organiserSettled: true, parentBookingId: "organiser_bk" });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) => fn(tx));
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 10000,
      guests: [
        { priceCents: 5000, perNightCents: [2500, 2500] },
        { priceCents: 5000, perNightCents: [2500, 2500] },
      ],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const response = await PUT(
      new NextRequest("http://localhost/api/bookings/bk1/modify", {
        method: "PUT",
        body: JSON.stringify({
          addGuests: [{ firstName: "Bob", lastName: "Guest", ageTier: "ADULT", isMember: false }],
        }),
      }),
      { params: Promise.resolve({ id: "bk1" }) },
    );

    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("paid for by the group organiser");
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(tx.bookingModification.create).not.toHaveBeenCalled();
  });

  it("corrects an unpaid pay-on-account Xero invoice for the full delta on a batch reduction (#1015)", async () => {
    const booking = makeBooking({
      status: "CONFIRMED",
      totalPriceCents: 10000,
      finalPriceCents: 10000,
    });
    // Pay-on-account: Xero invoice issued but not yet paid, so no captured
    // payment. hasCapturedPayment() is false, settlementOptions is null, and
    // before the fix xeroRefundAmountCents collapsed to 0 -> classify 'none'
    // -> the outstanding invoice kept the removed guest.
    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.payment = {
      ...booking.payment!,
      amountCents: 10000,
      status: "PENDING",
      source: "INTERNET_BANKING",
      stripePaymentIntentId: null,
      stripeCustomerId: null,
      xeroInvoiceId: "inv_unpaid_1",
    };
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    // No settlementMethod: an unpaid invoice has no policy tier / captured
    // funds, so the endpoint must not demand a card/credit choice.
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"] }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(0);
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(mockEnqueueXeroModificationCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "bk1",
        refundAmountCents: 5000,
        bookingModificationId: "mod_1",
        // `INV-PAY-101` (#3536): an unpaid invoice corrected for the delta refunds
        // nothing, so the note reads "Invoice correction — nothing refunded" and
        // names no refund method at all, never the card or bank-transfer one.
        noteWording: "invoice-correction",
      },
      {
        createdByMemberId: "m1",
      }
    );
  });

  it("caps partially refunded Stripe reductions at the remaining refundable balance", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment = {
      ...booking.payment!,
      amountCents: 10000,
      status: "PARTIALLY_REFUNDED",
      refundedAmountCents: 6000,
    };

    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "card" }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(4000);
    expect(mockRefundPaymentTransactions).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 4000 })
    );

    await Promise.resolve();
    // #3993: a card refund of a price cut is the payment's refund note, not a
    // modification note the card-paid invoice cannot take.
    expect(mockEnqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("pay_1", 4000, {
      refundMethod: "card",
      createdByMemberId: "m1",
    });
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("rejects paid reductions without a settlement method", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;

    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"] }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Choose a refund or account credit before saving",
    });
    expect(tx.bookingGuest.delete).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();
  });

  it("creates account credit and skips Stripe refund when credit is selected for a partial policy reduction", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    mockLoadCancellationPolicy.mockResolvedValueOnce([
      {
        daysBeforeStay: 0,
        refundPercentage: 50,
        creditRefundPercentage: 75,
        fixedFeeCents: 0,
        creditFixedFeeCents: 0,
      },
    ]);
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "credit" }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(0);
    expect(data.accountCreditAmountCents).toBe(3750);
    expect(data.settlementMethod).toBe("credit");
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();
    expect(tx.memberCredit.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: "m1",
        amountCents: 3750,
        type: "BOOKING_MODIFICATION_REFUND",
        sourceBookingId: "bk1",
        sourceBookingModificationId: "mod_1",
      }),
    });
    // #1031: the credit settlement allocates against the payment in the same
    // transaction, keeping refundedAmountCents truthful for a later cancel.
    expect(mockApplyLocalRefundAllocation).toHaveBeenCalledWith({
      paymentId: "pay_1",
      amountCents: 3750,
      store: tx,
      // #4872: no live superseded capture here, so nothing is held back.
      heldBackByTransaction: new Map(),
      // #5290: the edit's journal, for an intentless card row's receipt.
      journal: expect.objectContaining({ currency: "NZD" }),
    });

    await Promise.resolve();
    expect(mockEnqueueXeroModificationAccountCreditNoteOperation).toHaveBeenCalledWith(
      {
        bookingId: "bk1",
        refundAmountCents: 3750,
        bookingModificationId: "mod_1",
      },
      {
        createdByMemberId: "m1",
      }
    );
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("does not require settlement or return value when reduction policy refund is zero", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    mockLoadCancellationPolicy.mockResolvedValueOnce([
      {
        daysBeforeStay: 0,
        refundPercentage: 0,
        creditRefundPercentage: 0,
        fixedFeeCents: 0,
        creditFixedFeeCents: 0,
      },
    ]);
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"] }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(0);
    expect(data.accountCreditAmountCents).toBe(0);
    expect(data.settlementMethod).toBeNull();
    expect(mockRefundPaymentTransactions).not.toHaveBeenCalled();
    expect(tx.memberCredit.create).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mockEnqueueXeroModificationAccountCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("ignores stale settlement method input when no reduction value is returnable", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );

    booking.guests = reconcilingNightRows(booking, [
      ...booking.guests,
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Bob",
        lastName: "Guest",
        ageTier: "ADULT",
        isMember: false,
        memberId: null,
        priceCents: 5000,
      },
    ]);
    booking.totalPriceCents = 10000;
    booking.finalPriceCents = 10000;
    booking.payment!.amountCents = 10000;
    mockLoadCancellationPolicy.mockResolvedValueOnce([
      {
        daysBeforeStay: 0,
        refundPercentage: 0,
        creditRefundPercentage: 0,
        fixedFeeCents: 0,
        creditFixedFeeCents: 0,
      },
    ]);
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ removeGuestIds: ["g2"], settlementMethod: "credit" }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.refundAmountCents).toBe(0);
    expect(data.accountCreditAmountCents).toBe(0);
    expect(data.settlementMethod).toBeNull();
    expect(tx.memberCredit.create).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(mockEnqueueXeroModificationCreditNoteOperation).not.toHaveBeenCalled();
    expect(mockEnqueueXeroModificationAccountCreditNoteOperation).not.toHaveBeenCalled();
  });

  it("persists per-guest stay range edits and checks capacity by active guest nights", async () => {
    const booking = makeBooking({
      status: "CONFIRMED",
      checkIn: new Date("2026-08-20T00:00:00.000Z"),
      checkOut: new Date("2026-08-22T00:00:00.000Z"),
      totalPriceCents: 12500,
      finalPriceCents: 12500,
      payment: null,
      guests: [
        {
          id: "g1",
          bookingId: "bk1",
          firstName: "Alice",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: "m1",
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
          priceCents: 5000,
        },
        {
          id: "g2",
          bookingId: "bk1",
          firstName: "Bob",
          lastName: "Member",
          ageTier: "ADULT",
          isMember: true,
          memberId: null,
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
          priceCents: 5000,
        },
      ],
    });
    const tx = makeTx(booking);

    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx)
    );
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 12500,
      guests: [
        { priceCents: 5000, perNightCents: [2500, 2500] },
        { priceCents: 7500, perNightCents: [2500, 2500, 2500] },
      ],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");

    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({
        checkOut: "2026-08-24",
        guestStayRanges: [
          {
            guestId: "g1",
            stayStart: "2026-08-20",
            stayEnd: "2026-08-22",
          },
          {
            guestId: "g2",
            stayStart: "2026-08-21",
            stayEnd: "2026-08-24",
          },
        ],
      }),
    });

    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });

    expect(response.status).toBe(200);
    expect(mockCheckCapacity).toHaveBeenCalledWith(
      "lodge-1",
      new Date("2026-08-20T00:00:00.000Z"),
      new Date("2026-08-24T00:00:00.000Z"),
      [
        expect.objectContaining({
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
        }),
        expect.objectContaining({
          stayStart: new Date("2026-08-21T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
        }),
      ],
      "bk1",
      tx
    );
    expect(mockCalculateBookingPrice).toHaveBeenCalledWith(
      new Date("2026-08-20T00:00:00.000Z"),
      new Date("2026-08-24T00:00:00.000Z"),
      [
        expect.objectContaining({
          stayStart: new Date("2026-08-20T00:00:00.000Z"),
          stayEnd: new Date("2026-08-22T00:00:00.000Z"),
        }),
        expect.objectContaining({
          stayStart: new Date("2026-08-21T00:00:00.000Z"),
          stayEnd: new Date("2026-08-24T00:00:00.000Z"),
        }),
      ],
      expect.any(Array),
      undefined
    );
    expect(tx.bookingGuest.update).toHaveBeenCalledWith({
      where: { id: "g1" },
      data: {
        stayStart: new Date("2026-08-20T00:00:00.000Z"),
        stayEnd: new Date("2026-08-22T00:00:00.000Z"),
        priceCents: 5000,
      },
    });
    expect(tx.bookingGuest.update).toHaveBeenCalledWith({
      where: { id: "g2" },
      data: {
        stayStart: new Date("2026-08-21T00:00:00.000Z"),
        stayEnd: new Date("2026-08-24T00:00:00.000Z"),
        priceCents: 7500,
      },
    });
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          checkIn: new Date("2026-08-20T00:00:00.000Z"),
          checkOut: new Date("2026-08-24T00:00:00.000Z"),
        }),
      })
    );
  });

  // Issue #1696: the per-edit member-email choice now applies to EVERY admin
  // edit, not just admin overrides. bookingManagementAuthorizationRole is the
  // real function here, so a Full Admin session resolves to the ADMIN actor the
  // service honours the choice for.
  const FULL_ADMIN_SESSION = {
    user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] },
  };

  async function runZeroNetDateChange(body: Record<string, unknown>) {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: (innerTx: typeof tx) => unknown) =>
      fn(tx),
    );
    mockCalculateBookingPrice.mockReturnValue({
      totalPriceCents: 5000,
      guests: [{ priceCents: 5000, perNightCents: [2500, 2500] }],
    });

    const { PUT } = await import("@/app/api/bookings/[id]/modify/route");
    const request = new NextRequest("http://localhost/api/bookings/bk1/modify", {
      method: "PUT",
      body: JSON.stringify({ checkIn: "2026-08-24", checkOut: "2026-08-26", ...body }),
    });
    const response = await PUT(request, {
      params: Promise.resolve({ id: "bk1" }),
    });
    // Flush the awaited post-transaction dispatch's fire-and-forget email.
    await Promise.resolve();
    return response;
  }

  it("suppresses the member email and audits the choice when an admin sets notifyMember: false on a plain edit (#1696)", async () => {
    mockAuth.mockResolvedValue(FULL_ADMIN_SESSION);

    const response = await runZeroNetDateChange({ notifyMember: false });
    expect(response.status).toBe(200);

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).not.toHaveBeenCalled();

    const { logAudit } = await import("@/lib/audit");
    const auditCall = vi
      .mocked(logAudit)
      .mock.calls.find(
        (call) => (call[0] as { action: string }).action === "booking.modify.batch",
      );
    expect(auditCall).toBeDefined();
    expect(
      (auditCall![0] as { metadata: Record<string, unknown> }).metadata
        .notifyMember,
    ).toBe(false);
  });

  it("emails the member by default when an admin omits notifyMember (#1696)", async () => {
    mockAuth.mockResolvedValue(FULL_ADMIN_SESSION);

    const response = await runZeroNetDateChange({});
    expect(response.status).toBe(200);

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).toHaveBeenCalledTimes(1);
  });

  it("emails the member and records no choice when an admin sends notifyMember: true (#1769b)", async () => {
    mockAuth.mockResolvedValue(FULL_ADMIN_SESSION);

    const response = await runZeroNetDateChange({ notifyMember: true });
    expect(response.status).toBe(200);

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).toHaveBeenCalledTimes(1);
    const { logAudit } = await import("@/lib/audit");
    const audited = vi.mocked(logAudit).mock.calls.find(([entry]) => entry.action === "booking.modify.batch");
    expect(audited?.[0].metadata).not.toHaveProperty("notifyMember");
  });

  it("rejects a notifyMember that is not a boolean with 400 before any work (#1769b)", async () => {
    mockAuth.mockResolvedValue(FULL_ADMIN_SESSION);
    mockTransaction.mockClear();

    const response = await runZeroNetDateChange({ notifyMember: "false" });
    expect(response.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).not.toHaveBeenCalled();
    const { logAudit } = await import("@/lib/audit");
    expect(vi.mocked(logAudit)).not.toHaveBeenCalled();
  });

  it("always emails a member self-edit by default (#1696)", async () => {
    // Default session (a plain member owner) resolves to the USER actor, whose
    // edits always notify.
    const response = await runZeroNetDateChange({});
    expect(response.status).toBe(200);

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).toHaveBeenCalledTimes(1);
  });

  it("rejects notifyMember from a member self-edit with 403 under real role resolution (#1696)", async () => {
    // Default session resolves to the USER actor via the REAL
    // bookingManagementAuthorizationRole, so any notify flag is refused before
    // the service runs — a member can never suppress their own notification.
    const response = await runZeroNetDateChange({ notifyMember: false });
    expect(response.status).toBe(403);

    const { sendBookingModifiedEmail } = await import("@/lib/email");
    expect(vi.mocked(sendBookingModifiedEmail)).not.toHaveBeenCalled();
  });

  /**
   * #4344 wave C2: an edit review raised before #4317 that is still OPEN no
   * longer holds a batch edit up. The retired pending-review fence refused every
   * money-affecting edit while one was open; each case arranges an OPEN row where
   * it read, so putting it back would turn these into refusals.
   */
  describe("an old open edit review does not hold a batch edit up (#4344 wave C2)", () => {
    const openReview = {
      id: "task-open",
      occurrenceKey: "edit-financial-review:v1:abc",
      amountCents: null,
      raisedAmountCents: null,
      reviewContext: null,
    };

    function twoGuestBooking() {
      return makeBooking({
        status: "PAYMENT_PENDING",
        payment: {
          id: "p1",
          bookingId: "bk1",
          amountCents: 5000,
          source: "STRIPE",
          status: "PENDING",
          stripePaymentIntentId: "pi_1",
          xeroInvoiceId: null,
          refundedAmountCents: 0,
          changeFeeCents: 0,
        },
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1",
            priceCents: 2500,
          },
          {
            id: "g2",
            bookingId: "bk1",
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
            memberId: null,
            priceCents: 2500,
          },
        ],
      });
    }

    async function runBatch(
      tx: ReturnType<typeof makeTx>,
      input: Record<string, unknown>,
    ) {
      const { modifyBookingBatch } = await import(
        "@/lib/booking-batch-modification-service"
      );
      return modifyBookingBatch({
        format: CLUB_FORMAT_TEST,
        todayAtClub: FIXTURE_CLUB_DAY,
        bookingId: "bk1",
        actor: { id: "officer-1", role: "ADMIN" },
        input: input as never,
        ipAddress: "127.0.0.1",
        tx: tx as never,
        preTransaction: TX_MODE_PRE_TRANSACTION,
      });
    }

    it("lets a name correction through, unpriced", async () => {
      const tx = makeTx(twoGuestBooking());
      tx.manualRefundTask.findFirst.mockResolvedValue(openReview);

      const result = await runBatch(tx, {
        guestUpdates: [{ guestId: "g2", firstName: "Robert", lastName: "Smith" }],
      });

      expect(result.priceDiffCents).toBe(0);
      expect(mockCalculateBookingPrice).not.toHaveBeenCalled();
    });

    it("prices and saves a structural edit while the review is open", async () => {
      const tx = makeTx(twoGuestBooking());
      tx.manualRefundTask.findFirst.mockResolvedValue(openReview);
      mockCalculateBookingPrice.mockReturnValue({
        totalPriceCents: 7500,
        guests: [
          { priceCents: 2500, perNightCents: [2500], nightDates: [] },
          { priceCents: 2500, perNightCents: [2500], nightDates: [] },
          { priceCents: 2500, perNightCents: [2500], nightDates: [] },
        ],
      });

      const result = await runBatch(tx, {
        addGuests: [
          { firstName: "New", lastName: "Guest", ageTier: "ADULT", isMember: false },
        ],
      });

      expect(result.priceDiffCents).toBe(2500);
      expect(tx.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ finalPriceCents: 7500 }),
        }),
      );
      expect(tx.bookingModification.create).toHaveBeenCalled();
    });
  });

  /**
   * An edit to a booking that has NOT started yet — the path members actually
   * use. The frozen clock puts "today" at 2026-07-01, so the default fixture's
   * stay (20-22 Aug 2026) is entirely in the future and every case here is
   * pre-check-in by construction.
   */
  describe("#4317 an edit to a booking that has not started is priced from stored data", () => {
    // #3166 PARKED these edits. #4317 (epic #4302, owner decision D1) prices
    // them: each night a guest holds is valued from its stored row and the
    // guest's stored total (`valueStrandNights`, INV-MOD-028), locked at that
    // value, and only a night the edit buys is priced fresh. The engine is
    // mocked flat here (`pricesNightsHandedIn`), so these cases pin what the
    // door does with the answer — the rows and provenance it writes, the money
    // it settles, and that it raises nothing; the valued figures themselves are
    // pinned against the real engine in the planner suite and against Postgres
    // in `edit-auto-pricing-doors.realdb.test.ts`.
    /** A pre-check-in booking whose single strand carries no stored night rows. */
    function unreadableBooking() {
      return makeBooking({
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1" as string | null,
            priceCents: 5000,
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-22T00:00:00.000Z"),
            // Explicitly none — a legacy strand, or one from a booking created by
            // approving a request (#2739). Stated rather than omitted so the
            // fixture's own reconciling default cannot quietly fill them in.
            nights: [] as Array<{ stayDate: Date; priceCents: number | null }>,
          },
        ],
      });
    }

    async function runPreCheckInBatch(
      tx: ReturnType<typeof makeTx>,
      input: Record<string, unknown>,
    ) {
      const { modifyBookingBatch } = await import(
        "@/lib/booking-batch-modification-service"
      );
      return modifyBookingBatch({
        format: CLUB_FORMAT_TEST,
        todayAtClub: FIXTURE_CLUB_DAY,
        bookingId: "bk1",
        actor: { id: "officer-1", role: "ADMIN" },
        input: input as never,
        ipAddress: "127.0.0.1",
        tx: tx as never,
        preTransaction: TX_MODE_PRE_TRANSACTION,
      });
    }

    beforeEach(() => {
      mockCalculateBookingPrice.mockImplementation(
        pricesNightsHandedIn(2500, 3000) as never,
      );
    });

    it("T4/T8: prices a check-out extension on a booking with no stored rows, and raises nothing", async () => {
      // $50 stored for two nights with no rows: each is worth $25 (R2). The
      // extension buys the 22nd at $25, so the booking goes from $50 to $75.
      const tx = makeTx(unreadableBooking());

      const result = await runPreCheckInBatch(tx, { checkOut: "2026-08-23" });

      expect(tx.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            checkOut: new Date("2026-08-23T00:00:00.000Z"),
            totalPriceCents: 7500,
            finalPriceCents: 7500,
          }),
        }),
      );
      expect(result.priceDiffCents).toBe(2500);
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();

      // Every night is written with a value: the two held at their share,
      // provenance EVEN_SPLIT, and the one bought as SOLD.
      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ stayDate: Date; priceCents: number | null; priceSource: string }>;
        }
      ).data;
      expect(
        nightRows.map((row) => ({
          date: row.stayDate.toISOString().slice(0, 10),
          priceCents: row.priceCents,
          priceSource: row.priceSource,
        })),
      ).toEqual([
        { date: "2026-08-20", priceCents: 2500, priceSource: "EVEN_SPLIT" },
        { date: "2026-08-21", priceCents: 2500, priceSource: "EVEN_SPLIT" },
        { date: "2026-08-22", priceCents: 2500, priceSource: "SOLD" },
      ]);
      const guestUpdate = tx.bookingGuest.update.mock.calls[0][0] as {
        data: { priceCents?: number };
      };
      expect(guestUpdate.data.priceCents).toBe(7500);
    });

    it("D8: moving a booking with no stored rows charges the normal change fee, which a parked edit never did", async () => {
      const { calculateChangeFee } = await import("@/lib/change-fee");
      vi.mocked(calculateChangeFee).mockReturnValue({ feeCents: 2500 } as never);
      try {
        const tx = makeTx(unreadableBooking());
        const result = await runPreCheckInBatch(tx, {
          checkIn: "2026-08-24",
          checkOut: "2026-08-26",
        });

        expect(result.changeFeeCents).toBe(2500);
        expect(tx.manualRefundTask.create).not.toHaveBeenCalled();
      } finally {
        vi.mocked(calculateChangeFee).mockReturnValue({ feeCents: 0 } as never);
      }
    });

    it("T8: keeps a readable night byte for byte and values only the unreadable one", async () => {
      // A PARTIAL strand: the 20th carries $25 and the 21st a -$1 row, which is
      // not money. R2 keeps the $25 and values the 21st at the $25 the stored
      // $50 has left; the 22nd is bought fresh.
      const booking = makeBooking({
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1" as string | null,
            priceCents: 5000,
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-22T00:00:00.000Z"),
            nights: [
              { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500, priceSource: "SOLD" },
              { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: -100 },
            ],
          },
        ],
      });
      const tx = makeTx(booking);

      const result = await runPreCheckInBatch(tx, { checkOut: "2026-08-23" });

      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ stayDate: Date; priceCents: number | null; priceSource: string }>;
        }
      ).data;
      expect(
        nightRows.map((row) => ({
          date: row.stayDate.toISOString().slice(0, 10),
          priceCents: row.priceCents,
          priceSource: row.priceSource,
        })),
      ).toEqual([
        { date: "2026-08-20", priceCents: 2500, priceSource: "SOLD" },
        { date: "2026-08-21", priceCents: 2500, priceSource: "EVEN_SPLIT" },
        { date: "2026-08-22", priceCents: 2500, priceSource: "SOLD" },
      ]);
      expect(result.priceDiffCents).toBe(2500);
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();
    });

    it("T2: removing an exact guest beside a companion with no rows credits the departing guest's stored total", async () => {
      // g1 carries $50 with no rows; g2 holds two $25 nights. Removing g2 credits
      // its stored $50 and leaves g1's $50 exactly where it was — nothing parks.
      const booking = makeBooking({
        totalPriceCents: 10000,
        finalPriceCents: 10000,
        guests: [
          {
            id: "g1",
            bookingId: "bk1",
            firstName: "Alice",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "m1" as string | null,
            priceCents: 5000,
            stayStart: new Date("2026-08-20T00:00:00.000Z"),
            stayEnd: new Date("2026-08-22T00:00:00.000Z"),
            nights: [] as Array<{ stayDate: Date; priceCents: number | null }>,
          },
          {
            id: "g2",
            bookingId: "bk1",
            firstName: "Bob",
            lastName: "Guest",
            ageTier: "ADULT",
            isMember: false,
            memberId: null as string | null,
            priceCents: 5000,
            nights: [
              { stayDate: new Date("2026-08-20T00:00:00.000Z"), priceCents: 2500 },
              { stayDate: new Date("2026-08-21T00:00:00.000Z"), priceCents: 2500 },
            ],
          },
        ],
      });
      const tx = makeTx(booking);

      const result = await runPreCheckInBatch(tx, {
        removeGuestIds: ["g2"],
        settlementMethod: "card",
      });

      expect(tx.bookingGuest.delete).toHaveBeenCalledWith({ where: { id: "g2" } });
      expect(result.priceDiffCents).toBe(-5000);
      expect(tx.booking.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ totalPriceCents: 5000 }),
        }),
      );
      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();
    });

    it("CONTROL: the identical edit on a readable booking prices and settles the same way", async () => {
      const tx = makeTx(withSoldNightProvenance(makeBooking()));

      const result = await runPreCheckInBatch(tx, { checkOut: "2026-08-23" });

      expect(tx.manualRefundTask.create).not.toHaveBeenCalled();
      expect(result.priceDiffCents).toBe(2500);
      const nightRows = (
        tx.bookingGuestNight.createMany.mock.calls[0][0] as {
          data: Array<{ priceCents: number | null }>;
        }
      ).data;
      expect(nightRows.map((row) => row.priceCents)).toEqual([2500, 2500, 2500]);
    });
  });
});
