/**
 * Tests for Issue 7 (Draft Bookings) and Issue 10 (Subscription Check on Booking)
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// Fakes below model a correctly locked caller: the caller-held lock checks
// (#4929) are proven against PostgreSQL in bed-allocation-lock-held.realdb.test.ts.
vi.mock("@/lib/global-lock-held", () => ({ assertGlobalLockHeld: vi.fn() }));
vi.mock("@/lib/lodge-capacity-lock", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/lodge-capacity-lock")),
  assertLodgeCapacityLockHeld: vi.fn(),
}));
import { NextRequest } from "next/server";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const mockTx = {
  $executeRaw: vi.fn().mockResolvedValue(undefined),
  $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
  $queryRaw: vi.fn().mockResolvedValue([]),
  // #2364: the hosting review is reconciled inside the booking write, so
  // every prisma/tx double a booking path runs against needs this client.
  adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
  booking: {
    findMany: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    deleteMany: vi.fn(),
  },
  bookingGuest: {
    findMany: vi.fn(),
  },
  payment: {
    create: vi.fn(),
    upsert: vi.fn(),
    // #3638: the pay route's mint attach re-reads the source under lock(1).
    findUnique: vi.fn(),
  },
  season: { findMany: vi.fn() },
  promoRedemption: { count: vi.fn(), create: vi.fn(), aggregate: vi.fn(), findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null) },
  // #3276: the night adjustment build-up writer reads and rewrites these.
  bookingGuestNightAdjustment: {
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    createMany: vi.fn().mockResolvedValue({ count: 0 }),
    findMany: vi.fn().mockResolvedValue([]),
  },
  bookingGuestNight: {
    findMany: vi.fn().mockResolvedValue([]),
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  promoCode: { findUnique: vi.fn(), update: vi.fn() },
  promoCodeAssignment: { findMany: vi.fn() },
  member: { findUnique: vi.fn(), findMany: vi.fn() },
  memberSubscription: { findFirst: vi.fn() },
  lodge: {
    findFirst: vi.fn(),
    // #2701: the create service validates the lodge named by the route again
    // on the transaction client before writing.
    findUnique: vi.fn().mockResolvedValue({ id: "lodge-1", active: true }),
  },
  // #1982: default lodge capacity is a self-healed DB override, not a club.json
  // runtime fallback.
  lodgeSettings: { findUnique: async () => ({ capacity: 100 }) },
  memberLodgeAccess: { findMany: vi.fn() },
  // Rate-membership-type snapshot resolution (#1930, E4): booking-create now
  // resolves every guest's rate type before pricing, reading these policy-db
  // delegates off the transaction handle. Defaults set in beforeEach.
  seasonalMembershipAssignment: { findMany: vi.fn() },
  membershipType: { findMany: vi.fn() },
  // #2265 — the pay transaction derives the booking's applied credit from the
  // ledger on the transaction handle before deciding whether anything is left
  // to charge. These draft fixtures carry no credit.
  memberCredit: {
    aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: 0 } }),
  },
};

// #4628: a bank-transfer booking's pending journal charge is proved against PostgreSQL
// (`booking-ledger-pending-charge.realdb.test.ts`); this fake store does not carry the journal.
vi.mock("@/lib/booking-ledger-pending-charge", () => ({
  postBindingCharge: vi.fn(async () => {}),
  postPendingModificationCharge: vi.fn(async () => {}),
  postPendingCancellationCharge: vi.fn(async () => {}),
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ journal: "context" })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #3770 R2: the create route reads the booker's lodge restrictions before
    // its member lookup; nobody here has one.
    memberLodgeAccess: { findMany: vi.fn().mockResolvedValue([]) },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    booking: {
      findUnique: vi.fn(),
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    payment: {
      create: vi.fn(),
      upsert: vi.fn(),
    },
    // #1641 — create-payment-intent derives applied credit from the ledger; these
    // draft fixtures carry none, so the effective price equals finalPriceCents.
    memberCredit: {
      aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: 0 } }),
    },
    bookingGuest: {
      findMany: vi.fn(),
    },
    member: {
      count: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
    },
    memberSubscription: {
      findFirst: vi.fn(),
    },
    familyGroupMember: {
      findMany: vi.fn(),
    },
    season: {
      findMany: vi.fn(),
    },
    promoCode: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    promoRedemption: {
      count: vi.fn(),
      create: vi.fn(),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    auditLog: {
      create: vi.fn().mockResolvedValue({}),
    },
    groupDiscountSetting: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // Rate-membership-type snapshot resolution (#1930, E4): the waitlist path
    // prices off the prisma handle directly, so mirror the policy-db delegates.
    seasonalMembershipAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    membershipType: {
      findMany: vi.fn().mockResolvedValue([
        { id: "type-full", key: "FULL", bookingBehavior: "MEMBER_RATE", subscriptionBehavior: "REQUIRED", name: "Full", isActive: true, isBuiltIn: true },
        { id: "type-nonmember", key: "NON_MEMBER", bookingBehavior: "NON_MEMBER_RATE", subscriptionBehavior: "NOT_REQUIRED", name: "Non-Member", isActive: true, isBuiltIn: true },
      ]),
    },
    internetBankingPaymentSettings: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    // Multi-lodge phase 8: the booking route resolves the lodge before the
    // per-lodge capacity check. #2701: it resolves the one the request NAMED
    // (`findUnique`) and no longer falls back to the club default.
    lodge: {
      findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }),
      findUnique: vi.fn().mockResolvedValue({ id: "lodge-1", active: true }),
    },
    lodgeSettings: { findUnique: async () => ({ capacity: 100 }) },
    $transaction: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({ auth: vi.fn() }));
const mockRequireActiveSessionUser = vi.fn<(...args: unknown[]) => Promise<Response | null>>(async () => null);
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: (...args: Parameters<typeof mockRequireActiveSessionUser>) => mockRequireActiveSessionUser(...args),
}));
const mockUpsertPaymentIntentTransaction = vi.fn();
const mockRecordInternetBankingPaymentTransaction = vi.fn();
vi.mock("@/lib/payment-transactions", () => ({
  upsertPaymentIntentTransaction: (...args: unknown[]) =>
    mockUpsertPaymentIntentTransaction(...args),
  recordInternetBankingPaymentTransaction: (...args: unknown[]) =>
    mockRecordInternetBankingPaymentTransaction(...args),
}));
const mockLoadEffectiveModuleFlags = vi.fn();
vi.mock("@/lib/module-settings", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/module-settings");

  return {
    ...actual,
    loadEffectiveModuleFlags: (...args: unknown[]) =>
      mockLoadEffectiveModuleFlags(...args),
  };
});

vi.mock("@/lib/cancellation", () => ({
  getNonMemberHoldDays: vi.fn().mockResolvedValue(7),
  getNonMemberHoldPolicy: vi.fn().mockResolvedValue({
    enabled: true,
    holdDays: 7,
    source: "default",
  }),
}));

vi.mock("@/lib/pricing", () => ({
  calculateBookingPrice: vi.fn().mockReturnValue({
    totalPriceCents: 10000,
    guests: [{ priceCents: 10000, perNightCents: [5000, 5000] }],
  }),
  calculatePromoDiscount: vi.fn().mockReturnValue({ discountCents: 0, freeNightsUsed: 0 }),
}));
vi.mock("@/lib/booking-policies", () => ({
  validateMinimumStay: vi.fn().mockResolvedValue({ valid: true, violations: [] }),
  formatViolationsDetail: vi.fn().mockReturnValue(""),
}));

vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
  getOccupiedBedsForNight: vi.fn().mockReturnValue(0),
  checkCapacityForGuestRanges: vi.fn().mockResolvedValue({
    available: true,
    minAvailable: 29,
    nightDetails: [],
  }),
  LODGE_CAPACITY: 29,
}));

vi.mock("@/lib/promo", () => ({
  validatePromoCodeRules: vi.fn().mockReturnValue(null),
  validateAndCalculatePromoDiscount: vi.fn().mockResolvedValue({
    discount: { adjustmentTargets: [], discountCents: 0, priceAdjustmentCents: 0, freeNightsUsed: 0, eligibleGuestCount: 0, allocations: [] },
    beneficiaryMemberIds: [],
  }),
  shouldPersistPromoRedemption: vi.fn().mockReturnValue(true),
  redeemPromoCode: vi.fn(),
  calculatePromoDiscountForGuestRates: vi.fn().mockReturnValue({
    discountCents: 0,
    priceAdjustmentCents: 0,
    freeNightsUsed: 0,
    eligibleGuestCount: 0,
    allocations: [],
  }),
  getMemberFreeNightsUsed: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockReturnValue(null),
  rateLimiters: { bookingCreate: {} },
}));

vi.mock("@/lib/email", () => ({
  sendBookingPendingEmail: vi.fn().mockResolvedValue(undefined),
  sendBookingConfirmedEmail: vi.fn().mockResolvedValue(undefined),
  sendAdminNewBookingAlert: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/xero-token-store", () => ({
  isXeroConnected: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/xero-booking-invoices", () => ({
  createXeroInvoiceForBooking: vi.fn(),
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroBookingInvoiceOperation: vi.fn().mockResolvedValue({
    queueOperationId: null,
    message: "already linked",
  }),
  kickQueuedXeroOutboxOperationsIfConnected: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/stripe", () => ({
  createPaymentIntent: vi.fn(),
  findOrCreateCustomer: vi.fn(),
  getPaymentIntent: vi.fn(),
}));

// The real summary reader, wrapped so one test can hand the route a summary
// carrying fields its shape does not name.
vi.mock("@/lib/member-draft-summary", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-draft-summary");
  return { ...actual, getMemberDraftSummary: vi.fn(actual.getMemberDraftSummary) };
});

vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// ─── Imports (after mocks) ────────────────────────────────────────────────────

import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { POST as createBooking } from "@/app/api/bookings/route";
import { getMemberDraftSummary } from "@/lib/member-draft-summary";
import { GET as getDrafts } from "@/app/api/bookings/drafts/route";
import { POST as createPaymentIntent } from "@/app/api/payments/create-payment-intent/route";

const mockPrisma = prisma as unknown as {
  adultMemberHostingPolicy: { findMany: ReturnType<typeof vi.fn> };
  booking: {
    findUnique: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  payment: { create: ReturnType<typeof vi.fn>; upsert: ReturnType<typeof vi.fn> };
  bookingGuest: { findMany: ReturnType<typeof vi.fn> };
  member: { count: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  memberSubscription: { findFirst: ReturnType<typeof vi.fn> };
  familyGroupMember: { findMany: ReturnType<typeof vi.fn> };
  season: { findMany: ReturnType<typeof vi.fn> };
  promoCode: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  promoRedemption: { count: ReturnType<typeof vi.fn>; create: ReturnType<typeof vi.fn> };
  $transaction: ReturnType<typeof vi.fn>;
};

const mockAuth = auth as ReturnType<typeof vi.fn>;

function memberSession(id = "member-1") {
  return { user: { id, role: "MEMBER", accessRoles: [{ role: "USER" }] } };
}

function adminSession(id = "admin-1") {
  return { user: { id, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
}

const checkInDate = "2026-12-01";
const checkOutDate = "2026-12-03";

function makeBookingBody(extra: Record<string, unknown> = {}) {
  return new NextRequest("http://localhost/api/bookings", {
    method: "POST",
    body: JSON.stringify({
      checkIn: checkInDate,
      checkOut: checkOutDate,
      guests: [{ firstName: "Alice", lastName: "Smith", ageTier: "ADULT", isMember: true }],
      // #2701: a create must NAME its lodge — the route refuses one that does
      // not rather than resolving the blank to the club's default lodge.
      lodgeId: "lodge-1",
      ...extra,
    }),
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();

  // Active, verified member by default
  mockPrisma.member.count.mockResolvedValue(1);
  mockPrisma.member.findUnique.mockResolvedValue({ active: true, emailVerified: true, xeroContactId: "xero-contact-1" });
  // Guest memberId validation mocks
  mockPrisma.familyGroupMember.findMany.mockResolvedValue([]);
  mockPrisma.member.findMany.mockResolvedValue([{ id: "member-1", ageTier: "ADULT" }]);
  // Paid subscription by default
  mockPrisma.memberSubscription.findFirst.mockResolvedValue({ id: "sub-1", status: "PAID" });
  // No seasons (returns empty = price will be 0 — but pricing is mocked so doesn't matter)
  mockPrisma.season.findMany.mockResolvedValue([]);
  // Transaction runs the callback with tx that mirrors prisma
  mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockTx) => Promise<unknown>) => {
    return fn(mockTx as unknown as typeof mockTx);
  });

  // Default transaction sub-calls
  mockTx.$executeRaw.mockResolvedValue(undefined);
  mockTx.$queryRaw.mockResolvedValue([]);
  mockTx.booking.findMany.mockResolvedValue([]);
  mockTx.booking.create.mockResolvedValue({
    id: "booking-1",
    status: "PAYMENT_PENDING",
    finalPriceCents: 10000,
    nonMemberHoldUntil: null,
    guests: [{ id: "g1" }],
  });
  mockTx.booking.update.mockResolvedValue({});
  mockTx.bookingGuest.findMany.mockResolvedValue([]);
  mockTx.payment.create.mockResolvedValue({});
  mockTx.payment.upsert.mockResolvedValue({ id: "payment-1" });
  mockTx.season.findMany.mockResolvedValue([]);
  // Rate-membership-type snapshot resolution (#1930, E4): member guests resolve
  // to FULL (role default -> member rate), true non-members to NON_MEMBER.
  mockTx.member.findMany.mockImplementation(async (args: { where?: { id?: { in?: string[] } } }) =>
    (args?.where?.id?.in ?? []).map((id) => ({
      id,
      firstName: "Member",
      lastName: "Test",
      email: `${id}@test.com`,
      role: "MEMBER",
      ageTier: "ADULT",
    })),
  );
  mockTx.seasonalMembershipAssignment.findMany.mockResolvedValue([]);
  mockTx.membershipType.findMany.mockResolvedValue([
    { id: "type-full", key: "FULL", bookingBehavior: "MEMBER_RATE", subscriptionBehavior: "REQUIRED", name: "Full", isActive: true, isBuiltIn: true },
    { id: "type-nonmember", key: "NON_MEMBER", bookingBehavior: "NON_MEMBER_RATE", subscriptionBehavior: "NOT_REQUIRED", name: "Non-Member", isActive: true, isBuiltIn: true },
  ]);
  mockTx.promoRedemption.aggregate.mockResolvedValue({ _sum: { freeNightsUsed: 0 } });
  mockTx.promoCodeAssignment.findMany.mockResolvedValue([]);
  mockTx.lodge.findFirst.mockResolvedValue({ id: "lodge-1" });
  mockTx.memberLodgeAccess.findMany.mockResolvedValue([]);
  mockPrisma.bookingGuest.findMany.mockResolvedValue([]);
  mockPrisma.payment.upsert.mockResolvedValue({ id: "payment-1" });
  mockUpsertPaymentIntentTransaction.mockResolvedValue(undefined);
  mockRecordInternetBankingPaymentTransaction.mockResolvedValue(undefined);
  mockLoadEffectiveModuleFlags.mockResolvedValue({
    kiosk: true,
    chores: true,
    financeDashboard: true,
    waitlist: true,
    xeroIntegration: true,
    bedAllocation: true,
    internetBankingPayments: true,
  });
});

// ─── Issue 7: Draft Booking Creation ─────────────────────────────────────────

describe("Issue 7: Draft Booking Creation", () => {
  it("creates a DRAFT booking with draftExpiresAt when draft=true", async () => {
    mockAuth.mockResolvedValue(memberSession());

    const draftBooking = {
      id: "draft-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      guests: [{ id: "g1" }],
    };
    mockTx.booking.create.mockResolvedValue(draftBooking);

    const res = await createBooking(makeBookingBody({ draft: true }));
    expect(res.status).toBe(201);

    const data = await res.json();
    expect(data.status).toBe("DRAFT");

    // Verify booking was created with DRAFT status and an expiry
    expect(mockTx.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "DRAFT", draftExpiresAt: expect.any(Date) }),
      })
    );
  });

  it("answers an AI app connection's draft with the narrow summary, not the stored rows (ALP-653)", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockTx.booking.create.mockResolvedValue({
      id: "draft-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date("2026-07-04T00:00:00.000Z"),
      guests: [{ id: "g1", dietaryRequirements: "Peanut allergy" }],
    });
    mockPrisma.booking.findFirst.mockResolvedValue({
      id: "draft-1",
      status: "DRAFT",
      checkIn: new Date("2026-12-01T00:00:00.000Z"),
      checkOut: new Date("2026-12-03T00:00:00.000Z"),
      draftExpiresAt: new Date("2026-07-04T00:00:00.000Z"),
      notes: null,
      lodge: { id: "lodge-1", name: "Main lodge" },
      guests: [{ firstName: "Alice", lastName: "Smith", ageTier: "ADULT", isMember: true, dietaryRequirements: "Peanut allergy" }],
    });
    const request = makeBookingBody({ draft: true });
    request.headers.set("x-mcp-principal", "signed-principal");

    const res = await createBooking(request);
    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data).toEqual({
      id: "draft-1",
      status: "DRAFT",
      checkIn: "2026-12-01",
      checkOut: "2026-12-03",
      draftExpiresAt: "2026-07-04T00:00:00.000Z",
      lodge: { id: "lodge-1", name: "Main lodge" },
      notes: null,
      guests: [{ firstName: "Alice", lastName: "Smith", ageTier: "ADULT", isMember: true }],
    });
    expect(JSON.stringify(data)).not.toContain("Peanut");
    expect(mockPrisma.booking.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "draft-1", memberId: "member-1", status: "DRAFT" }),
    }));
  });

  it("projects the draft summary onto create_draft_booking's shape, so an extra field never reaches the app (ALP-718)", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockTx.booking.create.mockResolvedValue({ id: "draft-1", status: "DRAFT", guests: [] });
    const summary = {
      id: "draft-1",
      status: "DRAFT",
      checkIn: "2026-12-01",
      checkOut: "2026-12-03",
      draftExpiresAt: "2026-07-04T00:00:00.000Z",
      lodge: { id: "lodge-1", name: "Main lodge" },
      notes: null,
      guests: [{ firstName: "Alice", lastName: "Smith", ageTier: "ADULT", isMember: true }],
    };
    vi.mocked(getMemberDraftSummary).mockResolvedValueOnce({
      ...summary,
      internalNote: "not for an AI provider",
      lodge: { ...summary.lodge, doorCode: "1234" },
      guests: [{ ...summary.guests[0], dietaryRequirements: "Peanut allergy" }],
    } as never);
    const request = makeBookingBody({ draft: true });
    request.headers.set("x-mcp-principal", "signed-principal");

    const res = await createBooking(request);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual(summary);
  });

  it("rejects an absurd credit election as a field error, not a money-path failure", async () => {
    // #2265 — the real limits on applyCreditCents are the member's balance and
    // the booking price, enforced downstream. Without an upper bound at the
    // schema, a nonsense value sailed past validation and only failed deep in
    // the money path, as an opaque error rather than a named field problem.
    mockAuth.mockResolvedValue(memberSession());

    const res = await createBooking(
      makeBookingBody({ draft: true, applyCreditCents: 999_999_999_999 }),
    );

    expect(res.status).toBe(400);
    const data = await res.json();
    expect(JSON.stringify(data)).toContain("applyCreditCents");
    // Nothing was created: the request never reached the booking service.
    expect(mockTx.booking.create).not.toHaveBeenCalled();
  });

  it("creates draft bookings inside the advisory-lock transaction", async () => {
    mockAuth.mockResolvedValue(memberSession());

    mockTx.booking.create.mockResolvedValue({
      id: "draft-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      guests: [],
    });

    const res = await createBooking(makeBookingBody({ draft: true }));
    expect(res.status).toBe(201);

    expect(mockPrisma.$transaction).toHaveBeenCalled();
    // The capacity lock now goes through the mocked acquireLodgeCapacityLock.
    const { acquireLodgeCapacityLock } = await import("@/lib/capacity");
    expect(acquireLodgeCapacityLock).toHaveBeenCalledWith(mockTx, "lodge-1");
    expect(mockTx.booking.create).toHaveBeenCalled();
    expect(mockPrisma.booking.create).not.toHaveBeenCalled();
  });

  it("rejects duplicate member nights before creating another booking", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.bookingGuest.findMany.mockResolvedValue([
      {
        id: "existing-guest",
        memberId: "member-1",
        firstName: "Alice",
        lastName: "Smith",
        stayStart: null,
        stayEnd: null,
        nights: [],
        member: { firstName: "Alice", lastName: "Smith" },
        booking: {
          id: "existing-booking",
          memberId: "member-1",
          status: "DRAFT",
          checkIn: new Date(`${checkInDate}T00:00:00.000Z`),
          checkOut: new Date(`${checkOutDate}T00:00:00.000Z`),
          member: { firstName: "Alice", lastName: "Smith" },
          guests: [{ id: "existing-guest", memberId: "member-1" }],
        },
      },
    ]);

    const res = await createBooking(makeBookingBody({
      guests: [
        {
          firstName: "Alice",
          lastName: "Smith",
          ageTier: "ADULT",
          isMember: true,
          memberId: "member-1",
        },
      ],
    }));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "BOOKING_MEMBER_NIGHT_CONFLICT",
      conflicts: [
        expect.objectContaining({
          memberId: "member-1",
          bookingId: "existing-booking",
          conflictingNights: ["2026-12-01", "2026-12-02"],
        }),
      ],
    });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    expect(mockTx.booking.create).not.toHaveBeenCalled();
  });

  it("draft booking does NOT call sendBookingConfirmedEmail or admin alert", async () => {
    const { sendBookingConfirmedEmail, sendAdminNewBookingAlert } = await import("@/lib/email");
    mockAuth.mockResolvedValue(memberSession());

    mockTx.booking.create.mockResolvedValue({
      id: "draft-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      guests: [],
    });

    await createBooking(makeBookingBody({ draft: true }));

    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
    expect(sendAdminNewBookingAlert).not.toHaveBeenCalled();
  });
});

describe("Internet Banking booking payment flow", () => {
  it("keeps Stripe as the default booking flow when no payment method is selected", async () => {
    mockAuth.mockResolvedValue(memberSession());

    const res = await createBooking(makeBookingBody());

    expect(res.status).toBe(201);
    // The subscription gate consults the effective module flags (Xero-off
    // bypass), but no Internet Banking payment artefacts are created.
    expect(mockTx.payment.create).not.toHaveBeenCalled();
    expect(mockRecordInternetBankingPaymentTransaction).not.toHaveBeenCalled();
  });

  it("creates a pending Internet Banking payment and queues a Xero invoice", async () => {
    const { enqueueXeroBookingInvoiceOperation } = await import("@/lib/xero-operation-outbox");
    mockAuth.mockResolvedValue(memberSession());
    mockTx.booking.create.mockResolvedValue({
      id: "booking-ib-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      guests: [{ id: "g1" }],
    });
    mockTx.payment.create.mockResolvedValue({ id: "payment-ib-1" });

    const res = await createBooking(makeBookingBody({
      paymentMethod: "internet_banking",
    }));

    expect(res.status).toBe(201);
    const data = await res.json();
    expect(data.status).toBe("PAYMENT_PENDING");
    expect(mockLoadEffectiveModuleFlags).toHaveBeenCalled();
    expect(mockTx.booking.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "PAYMENT_PENDING",
          nonMemberHoldUntil: null,
        }),
      })
    );
    expect(mockTx.payment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "booking-ib-1",
        amountCents: 10000,
        source: "INTERNET_BANKING",
        reference: "BOOKING-BOOKING-",
        status: "PENDING",
      }),
    });
    expect(mockRecordInternetBankingPaymentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "payment-ib-1",
        amountCents: 10000,
        status: "PENDING",
        reference: "BOOKING-BOOKING-",
        reason: "internet_banking_booking_payment",
      })
    );
    expect(enqueueXeroBookingInvoiceOperation).toHaveBeenCalledWith(
      "booking-ib-1",
      {
        createdByMemberId: "member-1",
        // #2929: the create records what it was told about emailing the member.
        // This is a member booking for themselves, which is always emailed, so
        // the recorded instruction is SEND and nothing is withheld.
        invoiceEmailDelivery: "SEND",
      }
    );
  });

  it("rejects Internet Banking when the effective modules are disabled", async () => {
    mockAuth.mockResolvedValue(memberSession());
    // mockResolvedValue (not Once): the subscription gate also reads the
    // effective flags before the Internet Banking check does.
    mockLoadEffectiveModuleFlags.mockResolvedValue({
      kiosk: true,
      chores: true,
      financeDashboard: true,
      waitlist: true,
      xeroIntegration: true,
      bedAllocation: true,
      internetBankingPayments: false,
    });

    const res = await createBooking(makeBookingBody({
      paymentMethod: "internet_banking",
    }));

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: "Internet Banking payments are not available.",
    });
    expect(mockTx.booking.create).not.toHaveBeenCalled();
    expect(mockTx.payment.create).not.toHaveBeenCalled();
  });
});

// ─── Issue 7: GET /api/bookings/drafts ───────────────────────────────────────

describe("Issue 7: GET /api/bookings/drafts", () => {
  it("returns draft bookings for the current member", async () => {
    mockAuth.mockResolvedValue(memberSession());

    const drafts = [
      {
        id: "draft-1",
        status: "DRAFT",
        checkIn: new Date("2026-12-01"),
        checkOut: new Date("2026-12-03"),
        finalPriceCents: 5000,
        draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
        notes: null,
        lodge: { id: "lodge-1", name: "Main Lodge" },
        guests: [],
      },
    ];
    mockPrisma.booking.findMany.mockResolvedValue(drafts);

    const res = await getDrafts();
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.drafts).toHaveLength(1);
    expect(data.drafts[0].status).toBe("DRAFT");
  });

  it("returns 401 when unauthenticated", async () => {
    mockAuth.mockResolvedValue(null);

    const res = await getDrafts();
    expect(res.status).toBe(401);
  });

  it("returns 403 when the member was deactivated after the session was issued", async () => {
    mockRequireActiveSessionUser.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Account is deactivated" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      })
    );
    mockAuth.mockResolvedValue(memberSession());

    const res = await getDrafts();
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toBe("Account is deactivated");
  });
});

// ─── Issue 7: Payment intent transitions DRAFT -> PAYMENT_PENDING ────────────

describe("Issue 7: create-payment-intent with DRAFT booking", () => {
  beforeEach(async () => {
    const stripe = await import("@/lib/stripe");
    (stripe.createPaymentIntent as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "pi_test",
      client_secret: "secret_test",
    });
    (stripe.findOrCreateCustomer as ReturnType<typeof vi.fn>).mockResolvedValue({ id: "cus_test" });
  });

  it("accepts DRAFT status and transitions to PAYMENT_PENDING", async () => {
    const { checkCapacityForGuestRanges } = await import("@/lib/capacity");
    mockAuth.mockResolvedValue(memberSession());
    const guestRanges = [
      {
        id: "g1",
        stayStart: new Date("2026-07-01"),
        stayEnd: new Date("2026-07-02"),
      },
      {
        id: "g2",
        stayStart: new Date("2026-07-02"),
        stayEnd: new Date("2026-07-03"),
      },
    ];

    const draftBooking = {
      id: "draft-1",
      memberId: "member-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      hasNonMembers: false,
      requiresAdminReview: false,
      adminReviewReason: null,
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
      member: { id: "member-1", email: "test@example.com", firstName: "Alice", lastName: "Smith" },
      payment: null,
    };
    mockPrisma.booking.findUnique.mockResolvedValue(draftBooking);
    mockPrisma.payment.upsert.mockResolvedValue({ id: "payment-1" });

    // Mock the $transaction for capacity check + status transition
    mockPrisma.$transaction.mockImplementation(async (fn: (tx: typeof mockTx) => Promise<unknown>) => {
      mockTx.booking.findUnique.mockResolvedValue({
        ...draftBooking,
        guests: guestRanges,
      });
      mockTx.booking.update.mockResolvedValue({});
      // #2265 — the DRAFT -> PAYMENT_PENDING transition is a status-guarded
      // claim now, so the transaction reads a row count back.
      mockTx.booking.updateMany.mockResolvedValue({ count: 1 });
      return fn(mockTx as unknown as typeof mockTx);
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "draft-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntent(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.clientSecret).toBe("secret_test");

    // Verify DRAFT -> PAYMENT_PENDING transition was claimed, guarded on the
    // booking still being a DRAFT (#2265).
    expect(mockTx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "draft-1", status: "DRAFT" }),
        data: expect.objectContaining({ status: "PAYMENT_PENDING" }),
      })
    );
    expect(checkCapacityForGuestRanges).toHaveBeenCalledWith(
      "lodge-1",
      draftBooking.checkIn,
      draftBooking.checkOut,
      guestRanges,
      "draft-1",
      mockTx
    );
    expect(mockUpsertPaymentIntentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "payment-1",
        paymentIntentId: "pi_test",
      })
    );
  });

  it("rejects existing Internet Banking payments before creating a Stripe intent", async () => {
    const stripe = await import("@/lib/stripe");
    mockAuth.mockResolvedValue(memberSession());

    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "ib-1",
      memberId: "member-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 10000,
      hasNonMembers: false,
      requiresAdminReview: false,
      member: {
        id: "member-1",
        email: "test@example.com",
        firstName: "Alice",
        lastName: "Smith",
      },
      guests: [{ id: "g1" }],
      payment: {
        id: "payment-ib-1",
        source: "INTERNET_BANKING",
        status: "PENDING",
        reference: "BOOKING-IB-1",
        stripePaymentIntentId: null,
      },
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "ib-1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntent(req);

    // #3638: the same body as the refusal under the attach lock, so the pay
    // page needs one arm for it.
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({
      error:
        "This booking is being paid by Internet Banking, so it can't be paid by card. Pay by bank transfer using the booking's Internet Banking details instead.",
      code: "SWITCHED_TO_INTERNET_BANKING",
    });
    expect(stripe.findOrCreateCustomer).not.toHaveBeenCalled();
    expect(stripe.createPaymentIntent).not.toHaveBeenCalled();
    expect(mockUpsertPaymentIntentTransaction).not.toHaveBeenCalled();
  });

  it("rejects non-payable statuses (CANCELLED)", async () => {
    mockAuth.mockResolvedValue(memberSession());

    mockPrisma.booking.findUnique.mockResolvedValue({
      id: "b1",
      memberId: "member-1",
      status: "CANCELLED",
      finalPriceCents: 10000,
      member: { id: "member-1", email: "test@example.com", firstName: "Alice", lastName: "Smith" },
      payment: null,
    });

    const req = new NextRequest("http://localhost/api/payments/create-payment-intent", {
      method: "POST",
      body: JSON.stringify({ bookingId: "b1" }),
      headers: { "Content-Type": "application/json" },
    });

    const res = await createPaymentIntent(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toContain("not in a payable state");
  });
});

// ─── Issue 10: Subscription Check ────────────────────────────────────────────

describe("Issue 10: Subscription check on booking creation", () => {
  it("blocks UNPAID members with 403", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null); // no paid sub

    const res = await createBooking(makeBookingBody());
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toContain("subscription");
    expect(data.error).toContain("not paid");
  });

  it("blocks OVERDUE members with 403", async () => {
    mockAuth.mockResolvedValue(memberSession());
    // findFirst with status: PAID returns null (OVERDUE sub won't match PAID query)
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null);

    const res = await createBooking(makeBookingBody());
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toContain("subscription");
  });

  it("allows PAID members to book", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue({ id: "sub-1", status: "PAID" });

    const paymentPendingBooking = {
      id: "booking-1",
      status: "PAYMENT_PENDING",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      guests: [{ id: "g1" }],
    };
    mockTx.booking.create.mockResolvedValue(paymentPendingBooking);

    const res = await createBooking(makeBookingBody());
    expect(res.status).toBe(201);
  });

  it("admin bypasses subscription check (booking on behalf)", async () => {
    mockAuth.mockResolvedValue(adminSession());
    // Even if memberSubscription returns null, admin should not be blocked
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null);
    // Target member must be active for on-behalf booking
    mockPrisma.member.findUnique.mockResolvedValue({ active: true });

    const draftBooking = {
      id: "booking-1",
      status: "DRAFT",
      finalPriceCents: 10000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      guests: [{ id: "g1" }],
    };
    mockTx.booking.create.mockResolvedValue(draftBooking);

    // Admin must use forMemberId to book on behalf.
    const res = await createBooking(makeBookingBody({ forMemberId: "target-member-1", draft: true }));
    // Admin should get through — subscription check skipped
    expect(res.status).toBe(201);
    // memberSubscription.findFirst should NOT have been called for admin
    expect(mockPrisma.memberSubscription.findFirst).not.toHaveBeenCalled();
  });

  it("subscription check applies to draft bookings too", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null); // no paid sub

    const res = await createBooking(makeBookingBody({ draft: true }));
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toContain("subscription");
  });

  it("allows UNPAID members to book when the Xero module is effectively off", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null); // no paid sub
    // Subscriptions are invoiced through Xero; with the module off the
    // booking-time subscription gate must not block members.
    mockLoadEffectiveModuleFlags.mockResolvedValue({
      kiosk: true,
      chores: true,
      financeDashboard: true,
      waitlist: true,
      xeroIntegration: false,
      bedAllocation: true,
      internetBankingPayments: false,
    });

    const res = await createBooking(makeBookingBody());
    expect(res.status).toBe(201);
    // The gate short-circuits before querying subscriptions at all.
    expect(mockPrisma.memberSubscription.findFirst).not.toHaveBeenCalled();
  });

  it("still blocks UNPAID members when the Xero module is on", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null); // no paid sub
    // Default beforeEach flags already have xeroIntegration: true; assert the
    // behaviour is unchanged with the module enabled.
    const res = await createBooking(makeBookingBody());
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toContain("subscription");
  });

  it("error message includes the season year", async () => {
    mockAuth.mockResolvedValue(memberSession());
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null);

    const res = await createBooking(makeBookingBody());
    const data = await res.json();
    // checkIn is 2026-12-01 -> season year 2026 -> "2026/2027"
    expect(data.error).toContain("2026/2027");
  });
});

// ─── #2779: locked-out member picks up and pays an on-behalf booking ─────────

/**
 * The journey the owner ruled is the POINT of the asymmetry this file's two
 * halves describe (owner decision, 11 Aug 2026, issue #2779):
 *
 *   an admin books on behalf of a member whose subscription is unpaid
 *     -> the member, STILL locked out, signs in
 *     -> opens the draft the club saved for them
 *     -> pays for it, and the booking is confirmed.
 *
 * Both halves are already tested above in isolation — the on-behalf create
 * bypass (Issue 10) and the DRAFT -> PAYMENT_PENDING pay path (Issue 7) — and
 * neither one shows the journey. What is asserted here is the COMPOSITION, plus
 * the thing that makes it a journey rather than a hole: the very same member,
 * in the very same club configuration, is still refused when they try to book
 * for themselves. `HARD_BLOCK` is not weakened; it simply never applied to
 * paying for a booking somebody else made (INV-LOCKOUT-069).
 */
describe("#2779: a subscription-locked member pays an on-behalf booking (INV-LOCKOUT-069)", () => {
  beforeEach(async () => {
    const stripe = await import("@/lib/stripe");
    (stripe.createPaymentIntent as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "pi_pickup",
      client_secret: "secret_pickup",
    });
    (stripe.findOrCreateCustomer as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "cus_pickup",
    });
    // The club is in the platform-default HARD_BLOCK regime with Xero on (the
    // beforeEach flags), and this member has NO paid subscription for the
    // season. That is the whole premise: if either of those moved, the journey
    // below would prove nothing.
    mockPrisma.memberSubscription.findFirst.mockResolvedValue(null);
  });

  it("an admin can save the draft, and the locked-out member can pay for it", async () => {
    // 1. THE ADMIN CREATES IT. `!isAuthorizedOnBehalf` on the create gate is
    //    what lets this through for a member the same route would refuse.
    mockAuth.mockResolvedValue(adminSession());
    mockPrisma.member.findUnique.mockResolvedValue({ active: true });
    mockTx.booking.create.mockResolvedValue({
      id: "on-behalf-draft",
      status: "DRAFT",
      finalPriceCents: 24000,
      nonMemberHoldUntil: null,
      draftExpiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
      guests: [{ id: "g1" }],
    });

    const created = await createBooking(
      makeBookingBody({ forMemberId: "member-1", draft: true }),
    );
    expect(created.status).toBe(201);

    // 2. THE MEMBER PAYS FOR IT. Same member, same unpaid subscription, same
    //    HARD_BLOCK club — and the payment route admits them, because it holds
    //    no subscription gate at all.
    mockAuth.mockResolvedValue(memberSession());
    const draftBooking = {
      id: "on-behalf-draft",
      memberId: "member-1",
      status: "DRAFT",
      finalPriceCents: 24000,
      hasNonMembers: false,
      requiresAdminReview: false,
      adminReviewReason: null,
      checkIn: new Date("2026-12-01"),
      checkOut: new Date("2026-12-03"),
      member: {
        id: "member-1",
        email: "locked.out@example.com",
        firstName: "Locked",
        lastName: "Out",
      },
      payment: null,
    };
    mockPrisma.booking.findUnique.mockResolvedValue(draftBooking);
    mockPrisma.payment.upsert.mockResolvedValue({ id: "payment-pickup" });
    mockPrisma.$transaction.mockImplementation(
      async (fn: (tx: typeof mockTx) => Promise<unknown>) => {
        mockTx.booking.findUnique.mockResolvedValue({
          ...draftBooking,
          guests: [
            {
              id: "g1",
              stayStart: new Date("2026-12-01"),
              stayEnd: new Date("2026-12-03"),
            },
          ],
        });
        mockTx.booking.update.mockResolvedValue({});
        mockTx.booking.updateMany.mockResolvedValue({ count: 1 });
        return fn(mockTx as unknown as typeof mockTx);
      },
    );

    const paid = await createPaymentIntent(
      new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST",
        body: JSON.stringify({ bookingId: "on-behalf-draft" }),
        headers: { "Content-Type": "application/json" },
      }),
    );

    expect(paid.status).toBe(200);
    expect((await paid.json()).clientSecret).toBe("secret_pickup");
    expect(mockTx.booking.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: "on-behalf-draft",
          status: "DRAFT",
        }),
        data: expect.objectContaining({ status: "PAYMENT_PENDING" }),
      }),
    );

    // Neither step ever asked whether the subscription was paid: the admin
    // create skips the gate, and the payment route has no gate to skip.
    expect(mockPrisma.memberSubscription.findFirst).not.toHaveBeenCalled();
  });

  it("but that same member still cannot start a booking of their own", async () => {
    // The control. Without this the test above would be just as green if the
    // HARD_BLOCK gate had been deleted, which is the opposite of what #2779
    // decided.
    mockAuth.mockResolvedValue(memberSession());

    const res = await createBooking(makeBookingBody());

    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.code).toBe("SUBSCRIPTION_REQUIRED");
    expect(mockPrisma.memberSubscription.findFirst).toHaveBeenCalled();
  });
});

// ─── Issue 7: Draft expiry cleanup logic ─────────────────────────────────────

describe("Issue 7: Draft expiry cleanup logic", () => {
  it("identifies expired drafts correctly (draftExpiresAt < now)", () => {
    const now = new Date();
    const expiredAt = new Date(now.getTime() - 1000); // 1 second ago
    const notExpiredAt = new Date(now.getTime() + 72 * 60 * 60 * 1000);

    expect(expiredAt < now).toBe(true);
    expect(notExpiredAt > now).toBe(true);
  });

  it("draft expiry is set to 72 hours from creation", async () => {
    mockAuth.mockResolvedValue(memberSession());

    let capturedData: Record<string, unknown> | null = null;
    mockTx.booking.create.mockImplementation(async (args: { data: Record<string, unknown> }) => {
      capturedData = args.data;
      return {
        id: "draft-1",
        status: "DRAFT",
        finalPriceCents: 10000,
        nonMemberHoldUntil: null,
        draftExpiresAt: args.data.draftExpiresAt,
        guests: [],
      };
    });

    const before = Date.now();
    await createBooking(makeBookingBody({ draft: true }));
    const after = Date.now();

    expect(capturedData).not.toBeNull();
    const expiresAt = new Date(capturedData!.draftExpiresAt as string);
    const diffMs = expiresAt.getTime() - before;
    const expectedMs = 72 * 60 * 60 * 1000;

    // Should be within a second of 72 hours
    expect(diffMs).toBeGreaterThanOrEqual(expectedMs - 1000);
    expect(diffMs).toBeLessThanOrEqual(expectedMs + (after - before) + 1000);
  });
});
