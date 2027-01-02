/**
 * Issue #1093 regression: edit paths must price existing guests over exactly
 * the nights they hold (their stored BookingGuestNight set), never the full
 * booking range. A partial-stay (gap) guest must not grow phantom nights —
 * priced at current season rates — because someone else was added or removed,
 * and a date change resets everyone to the full new range (the documented
 * batch-path policy) while re-syncing their night rows.
 *
 * Unlike fix-mod-payment.test.ts this harness keeps the REAL pricing engine
 * (calculateBookingPrice + membership-type policy wrapper) and fakes only the
 * database and side-effect leaf modules, so the assertions pin actual money
 * math end-to-end through each path.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// #5238: these cases pin the save's own writes, driven through the route, not
// the door's rule that a save carries its preview's figures (pinned by
// `modify-quoted-figures.test.ts`), so their figure-less bodies still reach it.
// ALP-1035: an edit's cash basis reads the card plan's hold-back; these payments have no open card refund row.
vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
  (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));
vi.mock("@/lib/edit-quoted-figures", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/edit-quoted-figures")),
  requireEditQuotedFigures: () => {},
}));
import { NextRequest } from "next/server";

const mockTransaction = vi.fn();
const mockMemberCount = vi.fn();
const mockMemberFindUnique = vi.fn();
const mockGlobalLodgeSettingsFindUnique = vi.fn(async (): Promise<{ capacity: number | null }> => ({ capacity: 100 }));

// #3582: an edit's and a review closure's ledger lines are posted by one sync,
// proved in its own suites and against Postgres; this suite tests what it
// always tested.
vi.mock("@/lib/booking-ledger-modification-sync", () => ({
  postModificationLedgerLines: vi.fn().mockResolvedValue(undefined),
  postReviewClosureLedgerLines: vi.fn().mockResolvedValue(undefined),
}));
// #5061 follow-up: no capture here is disputed; the edit's hold is proved in
// `stripe-dispute-edit.realdb.test.ts`.
vi.mock("@/lib/stripe-dispute-hold", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-dispute-hold")),
  paymentDisputedCaptureCents: async () => ({ cents: 0, disputes: [] }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #3954: no increase is waiting on its mint's recovery for a reduction to net off.
    paymentRecoveryOperation: { findMany: vi.fn(async () => []) },
    manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })), findMany: vi.fn().mockResolvedValue([]) },
    // #3341: the REAL supersede reads the live ADDITIONAL asks a mint retires.
    // The fixture payment carries none, so the ledger holds none.
    paymentTransaction: { findMany: vi.fn().mockResolvedValue([]) },
    $transaction: (...args: unknown[]) => {
      const fn = args[0];
      if (typeof fn === "function") return (mockTransaction as any)(fn);
      return Promise.resolve();
    },
    member: { count: mockMemberCount, findUnique: mockMemberFindUnique },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    booking: {
      // The ordinary-edit Xero lock-date guard's advisory pre-transaction
      // read (#1729); null skips the guard (the in-transaction re-read owns
      // the 404).
      findUnique: vi.fn().mockResolvedValue(null),
    },
    bookingRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    // #1982: default lodge capacity is a self-healed DB override. The GLOBAL
    // client's read is what a default-lodge lookup outside the save reaches; the
    // save's own is `makeTx`'s, so the two lodges can be told apart (#3407 review).
    lodgeSettings: { findUnique: () => mockGlobalLodgeSettingsFindUnique() },
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) => mockRequireActiveSessionUser(...args),
}));
vi.mock("@/lib/capacity", () => ({
  checkCapacity: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
  getOccupiedBedsForNight: vi.fn().mockReturnValue(0),
  // Multi-lodge: edit-path repricing takes the per-lodge serialising lock.
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
  LODGE_CAPACITY: 29,
}));
vi.mock("@/lib/booking-policies", () => ({
  validateMinimumStay: vi.fn().mockResolvedValue({ valid: true, violations: [] }),
  formatViolationsDetail: vi.fn().mockReturnValue(""),
}));
vi.mock("@/lib/change-fee", () => ({
  calculateChangeFee: vi.fn().mockReturnValue({ feeCents: 0, fromTierRefundPct: 0, toTierRefundPct: 0 }),
}));
vi.mock("@/lib/cancellation", () => ({
  daysUntilDate: vi.fn().mockReturnValue(30),
  loadCancellationPolicy: vi.fn().mockResolvedValue([]),
  getNonMemberHoldDays: vi.fn().mockResolvedValue(7),
  getNonMemberHoldPolicy: vi.fn().mockResolvedValue({
    enabled: true,
    holdDays: 7,
    source: "default",
  }),
  calculateDualRefundAmounts: vi.fn((basisAmountCents: number) => ({
    cardRefundAmountCents: basisAmountCents,
    cardRefundPercentage: 100,
    creditRefundAmountCents: basisAmountCents,
    creditRefundPercentage: 100,
  })),
}));
vi.mock("@/lib/promo", () => ({
  validatePromoCodeRules: vi.fn().mockReturnValue(null),
  validateAndCalculatePromoDiscount: vi.fn().mockResolvedValue({
    discount: { adjustmentTargets: [], discountCents: 0, priceAdjustmentCents: 0, freeNightsUsed: 0, eligibleGuestCount: 0, allocations: [] },
    beneficiaryMemberIds: [],
  }),
  calculatePromoDiscountForGuestRates: vi.fn().mockReturnValue({ discountCents: 0, priceAdjustmentCents: 0, freeNightsUsed: 0, eligibleGuestCount: 0, allocations: [] }),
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
  releasePromoRedemptions: vi.fn().mockResolvedValue(undefined),
  getMemberFreeNightsUsed: vi.fn().mockResolvedValue(0),
}));
vi.mock("@/lib/stripe", () => ({
  processRefund: vi.fn().mockResolvedValue({ id: "re_1" }),
  createPaymentIntent: vi.fn().mockResolvedValue({ id: "pi_additional", client_secret: "secret" }),
  findOrCreateCustomer: vi.fn().mockResolvedValue({ id: "cus_123" }),
  getPaymentIntent: vi.fn(),
  constructWebhookEvent: vi.fn(),
  listRefundsForCharge: vi.fn().mockResolvedValue([]),
  cancelPaymentIntentIfCancellable: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn(), createAuditLog: vi.fn() }));
vi.mock("@/lib/email", () => ({
  sendBookingModifiedEmail: vi.fn().mockResolvedValue(undefined),
  sendBookingConfirmedEmail: vi.fn().mockResolvedValue(undefined),
  sendAdminPaymentFailureAlert: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-supplementary-invoices", () => ({
  createXeroSupplementaryInvoice: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-modification-credit-notes", () => ({
  createXeroCreditNoteForModification: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-token-store", () => ({
  isXeroConnected: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/xero-booking-invoices", () => ({
  createXeroInvoiceForBooking: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-credit-notes", () => ({
  createXeroCreditNote: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: vi.fn().mockResolvedValue({ queueOperationId: "op1", message: "queued" }),
  enqueueXeroBookingInvoiceUpdateOperation: vi.fn().mockResolvedValue({ queueOperationId: "op2", message: "queued" }),
  enqueueXeroRefundCreditNoteOperation: vi.fn().mockResolvedValue({ queueOperationId: "op3", message: "queued" }),
  enqueueXeroModificationCreditNoteOperation: vi.fn().mockResolvedValue({ queueOperationId: "op5", message: "queued" }),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn().mockResolvedValue(null),
  recordSkippedXeroBookingInvoiceUpdateOperation: vi.fn().mockResolvedValue({ queueOperationId: "op6", message: "skipped" }),
  releaseXeroSupplementaryInvoiceOperationsForPaymentIntent: vi.fn().mockResolvedValue({ released: 0, queueOperationIds: [] }),
}));
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({
  enqueueXeroSupplementaryInvoiceOperation: vi.fn().mockResolvedValue({ queueOperationId: "op4", message: "queued" }),
}));
vi.mock("@/lib/xero-supplementary-invoice-late-capture", () => ({
  releaseXeroSupplementaryInvoiceForCapturedPaymentIntent: vi.fn().mockResolvedValue({ released: 0, queueOperationIds: [], outcome: "none-queued" }),
}));
vi.mock("@/lib/xero-booking-edit-settlement", () => ({
  queueXeroBookingEditSettlement: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/webhook-log", () => ({ recordWebhookLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/payment-transactions", () => ({
  upsertPaymentIntentTransaction: vi.fn().mockResolvedValue({}),
  refundPaymentTransactions: vi.fn().mockResolvedValue({
    refunds: [{ refundId: "re_1", paymentIntentId: "pi_original", amountCents: 0 }],
  }),
  findPaymentTransactionByIntentId: vi.fn().mockResolvedValue(null),
  markPaymentIntentTransactionSucceeded: vi.fn().mockResolvedValue({}),
  markPaymentIntentTransactionFailed: vi.fn().mockResolvedValue({}),
  syncRefundsFromStripeCharge: vi.fn(),
}));
vi.mock("@/lib/payment-recovery", () => ({
  enqueueAdditionalPaymentIntentRecovery: vi.fn().mockResolvedValue({ id: "recovery_additional" }),
  completeCanceledSupersededPaymentIntentRecovery: vi.fn().mockResolvedValue(undefined),
  queueSupersededPaymentIntentRefundRecovery: vi.fn().mockResolvedValue(undefined),
  queueRefundRecoveryOperation: vi.fn().mockResolvedValue(undefined),
  // #4992: the edit writes its own-card refund debt inside its transaction.
  enqueueBookingModificationRefundRecovery: vi.fn().mockResolvedValue({ id: "recovery_modification_refund" }),
  getStripePaymentMethodId: vi.fn().mockReturnValue(null),
}));
// #3341 (`INV-OPS-015`): the ADDITIONAL supersede stays REAL. The price
// increases here mint an ask, so it runs - over a ledger that, like the fixture
// payment, holds no earlier live ask, which the prisma double above answers.
vi.mock("@/lib/booking-payment-cleanup", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-payment-cleanup")),
  queueSupersededPrimaryIntentCancellations: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/chore-cleanup", () => ({
  cleanupChoreAssignmentsForDateChange: vi.fn().mockResolvedValue({ choreWarnings: [] }),
  cleanupChoreAssignmentsForGuestStayRanges: vi.fn().mockResolvedValue({ choreWarnings: [] }),
}));
vi.mock("@/lib/waitlist", () => ({
  processWaitlistForDates: vi.fn().mockResolvedValue(undefined),
  WAITLIST_OFFER_HOURS: 48,
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithGlobalLockHeld: vi.fn().mockResolvedValue(undefined),
  reconcileBedAllocationsForBookingWithLodgeLockHeld: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/member-credit", () => ({
  // #4517 M5b review M1: the edit doors' owner key before any Payment write.
  lockBookingOwnerCreditLedger: async () => undefined,
  createBookingModificationCredit: vi.fn().mockResolvedValue({ id: "credit1" }),
  // #3809: a paid booking's reduction asks whether credit is applied; none here.
  deriveBookingAppliedCreditCents: vi.fn().mockResolvedValue(0),
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));
vi.mock("@/lib/booking-events", () => ({
  recordBookingEvent: vi.fn().mockResolvedValue(undefined),
}));

/**
 * #3167: a seam for TRUNCATING the pricing engine's per-night vector for one
 * guest, so the night-row refusal for an added guest can be reached at all.
 *
 * Null (the default, restored in `beforeEach`) passes the real breakdown
 * straight through, so every other test in this file prices exactly as it did.
 * The partial mock keeps the real module via `importOriginal` — the save also
 * reads `assertMembershipTypeBookingAllowed` and the policy error class from
 * here, and replacing the module outright would take those with it.
 */
const shortenPricing = vi.hoisted(() => ({
  guestIndex: null as number | null,
  /**
   * #2801: the OTHER half of the same undeclared relation. `guestIndex` above
   * shortens one guest's per-night vector; this drops a guest's row from the
   * breakdown entirely, which is what a producer returning fewer rows than it
   * was given guests would do. `PriceBreakdown` declares no length relation to
   * its input either, so that shape type-checks exactly as the disagreeing pair
   * does, and this seam is the only way to reach the save's refusal.
   */
  dropGuestIndex: null as number | null,
}));
vi.mock("@/lib/membership-type-policy", async (importOriginal) => {
  const actual =
    (await importOriginal()) as typeof import("@/lib/membership-type-policy");
  return {
    ...actual,
    priceBookingGuestsWithMembershipTypePolicy: async (
      ...args: Parameters<typeof actual.priceBookingGuestsWithMembershipTypePolicy>
    ) => {
      const breakdown = await actual.priceBookingGuestsWithMembershipTypePolicy(
        ...args,
      );
      const dropIndex = shortenPricing.dropGuestIndex;
      if (dropIndex !== null) {
        return {
          ...breakdown,
          guests: breakdown.guests.filter((_, i) => i !== dropIndex),
        };
      }
      const index = shortenPricing.guestIndex;
      if (index === null) return breakdown;
      const guest = breakdown.guests[index];
      // Drop the LAST per-night amount only. `nightDates` is untouched, which is
      // exactly the disagreeing pair the breakdown type permits and nothing
      // currently produces.
      return {
        ...breakdown,
        guests: breakdown.guests.map((g, i) =>
          i === index
            ? { ...g, perNightCents: guest.perNightCents.slice(0, -1) }
            : g,
        ),
      };
    },
  };
});

import { auth } from "@/lib/auth";
import { checkCapacity, checkCapacityForGuestRanges } from "@/lib/capacity";
import logger from "@/lib/logger";

/**
 * #3123 — the club's day now arrives at these lock-bound entry points as a
 * REQUIRED argument, resolved by the caller outside its transaction
 * (`INV-LOCK-004`). This is the same day the frozen clock's default instant
 * produced before the migration, so every assertion below is unchanged.
 */
const CLUB_TODAY_DATE_ONLY = new Date("2026-07-01T00:00:00.000Z");
import {
  fenceHostingCoverageQueue,
  fenceHostingPolicyFindMany,
  fenceMemberFindMany,
  hostingMemberRow,
  recordingBookingDouble,
} from "@/lib/__tests__/support/hosting-participant-fence-double";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { addGuestsInEditBooking } from "./support/edit-booking-add-guests";
import { expectNothingWritten } from "./support/expect-nothing-written";
import { memberMoneyTestContext } from "./support/member-money-fixtures";
import { MISSING_NIGHTLY_RATE_MESSAGE, missingNightlyRateOfficerMessage } from "@/lib/policies/missing-nightly-rate";

const mockedAuth = vi.mocked(auth);
const mockedCheckCapacity = vi.mocked(checkCapacity);
const mockedCheckCapacityForGuestRanges = vi.mocked(checkCapacityForGuestRanges);

function makeSession() {
  return { user: { id: "m1", role: "MEMBER", accessRoles: [{ role: "USER" }], email: "alice@test.com" } };
}

const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-05T00:00:00.000Z"); // 4 nights: Aug 1-4

/**
 * Every scenario here edits a booking that has NOT started — that is the
 * "future" edit mode these self-service routes serve, and the prices asserted
 * below are the future-edit reprice. Left on the real clock the suite quietly
 * changed meaning once the NZ calendar date reached CHECK_IN: getBookingEditPolicy
 * then classifies the same fixture as "in-progress" and the routes correctly
 * answer 400 ("Use the full booking edit flow ..."). Pin the clock so the
 * scenario under test stays the intended one; the in-progress edit path has its
 * own deliberate coverage in batch-modify-payment.test.ts.
 *
 * Only `Date` is faked — real timers still run, so awaited promises resolve
 * normally. The booking dates are untouched, so seasonal rates and every money
 * assertion below are unchanged.
 */
const FIXED_NOW = new Date("2026-07-15T00:00:00.000Z"); // NZ 2026-07-15 12:00

function night(day: string, priceCents: number) {
  return {
    stayDate: new Date(`2026-08-0${day}T00:00:00.000Z`),
    priceCents,
    priceSource: "SOLD" as const,
  };
}

/**
 * Booking with two guests booked at 5000/night when current member rate is
 * 6000: g1 stays all 4 nights; g2 is the gap-stay guest holding only Aug 1
 * and Aug 3 (stay envelope Aug 1-4, night set with a hole at Aug 2).
 */
function makeBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: "bk1",
    memberId: "m1",
    // Booking.lodgeId is NOT NULL in the schema, so a real row always carries
    // one. Omitting it here let the hosting participant fence compare
    // "bk1:m1:undefined" on both sides and pass vacuously (#2619).
    lodgeId: "lodge-1",
    checkIn: CHECK_IN,
    checkOut: CHECK_OUT,
    status: "PAID",
    totalPriceCents: 30000,
    discountCents: 0,
    promoAdjustmentCents: 0,
    finalPriceCents: 30000,
    hasNonMembers: false,
    nonMemberHoldUntil: null,
    requiresAdminReview: false,
    adminReviewStatus: null,
    guests: [
      {
        id: "g1",
        bookingId: "bk1",
        firstName: "Alice",
        lastName: "Smith",
        ageTier: "ADULT",
        isMember: true,
        memberId: "m1",
        // #2675: the hosting evaluator reads the LIVE Member row off this
        // relation, never the `isMember` snapshot beside it, and treats a null
        // consentStatus as "no consent was ever needed", i.e. operationally
        // present. A guest row claiming membership without a `member` relation
        // is a shape production cannot emit — the review's select always
        // hydrates it — and it does not degrade gracefully: `undefined !== null`
        // is true, so `memberIsInGoodStanding` reads `undefined.active` and the
        // seam throws the moment an active hosting mode lets the evaluator run.
        consentStatus: null,
        member: hostingMemberRow("m1"),
        priceCents: 20000,
        stayStart: CHECK_IN,
        stayEnd: CHECK_OUT,
        nights: [night("1", 5000), night("2", 5000), night("3", 5000), night("4", 5000)],
      },
      {
        id: "g2",
        bookingId: "bk1",
        firstName: "Gappy",
        lastName: "Stayer",
        ageTier: "ADULT",
        isMember: true,
        // #1930, E4: a member guest resolves to its own (member) rate only via
        // a memberId; the rate resolver treats isMember-true-with-null-memberId
        // as a non-member. Give this member guest a memberId so it keeps the
        // member rate on reprice (see the note flagged to the orchestrator).
        memberId: "m2",
        // #2675, as for g1 — and the sparse night set above is what the hosting
        // evaluator counts for her, exactly as it is what the pricing engine
        // counts. `toHostingParticipants` prefers `nights` over the
        // stayStart..stayEnd envelope precisely so a gap stay is not credited
        // with the Aug 2 night she is not here for.
        consentStatus: null,
        member: hostingMemberRow("m2"),
        priceCents: 10000,
        stayStart: CHECK_IN,
        stayEnd: new Date("2026-08-04T00:00:00.000Z"),
        nights: [night("1", 5000), night("3", 5000)],
      },
    ],
    payment: {
      id: "p1",
      bookingId: "bk1",
      amountCents: 30000,
      source: "STRIPE",
      status: "SUCCEEDED",
      stripePaymentIntentId: "pi_original",
      stripeCustomerId: "cus_123",
      xeroInvoiceId: "inv_primary",
      refundedAmountCents: 0,
      changeFeeCents: 0,
      additionalPaymentIntentId: null,
      additionalAmountCents: 0,
      additionalPaymentStatus: null,
    },
    member: { id: "m1", email: "alice@test.com", firstName: "Alice", lastName: "Smith" },
    promoRedemptions: [],
    nightAdjustments: [],
    ...overrides,
  };
}

const CURRENT_SEASON = [{
  id: "s1",
  startDate: new Date("2026-04-01T00:00:00.000Z"),
  endDate: new Date("2026-10-31T00:00:00.000Z"),
  // Membership-type-keyed rates (#1930, E4): FULL members 6000, NON_MEMBER 8000.
  membershipTypeRates: [
    { membershipTypeId: "type-full", ageTier: "ADULT", pricePerNightCents: 6000 },
    { membershipTypeId: "type-nonmember", ageTier: "ADULT", pricePerNightCents: 8000 },
  ],
}];

function makeTx(
  booking: ReturnType<typeof makeBooking>,
  options?: {
    groupDiscountSetting?: {
      enabled: boolean;
      minGroupSize: number;
      summerOnly: boolean;
      /**
       * #2770 (INV-MOD-026): whether a LATER EDIT earns the discount on the
       * nights it buys. Omitted means `true` below, which is the column's own
       * NOT NULL default and the behaviour every edit path already had — so a
       * case that does not mention it reads exactly as it did before #2770.
       */
      applyToEdits?: boolean;
    } | null;
  },
) {
  const fenceBooking = recordingBookingDouble(async () => booking);
  return {
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    // MG3 (#2308) C1: `markCrossFamilyGuestsOnBooking` re-derives the D-8 marker
    // over the whole proposed party from the booker's family groups, so the date
    // path reads these two rows before the person-night guard. This fixture is
    // about pricing and settlement, and was written when every member-linked
    // guest on it was the booker's own household — so that is what it says here,
    // rather than leaving the boundary to fall out of an empty mock.
    familyGroupMember: {
      findMany: vi.fn().mockImplementation(async (args: {
        where?: { familyGroupId?: unknown; memberId?: unknown };
      }) =>
        args?.where?.familyGroupId
          ? [
              booking.memberId,
              ...booking.guests.map(
                (guest: { memberId?: string | null }) => guest.memberId,
              ),
            ]
              .filter((memberId): memberId is string => Boolean(memberId))
              .map((memberId) => ({ memberId, familyGroupId: "fg-fixture" }))
          : [{ memberId: booking.memberId, familyGroupId: "fg-fixture" }],
      ),
    },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    // #2623 T5 / #2675: an ACTIVE mode, so the gate in front of the participant
    // fence lets these seams reach it. `[]` resolved to DISABLED and took the
    // gate's early return, switching the fence off in every scenario here.
    // ADMIN_REVIEW_REQUIRED rather than the helper's ENFORCED default: under
    // ENFORCED a hosting violation REFUSES the booking write outright and
    // `settleSameOwnerDependentCoverage` fans out into coverage-incident and
    // queue writes this harness models nothing of, whereas review-only records a
    // snapshot and leaves every money assertion below untouched.
    adultMemberHostingPolicy: {
      findMany: fenceHostingPolicyFindMany({ mode: "ADMIN_REVIEW_REQUIRED" }),
    },
    hostingCoverageReevaluation: fenceHostingCoverageQueue(),
    // #2619: the participant fence re-reads the locked Member rows and each
    // source booking's owner/lodge under the lock. An empty booking.findMany
    // made it report drift on data that never changed.
    booking: {
      findUnique: fenceBooking.findUnique,
      findMany: fenceBooking.findMany,
      update: vi.fn().mockImplementation(({ data }) =>
        Promise.resolve({ ...booking, ...data, guests: booking.guests, payment: booking.payment })),
    },
    bookingGuest: {
      // Person-night guard (#1157) queries member-linked guests on the new
      // range; no other live booking exists in these fixtures, so no conflict.
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: "new-g", ...data })),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    groupDiscountSetting: {
      // The group discount substitutes the FULL type for true non-members
      // (#1930, E4), preserving the old "upgrade non-members to member rate".
      findUnique: vi
        .fn()
        .mockResolvedValue(
          options?.groupDiscountSetting
            ? {
                applyToEdits: true,
                ...options.groupDiscountSetting,
                rateMembershipTypeId: "type-full",
              }
            : null,
        ),
    },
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
    // #3954: no increase is waiting on its mint's recovery for a reduction to net off.
    paymentRecoveryOperation: { findMany: vi.fn(async () => []) },
    manualRefundTask: {
      // #3827 (`INV-PAY-117`): no open edit refund hand-back on file.
      aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    bookingModification: { create: vi.fn().mockResolvedValue({ id: "mod1" }) },
    bookingRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    payment: { update: vi.fn().mockResolvedValue({}) },
    season: { findMany: vi.fn().mockResolvedValue(CURRENT_SEASON) },
    // Multi-lodge: edit-path repricing resolves the booking's lodge via
    // getDefaultLodgeId when the booking carries none (single-lodge default).
    lodge: { findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }) },
    // #1982: default lodge capacity is a self-healed DB override.
    lodgeSettings: { findUnique: async () => ({ capacity: 100 }) },
    promoRedemption: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue({}) },
    choreAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // Rate resolver (#1930, E4): member guests (with a memberId) resolve to the
    // FULL type (role default) -> member rate; the built-in NON_MEMBER type
    // backs true non-members and the discount substitution.
    member: {
      // #2619: the participant fence's id-only re-read is answered by the
      // helper (which sorts, as the fence requires); the rate resolver's read
      // keeps the rows it always served. One delegate deliberately — a second
      // `member:` key in this literal would be silently overridden.
      findMany: fenceMemberFindMany([], async (args: unknown) =>
        ((args as { where?: { id?: { in?: string[] } } })?.where?.id?.in ?? []).map((id) => ({
          id,
          firstName: "Member",
          lastName: "Test",
          email: `${id}@test.com`,
          role: "MEMBER",
          ageTier: "ADULT",
        })),
      ),
      findUnique: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(1),
    },
    seasonalMembershipAssignment: { findMany: vi.fn().mockResolvedValue([]) },
    membershipType: {
      findMany: vi.fn().mockResolvedValue([
        { id: "type-full", key: "FULL", bookingBehavior: "MEMBER_RATE", subscriptionBehavior: "REQUIRED", name: "Full", isActive: true, isBuiltIn: true },
        { id: "type-nonmember", key: "NON_MEMBER", bookingBehavior: "NON_MEMBER_RATE", subscriptionBehavior: "NOT_REQUIRED", name: "Non-Member", isActive: true, isBuiltIn: true },
      ]),
    },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
}

/** What each night of the added guest was sold for, in date order, from the rows the save wrote. */
function addedGuestNightPrices(tx: ReturnType<typeof makeTx>): number[] {
  return tx.bookingGuestNight.createMany.mock.calls
    .flatMap(([args]: any[]) => args.data)
    .filter((row: any) => row.bookingGuestId === "new-g")
    .map((row: any) => row.priceCents);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  mockMemberCount.mockResolvedValue(1);
  mockGlobalLodgeSettingsFindUnique.mockResolvedValue({ capacity: 100 });
  mockMemberFindUnique.mockResolvedValue({
    id: "m1",
    active: true,
    email: "alice@test.com",
    firstName: "Alice",
  } as any);
  mockedAuth.mockResolvedValue(makeSession() as any);
  mockedCheckCapacity.mockResolvedValue({ available: true, availableBeds: 20 } as any);
  mockedCheckCapacityForGuestRanges.mockResolvedValue({ available: true, minAvailable: 20, nightDetails: [] } as any);
  // #3167: back to the engine's real breakdown for every test that does not ask
  // for a truncated one (`vi.clearAllMocks` does not reset a plain value).
  shortenPricing.guestIndex = null;
  shortenPricing.dropGuestIndex = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("guest add prices existing guests over their stored nights (#1093)", () => {
  it("leaves a gap-stay guest's price untouched when another guest is added", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);
    expect(res.status).toBe(200);

    // New guest: 4 nights at the current 8000 rate (a member guest without a
    // linked memberId prices as non-member). The pre-fix bug additionally
    // added phantom Aug 2 + Aug 4 nights at 6000 to the gap-stay guest,
    // inflating the total by a further 12000 (74000 in all).
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(30000 + 32000);
    expect(bookingUpdate.finalPriceCents).toBe(62000);

    // The added guest joins the uniform night-row model: one row per night.
    expect(addedGuestNightPrices(tx)).toEqual([8000, 8000, 8000, 8000]);
  });
});

/**
 * #4317 (R2, `INV-MOD-028`): a night whose stored price is blank, left behind by
 * an edit parked before #4317, is valued at what the stored total has left and
 * locked there, so the existing guest stays where they were and the add costs
 * exactly the added guest. The case above is its control: the same add on
 * readable nights comes to the same figures.
 */
describe("#4317 adding a guest to a booking with a blank night charges exactly the added guest", () => {
  it("T1/T8: adds the guest at today's rate and leaves the existing guest at their stored $200", async () => {
    const booking = makeBooking();
    (booking.guests[0] as Record<string, unknown>).nights = [
      night("1", 5000),
      night("2", 5000),
      { stayDate: new Date("2026-08-03T00:00:00.000Z"), priceCents: null, priceSource: "UNKNOWN" as const },
      night("4", 5000),
    ];
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: false }]);
    expect(res.status).toBe(200);

    expect(tx.bookingGuest.create).toHaveBeenCalledTimes(1);
    expect(addedGuestNightPrices(tx)).toEqual([8000, 8000, 8000, 8000]);
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ totalPriceCents: 30000 + 32000, finalPriceCents: 62000 }),
      }),
    );
    expect((await res.json()).priceDiffCents).toBe(32000);
  });
});

/**
 * #3407 review: the party is measured against the BOOKING's lodge. A check
 * against the club's default lodge could only refuse wrongly at another one. That
 * a party above the booking's own lodge is still refused is pinned in
 * `phase8b-booking-mods.test.ts`.
 */
describe("adding guests measures the booking's own lodge only (#3407 review)", () => {
  it.each([
    ["unconfigured", null],
    ["smaller than the add", 1],
  ])("adds guests at a configured second lodge when the default lodge is %s", async (_label, defaultCapacity) => {
    mockGlobalLodgeSettingsFindUnique.mockResolvedValue({ capacity: defaultCapacity });
    // The save's own reads answer by lodge too: `lodge-1` is the club's default.
    const booking = { ...makeBooking(), lodgeId: "lodge-2" };
    const tx = makeTx(booking);
    tx.lodgeSettings = { findUnique: (async ({ where }: { where: { id: string } }) => ({ capacity: where.id === "lodge-2" ? 30 : defaultCapacity })) as never };
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([
      { firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: false },
      { firstName: "Cara", lastName: "Jones", ageTier: "ADULT", isMember: false },
    ]);

    expect(res.status).toBe(200);
    expect(tx.bookingGuest.create).toHaveBeenCalledTimes(2);
  });
});

/** `INV-GUEST-019`, through the door: the plan's own suite is `booking-modify-plan-dependant-identity.test.ts`. */
describe("adding a typed guest named as the owner's dependant (#3451)", () => {
  it.each([
    { reader: "the member", session: { id: "m1", accessRoles: [{ role: "USER" }] }, words: "your dependant" },
    { reader: "an officer", session: { id: "admin1", accessRoles: [{ role: "ADMIN" }] }, words: "this member's own dependant" },
  ])("is refused in words for $reader, writing nothing", async ({ session, words }) => {
    mockedAuth.mockResolvedValue({ user: { ...makeSession().user, ...session } } as any);
    const tx = makeTx(makeBooking());
    const memberRows = tx.member.findMany as unknown as (args: unknown) => Promise<unknown>;
    // The guard's read, and only that one, is the parent-link query.
    tx.member.findMany = vi.fn(async (args: { where?: { OR?: unknown } }) =>
      args?.where?.OR ? [{ id: "dep-sam", firstName: "Sam", lastName: "Smith" }] : memberRows(args)) as never;
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "sam", lastName: " Smith ", ageTier: "CHILD", isMember: false }]);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("DEPENDANT_IDENTITY_UNRESOLVED");
    expect(body.error).toContain(words);
    expectNothingWritten(tx);
  });
});

/** The adult-supervision review an added guest opens or clears (`INV-MOD-013`), through the real party read. */
describe("adding a guest and the adult-supervision review (#3500, #3770)", () => {
  const ADULT = { firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: false };
  const CHILD = { firstName: "Kid", lastName: "Jones", ageTier: "CHILD", isMember: false };

  /** The booking's own two guests as under-18s, each row agreeing with its member. */
  function bookingOfYouths(overrides: Record<string, unknown> = {}) {
    const booking = makeBooking(overrides);
    for (const guest of booking.guests) {
      guest.ageTier = "YOUTH";
      Object.assign(guest, { member: { ...hostingMemberRow(guest.memberId), ageTier: "YOUTH" } });
    }
    return booking;
  }

  async function add(booking: ReturnType<typeof makeBooking>, guest: Record<string, unknown>) {
    const tx = makeTx(booking);
    // A non-member child rate, so an added child prices.
    tx.season.findMany.mockResolvedValue([{
      ...CURRENT_SEASON[0],
      membershipTypeRates: [
        ...CURRENT_SEASON[0].membershipTypeRates,
        { membershipTypeId: "type-nonmember", ageTier: "CHILD", pricePerNightCents: 4000 },
      ],
    }]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const res = await addGuestsInEditBooking([guest]);
    const written = tx.booking.update.mock.calls.at(-1)?.[0]?.data as Record<string, unknown> | undefined;
    return { tx, res, body: await res.json(), written };
  }

  it("adding an adult to a PAID booking under a pending no-adult review clears the review and keeps the status", async () => {
    // INV-ADDPAY-003 / INV-MOD-013: a paid booking that tripped the no-adult rule
    // is FLAGGED, never parked, so meeting the rule wipes the review columns and
    // leaves PAID alone.
    const { res, body, written } = await add(
      bookingOfYouths({
        requiresAdminReview: true,
        adminReviewReason: "No adult guest on the booking",
        adminReviewStatus: "PENDING",
      }),
      ADULT,
    );
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(written).toMatchObject({
      status: "PAID",
      requiresAdminReview: false,
      adminReviewReason: null,
      adminReviewStatus: null,
      adminReviewNotes: null,
      adminReviewedById: null,
      adminReviewedAt: null,
    });
  });

  // #3770, owner decision "only agreed adults count": adding a child to a booking
  // whose only adult is a member guest from beyond the family who has NOT agreed
  // yet raises the review, exactly as children alone would.
  function bookingWithOutsiderAdult(consentStatus: "PENDING" | "CONFIRMED") {
    const booking = bookingOfYouths();
    booking.guests.push({
      ...booking.guests[0],
      id: "g3",
      firstName: "Grace",
      lastName: "Hopper",
      ageTier: "ADULT",
      memberId: "member-x",
      consentStatus,
      member: hostingMemberRow("member-x"),
    } as unknown as (typeof booking.guests)[number]);
    return booking;
  }

  it("asks a member for a written reason, writing nothing, when the only adult has not agreed yet", async () => {
    const { tx, res, body } = await add(bookingWithOutsiderAdult("PENDING"), CHILD);
    expect(res.status).toBe(400);
    expect(body.code).toBe("REVIEW_JUSTIFICATION_REQUIRED");
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
  });

  it("records an officer's own add as approved, naming the officer", async () => {
    mockedAuth.mockResolvedValue({ user: { ...makeSession().user, id: "admin1", accessRoles: [{ role: "ADMIN" }] } } as any);
    const { res, body, written } = await add(bookingWithOutsiderAdult("PENDING"), CHILD);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(written).toMatchObject({
      requiresAdminReview: true,
      adminReviewStatus: "APPROVED",
      adminReviewedById: "admin1",
    });
    expect(written?.adminReviewedAt).toBeInstanceOf(Date);
  });

  it("CONTROL: an outsider adult who has agreed still counts", async () => {
    const { res, body, written } = await add(bookingWithOutsiderAdult("CONFIRMED"), CHILD);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(written).toMatchObject({ requiresAdminReview: false, adminReviewStatus: null });
  });
});

/**
 * #3167 (epic #2797). Adding a guest is the sharpest of the three writers the
 * issue names: it puts night rows on an EXISTING booking, alongside rows that already
 * carry real sold prices. Under #3031 those rows are read back as sold-price
 * evidence, and a strand whose rows do not reconcile to its guest total sends a
 * later edit to manual review — so a magic zero here does not surface as the
 * caller bug it is. It surfaces months later, on someone else's day.
 *
 * The #3167 census found the old `?? 0` unreachable on every current caller, on
 * a STRUCTURAL invariant rather than a tautology: `calculateBookingPrice` builds
 * `perNightCents` and `nightDates` in one loop that pushes exactly once per
 * iteration, and the save iterates the other half of that same object. Real,
 * but the breakdown type declares no length relation, so a second producer whose
 * halves disagreed would type-check. The seam above manufactures exactly that
 * producer, which is the only way to reach the guard at all.
 */
describe("adding a guest refuses a short per-night vector (#3167)", () => {
  it("CONTROL: still writes the engine's real per-night amounts when the vector is complete", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);

    expect(res.status).toBe(200);
    // No zero reached a row on the happy path — the assertion the refusal test
    // cannot make for itself.
    expect(addedGuestNightPrices(tx)).toEqual([8000, 8000, 8000, 8000]);
  });

  it("REFUSAL: writes no guest and no night row when the vector is one short", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    // The added guest is appended after the booking's two existing guests.
    shortenPricing.guestIndex = booking.guests.length;

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);

    // #1888: the raw message never reaches the member, so the refusal is read
    // off the log the route writes before answering.
    expect(res.status).toBe(400);
    const logged = vi.mocked(logger.error).mock.calls.at(-1);
    expect((logged?.[0] as { err: Error }).err.message).toMatch(
      /^No priced amount for the night of .* \(#3031\)$/,
    );

    // Thrown inside the save's transaction while the night rows are being BUILT,
    // so no row carrying a zero was written and the save rolls back with no total.
    expect(addedGuestNightPrices(tx)).toEqual([]);
    expect(tx.booking.update).not.toHaveBeenCalled();
  });
});

/**
 * #2801 — a MISSING priced guest row, the sibling of the short vector above.
 *
 * The save pairs three things by position: the guest the request added, the
 * `BookingGuest` row it creates, and the breakdown row that priced it. It reads
 * the breakdown through a named refusal, because `PriceBreakdown` declares no length relation to
 * the guests it was given — so a producer returning one row fewer type-checks
 * cleanly and would otherwise be read past.
 *
 * What that would cost, concretely: `priceCents` and `rateMembershipTypeId` are
 * what the guest is SOLD at and the Xero item code that follows, and the same
 * rows feed the promo allocation. Pairing the wrong row onto a guest sells a
 * stay at somebody else's price; a magic zero sells it for nothing. Neither is
 * an answer the save may give, so it refuses before writing anything.
 */
describe("adding a guest refuses a missing priced guest row (#3031)", () => {
  it("REFUSAL: writes no guest when the party pass returns no row for the one being added", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    // The added guest is appended after the booking's existing guests, so its
    // row is the one at that position — and it is the row that goes missing.
    shortenPricing.dropGuestIndex = booking.guests.length;

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);

    // #1888: the raw message never reaches the member, so the refusal is read
    // off the log the route writes before answering.
    expect(res.status).toBe(400);
    const logged = vi.mocked(logger.error).mock.calls.at(-1);
    expect((logged?.[0] as { err: Error }).err.message).toBe(
      `No priced guest at breakdown position ${booking.guests.length} for the guest being added (#3031).`,
    );

    // Refused while the create payload was being built: no guest row, no night
    // row, and no total written back.
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
  });
});

describe("guest removal prices remaining guests over their stored nights (#1093)", () => {
  it("changes the total by exactly the removed guest's booked price", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");

    await removeBookingGuestInTransaction({
      format: CLUB_FORMAT_TEST,
      journal: memberMoneyTestContext(),
      today: CLUB_TODAY_DATE_ONLY,
      tx: tx as any,
      bookingId: "bk1",
      guestId: "g1",
      actorMemberId: "m1",
      actorRole: "ADMIN",
      settlementMethod: "CREDIT" as any,
      yearEndMonth: 3,
    });

    // Remaining gap-stay guest keeps exactly her two booked nights at their
    // locked 5000 (pre-fix she was repriced over the full range: 22000).
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(10000);

    const modification = tx.bookingModification.create.mock.calls[0][0].data;
    expect(modification.priceDiffCents).toBe(-20000);
    expect(modification.newData).toMatchObject({
      moneyBuildUpOperation: "GUEST_REMOVAL",
      moneyBuildUpSource: "STORED",
      moneyBuildUpStoredCents: -20000,
      moneyBuildUpDerivedCents: -20000,
    });
  });
});

describe("date change resets guests to the full new range (#1093 policy)", () => {
  it("re-syncs night rows to the new range with locked prices preserved", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { PUT } = await import("@/app/api/bookings/[id]/modify-dates/route");

    const req = new NextRequest("http://localhost/api/bookings/bk1/modify-dates", {
      method: "PUT",
      // Extend by one night: Aug 1-5 stays, checkout Aug 6.
      body: JSON.stringify({ checkIn: "2026-08-01", checkOut: "2026-08-06" }),
    });
    const res = await PUT(req, { params: Promise.resolve({ id: "bk1" }) });
    expect(res.status).toBe(200);

    // Both guests reset to the full new range. Locked nights keep 5000; new
    // nights (g1: Aug 5; g2: Aug 2, 4, 5) price at the current 6000.
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(26000 + 28000);

    // Night rows are re-synced per guest: stale pre-change rows deleted, one
    // row per priced night of the new range written back.
    expect(tx.bookingGuestNight.deleteMany).toHaveBeenCalledWith({ where: { bookingGuestId: "g1" } });
    expect(tx.bookingGuestNight.deleteMany).toHaveBeenCalledWith({ where: { bookingGuestId: "g2" } });
    const createManyByGuest = new Map(
      tx.bookingGuestNight.createMany.mock.calls.map(([args]: any[]) => [
        args.data[0]?.bookingGuestId,
        args.data,
      ]),
    );
    expect(createManyByGuest.get("g1")).toHaveLength(5);
    expect(createManyByGuest.get("g1").map((row: any) => row.priceCents)).toEqual([
      5000, 5000, 5000, 5000, 6000,
    ]);
    expect(createManyByGuest.get("g2")).toHaveLength(5);
    expect(createManyByGuest.get("g2").map((row: any) => row.priceCents)).toEqual([
      5000, 6000, 5000, 6000, 6000,
    ]);
  });
});

describe("group discount on edit-path repricing (#1095)", () => {
  const QUALIFYING = { enabled: true, minGroupSize: 3, summerOnly: false };

  it("prices a guest added to a qualifying party at the discounted member rate", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking, { groupDiscountSetting: QUALIFYING });
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);
    expect(res.status).toBe(200);

    // The discount is per night and per party size: on Aug 1 and 3 the full
    // party of 3 (g1, gap-stay g2, new guest) meets minGroupSize 3 and the
    // (unlinked, hence non-member-rate) new guest prices at the member 6000;
    // on Aug 2 and 4 the gap-stay guest is absent, the party of 2 does not
    // qualify, and the new guest pays the non-member 8000. Locked guests
    // unchanged.
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(30000 + 28000);

    const createArgs = tx.bookingGuest.create.mock.calls[0][0].data;
    expect(createArgs.priceCents).toBe(28000);
    expect(addedGuestNightPrices(tx)).toEqual([
      6000, 8000, 6000, 8000,
    ]);
  });

  it("does not discount the added guest when the club has switched the discount off for later edits (#2770)", async () => {
    // Same club, same qualifying party, same edit as the case above — the only
    // difference is `applyToEdits: false`. Every night the addition buys is then
    // charged at the ordinary non-member rate, and the total is the one a club
    // with no group discount at all would charge (INV-MOD-026).
    const booking = makeBooking();
    const tx = makeTx(booking, {
      groupDiscountSetting: { ...QUALIFYING, applyToEdits: false },
    });
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);
    expect(res.status).toBe(200);

    const createArgs = tx.bookingGuest.create.mock.calls[0][0].data;
    // 4 nights at the undiscounted 8000, where the ON case above paid
    // 6000/8000/6000/8000 = 28000. Strictly dearer, which is what proves the
    // switch reached this save rather than the plumbing being inert.
    expect(createArgs.priceCents).toBe(32000);
    expect(addedGuestNightPrices(tx)).toEqual([
      8000, 8000, 8000, 8000,
    ]);
  });

  it("does not discount an addition that leaves the party below the minimum", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking, {
      groupDiscountSetting: { enabled: true, minGroupSize: 5, summerOnly: false },
    });
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: true }]);
    expect(res.status).toBe(200);

    const createArgs = tx.bookingGuest.create.mock.calls[0][0].data;
    expect(createArgs.priceCents).toBe(32000);
  });

  it("applies the discount to the nights a date extension adds for a qualifying party", async () => {
    const booking = makeBooking();
    // Make the gap-stay guest a non-member so the discount is visible on her
    // newly priced nights; her locked 5000s (bought under the discount) stay.
    booking.guests[1].isMember = false;
    const tx = makeTx(booking, {
      groupDiscountSetting: { enabled: true, minGroupSize: 2, summerOnly: false },
    });
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { PUT } = await import("@/app/api/bookings/[id]/modify-dates/route");

    const req = new NextRequest("http://localhost/api/bookings/bk1/modify-dates", {
      method: "PUT",
      body: JSON.stringify({ checkIn: "2026-08-01", checkOut: "2026-08-06" }),
    });
    const res = await PUT(req, { params: Promise.resolve({ id: "bk1" }) });
    expect(res.status).toBe(200);

    // g1 (member): 4 locked + Aug 5 at 6000 = 26000. g2 (non-member): locked
    // Aug 1/3 at 5000, new Aug 2/4/5 at the discounted member 6000 = 28000
    // (34000 undiscounted). The party of 2 qualifies every night.
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(26000 + 28000);
  });

  it("does not discount a date extension's new nights when the club has switched the discount off for later edits (#2770)", async () => {
    // The other edit path, the same switch, and the same shape of proof: identical
    // to the case above except `applyToEdits: false`. The nights the extension
    // buys go back to the ordinary non-member rate, while the nights g2 already
    // BOUGHT under the discount keep their locked 5000s in both states
    // (INV-MOD-005) — turning the switch off never re-rates what was paid.
    const booking = makeBooking();
    booking.guests[1].isMember = false;
    const tx = makeTx(booking, {
      groupDiscountSetting: {
        enabled: true,
        minGroupSize: 2,
        summerOnly: false,
        applyToEdits: false,
      },
    });
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { PUT } = await import("@/app/api/bookings/[id]/modify-dates/route");

    const req = new NextRequest("http://localhost/api/bookings/bk1/modify-dates", {
      method: "PUT",
      body: JSON.stringify({ checkIn: "2026-08-01", checkOut: "2026-08-06" }),
    });
    const res = await PUT(req, { params: Promise.resolve({ id: "bk1" }) });
    expect(res.status).toBe(200);

    // g1 (member) is untouched at 26000. g2 keeps her locked Aug 1/3 at 5000 and
    // pays the undiscounted 8000 for each of Aug 2/4/5 = 34000, where the ON case
    // paid 28000. The 6000 difference is exactly three discounted nights.
    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(26000 + 34000);
    expect(bookingUpdate.totalPriceCents).toBeGreaterThan(26000 + 28000);
  });
});

/**
 * ALP-1138: a season covers the nights but holds no rate for one guest. Each edit
 * is refused in its reader's words before anything is written, and the reader is
 * never told a season is missing.
 */
describe("an edit that meets a guest with no nightly rate (ALP-1138)", () => {
  /** The season as it stands with only `membershipTypeId`'s rates filled in. */
  const seasonWithRatesFor = (...membershipTypeIds: string[]) => [{
    ...CURRENT_SEASON[0],
    membershipTypeRates: CURRENT_SEASON[0].membershipTypeRates.filter((rate) => membershipTypeIds.includes(rate.membershipTypeId)),
  }];
  const READERS = [
    { reader: "the member", accessRole: "USER", words: MISSING_NIGHTLY_RATE_MESSAGE },
    { reader: "an officer", accessRole: "ADMIN", words: missingNightlyRateOfficerMessage() },
  ];

  it.each(READERS)("refuses an added guest and tells $reader why, writing nothing", async ({ accessRole, words }) => {
    mockedAuth.mockResolvedValue({ user: { ...makeSession().user, accessRoles: [{ role: accessRole }] } } as any);
    const tx = makeTx(makeBooking());
    // The members on the booking have a rate; the non-member being added has none.
    tx.season.findMany.mockResolvedValue(seasonWithRatesFor("type-full"));
    mockTransaction.mockImplementation((fn: any) => fn(tx));

    const res = await addGuestsInEditBooking([{ firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: false }]);

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: words });
    expectNothingWritten(tx);
  });

  it.each(READERS)("refuses a date change onto an unpriced night and tells $reader why, writing nothing", async ({ accessRole, words }) => {
    mockedAuth.mockResolvedValue({ user: { ...makeSession().user, accessRoles: [{ role: accessRole }] } } as any);
    const tx = makeTx(makeBooking());
    tx.season.findMany.mockResolvedValue(seasonWithRatesFor("type-nonmember"));
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { PUT } = await import("@/app/api/bookings/[id]/modify-dates/route");

    const req = new NextRequest("http://localhost/api/bookings/bk1/modify-dates", {
      method: "PUT",
      body: JSON.stringify({ checkIn: "2026-08-01", checkOut: "2026-08-06" }),
    });
    const res = await PUT(req, { params: Promise.resolve({ id: "bk1" }) });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: words });
    expectNothingWritten(tx);
  });

  // A removal keeps every remaining guest's booked nights at their stored prices,
  // so it reads no rate and has nothing to refuse.
  it("still removes a guest when nobody left on the booking has a rate", async () => {
    const tx = makeTx(makeBooking());
    tx.season.findMany.mockResolvedValue([]);
    const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");

    await removeBookingGuestInTransaction({
      format: CLUB_FORMAT_TEST,
      journal: memberMoneyTestContext(),
      today: CLUB_TODAY_DATE_ONLY,
      tx: tx as any,
      bookingId: "bk1",
      guestId: "g1",
      actorMemberId: "m1",
      actorRole: "ADMIN",
      settlementMethod: "CREDIT" as any,
      yearEndMonth: 3,
    });

    const bookingUpdate = tx.booking.update.mock.calls
      .map(([args]: any[]) => args.data)
      .find((data: any) => data.totalPriceCents !== undefined);
    expect(bookingUpdate.totalPriceCents).toBe(10000);
  });
});
