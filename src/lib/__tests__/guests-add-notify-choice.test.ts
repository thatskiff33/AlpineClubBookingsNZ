/**
 * Issue #1769b (#1705 semantics): the admin's per-action member-email choice on
 * the dual-actor guest-add route (`POST /api/bookings/[id]/guests`). Absent =
 * notify (default); `false` suppresses the booking-modified email. Only an admin
 * actor may carry the flag — a member self-service caller carrying it is 403'd
 * before any work, and a suppression is recorded in the audit metadata as
 * `notifyMember: false` (the guest-add email always sends when a member exists,
 * so the field is recorded whenever the flag suppresses it).
 *
 * The harness mirrors partial-stay-edit-pricing.test.ts: it keeps the REAL
 * pricing engine and fakes only the database and side-effect leaf modules, so
 * the notify gating is exercised through the actual route end-to-end.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

import {
  expectNoOfficerOnlyFields,
  OFFICER_ONLY_BOOKING_VALUES,
} from "@/lib/__tests__/support/officer-only-booking-fields";

const mockTransaction = vi.fn();
const mockMemberCount = vi.fn();
const mockMemberFindUnique = vi.fn();
// The GLOBAL client's settings read, which is what a default-lodge capacity
// lookup outside the transaction reaches (#3407 review). The transaction's own
// read is `makeTx`'s, so the two lodges can be told apart.
const mockGlobalLodgeSettingsFindUnique = vi.fn(async () => ({ capacity: 100 }));

// #4628: a bank-transfer booking's pending journal charge is proved against PostgreSQL
// (`booking-ledger-pending-charge.realdb.test.ts`); this fake store does not carry the journal.
vi.mock("@/lib/booking-ledger-pending-charge", () => ({
  postBindingCharge: vi.fn(async () => {}),
  postPendingModificationCharge: vi.fn(async () => {}),
  postPendingCancellationCharge: vi.fn(async () => {}),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #4344 wave C2: nothing on this door reads review tasks any more; the
    // "old open review" case below arranges a row here to prove it.
    manualRefundTask: { findMany: vi.fn().mockResolvedValue([]) },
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
      findUnique: vi.fn().mockResolvedValue(null),
    },
    bookingRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    // #1982: the default lodge's capacity is a DB override (self-healed from the
    // config bed total), not a club.json runtime fallback. Model a configured
    // lodge so the route's guest-count-vs-capacity guard resolves normally.
    lodgeSettings: {
      findUnique: (...args: unknown[]) =>
        (mockGlobalLodgeSettingsFindUnique as (...a: unknown[]) => unknown)(...args),
    },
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
  acquireLodgeCapacityLock: vi.fn().mockResolvedValue(undefined),
  LODGE_CAPACITY: 29,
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
}));
vi.mock("@/lib/promo", () => ({
  validatePromoCodeRules: vi.fn().mockReturnValue(null),
  validateAndCalculatePromoDiscount: vi.fn().mockResolvedValue({
    discount: { adjustmentTargets: [], discountCents: 0, priceAdjustmentCents: 0, freeNightsUsed: 0, eligibleGuestCount: 0, allocations: [] },
    beneficiaryMemberIds: [],
  }),
  replacePromoRedemptionAllocations: vi.fn(),
  // #2299: the promo path row-locks each PromoCode it may charge or
  // refund before reading or writing any usage cap; the reprice paths also
  // re-read the usage counter under that lock.
  lockPromoCodeRowsForUpdate: vi.fn(),
  lockAndRefreshPromoCodeUsage: vi.fn(
    async (_tx: unknown, promoCode: unknown) => promoCode
  ),
  deletePromoRedemptionAndAdjustCount: vi.fn(),
  releaseBookingPromoRedemptions: vi.fn().mockResolvedValue(0),
  releasePromoRedemptions: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/audit", () => ({ logAudit: vi.fn(), createAuditLog: vi.fn() }));
vi.mock("@/lib/email", () => ({
  sendBookingModifiedEmail: vi.fn().mockResolvedValue(undefined),
  sendBookingConfirmedEmail: vi.fn().mockResolvedValue(undefined),
  sendAdminPaymentFailureAlert: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/xero-booking-edit-settlement", () => ({
  queueXeroBookingEditSettlement: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/logger", () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithGlobalLockHeld: vi.fn().mockResolvedValue(undefined),
}));

// ALP-1099: the two notifiers, loaded lazily after the add is saved. A getter, so a
// case can make the load itself fail; the match is wrapped so a case can owe a notice.
const notices = vi.hoisted(() => ({
  loads: vi.fn(),
  sendMemberGuest: vi.fn(),
  sendFamily: vi.fn(),
}));
vi.mock("@/lib/member-guest-consent-notifications", () => ({
  get sendMemberGuestAddNotifications() {
    notices.loads();
    return notices.sendMemberGuest;
  },
}));
vi.mock("@/lib/family-booking-add-notifications", () => ({
  get sendFamilyMemberBookingAddNotifications() {
    notices.loads();
    return notices.sendFamily;
  },
}));
vi.mock("@/lib/member-guest-add-policy", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-guest-add-policy");
  return {
    ...actual,
    matchMemberGuestNotificationRows: vi.fn(actual.matchMemberGuestNotificationRows),
  };
});

import { auth } from "@/lib/auth";
import { checkCapacity, checkCapacityForGuestRanges } from "@/lib/capacity";
import { logAudit } from "@/lib/audit";
import { sendBookingModifiedEmail } from "@/lib/email";
import logger from "@/lib/logger";
import {
  fenceHostingCoverageQueue,
  fenceHostingPolicyFindMany,
  fenceMemberFindMany,
  hostingMemberRow,
  recordingBookingDouble,
} from "@/lib/__tests__/support/hosting-participant-fence-double";

const mockedAuth = vi.mocked(auth);
const mockedCheckCapacity = vi.mocked(checkCapacity);
const mockedCheckCapacityForGuestRanges = vi.mocked(checkCapacityForGuestRanges);
const mockedLogAudit = vi.mocked(logAudit);
const mockedSendModifiedEmail = vi.mocked(sendBookingModifiedEmail);

function makeMemberSession() {
  return { user: { id: "m1", role: "MEMBER", accessRoles: [{ role: "USER" }], email: "alice@test.com" } };
}

function makeAdminSession() {
  return { user: { id: "admin1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }], email: "admin@test.com" } };
}

const CHECK_IN = new Date("2026-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2026-08-05T00:00:00.000Z"); // 4 nights: Aug 1-4

/**
 * These scenarios add a guest to a booking that has NOT started — the "future"
 * edit mode this route serves. Left on the real clock the suite quietly changed
 * meaning once the NZ calendar date reached CHECK_IN: getBookingEditPolicy then
 * classifies the same fixture as "in-progress" and the route correctly answers
 * 400 ("Use the full booking edit flow ..."), so the notify-choice assertions
 * never ran. Pin the clock so the scenario under test stays the intended one.
 *
 * Only `Date` is faked — real timers still run, so awaited promises resolve
 * normally.
 */
const FIXED_NOW = new Date("2026-07-15T00:00:00.000Z"); // NZ 2026-07-15 12:00

function night(day: string, priceCents: number) {
  return {
    stayDate: new Date(`2026-08-0${day}T00:00:00.000Z`),
    priceCents,
    priceSource: "SOLD" as const,
  };
}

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
    totalPriceCents: 20000,
    discountCents: 0,
    finalPriceCents: 20000,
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
        // relation, never the `isMember` snapshot beside it. A guest row that
        // claims membership without one is a shape production cannot emit — the
        // review's select always hydrates `member` — and it made
        // `memberIsInGoodStanding` read `undefined.active` the moment an active
        // hosting mode let the evaluator run.
        consentStatus: null,
        member: hostingMemberRow("m1"),
        priceCents: 20000,
        stayStart: CHECK_IN,
        stayEnd: CHECK_OUT,
        nights: [night("1", 5000), night("2", 5000), night("3", 5000), night("4", 5000)],
      },
    ],
    payment: {
      id: "p1",
      bookingId: "bk1",
      amountCents: 20000,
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

function makeTx(booking: ReturnType<typeof makeBooking>) {
  const fenceBooking = recordingBookingDouble(async () => booking);
  return {
    $executeRawUnsafe: vi.fn().mockResolvedValue(undefined),
    $executeRaw: vi.fn().mockResolvedValue(undefined),
    // #3954 round 4: a guest add folds in a reduction's re-issue still waiting
    // on its mint; this booking has none.
    paymentRecoveryOperation: { findMany: vi.fn().mockResolvedValue([]) },
    // #3595: the settle asks the ledger once per booking whether its
    // confirmation is already posted, then posts through the write door.
    bookingLedgerLine: {
      findFirst: vi.fn().mockResolvedValue(null),
      createMany: vi.fn(async ({ data }: { data: unknown[] }) => ({ count: data.length })),
    },
    // #2364: the hosting review is reconciled inside the booking write, so
    // every prisma/tx double a booking path runs against needs this client.
    // #2623 T5 / #2675: an ACTIVE mode, so the gate in front of the participant
    // fence lets this seam reach it. `[]` here resolved to DISABLED and switched
    // the fence off in the one suite that covers the guest-add route.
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
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: "new-g", ...data })),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    groupDiscountSetting: {
      findUnique: vi.fn().mockResolvedValue(null),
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
    bookingModification: { create: vi.fn().mockResolvedValue({ id: "mod1" }) },
    // The retired pending-review fence read this inside the transaction; the
    // "old open review" case below arranges a row here to prove nothing does.
    manualRefundTask: { findFirst: vi.fn().mockResolvedValue(null) },
    bookingRequest: { findFirst: vi.fn().mockResolvedValue(null) },
    payment: { update: vi.fn().mockResolvedValue({}) },
    season: { findMany: vi.fn().mockResolvedValue(CURRENT_SEASON) },
    lodge: { findFirst: vi.fn().mockResolvedValue({ id: "lodge-1" }) },
    lodgeSettings: { findUnique: async () => ({ capacity: 100 }) },
    promoRedemption: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null), update: vi.fn().mockResolvedValue({}) },
    choreAssignment: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // Rate resolver (#1930, E4): member guests (with a memberId) resolve to the
    // FULL type (role default) -> member rate; the built-in NON_MEMBER type
    // backs true non-members.
    member: {
      // #2619: the participant fence's id-only re-read is answered by the
      // helper (which sorts, as the fence requires); every other member read —
      // the rate resolver's — keeps the rows it always served. Merged into this
      // one delegate deliberately: a second `member:` key in this literal would
      // be silently overridden by whichever came last.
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

function guestsRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/bookings/bk1/guests", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

const params = { params: Promise.resolve({ id: "bk1" }) };
const NON_MEMBER_GUEST = { firstName: "Bob", lastName: "Jones", ageTier: "ADULT", isMember: false };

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
  mockedAuth.mockResolvedValue(makeMemberSession() as any);
  mockedCheckCapacity.mockResolvedValue({ available: true, availableBeds: 20 } as any);
  mockedCheckCapacityForGuestRanges.mockResolvedValue({ available: true, minAvailable: 20, nightDetails: [] } as any);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("POST /api/bookings/[id]/guests notify choice (#1769b)", () => {
  // #5407 item 42: the first case to call the route pays for loading its module graph; timed out at 5,000ms on a busy host.
  it("emails the member and records no notify field on a member self-add without the flag", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(200);
    expect(mockedSendModifiedEmail).toHaveBeenCalledTimes(1);
    // #4030: the change email names who was added, from the rows this add created.
    expect(mockedSendModifiedEmail.mock.calls[0][0].addedGuests).toEqual([
      expect.objectContaining({ firstName: "Bob", lastName: "Jones" }),
    ]);
    const metadata = mockedLogAudit.mock.calls[0][0].metadata as Record<string, unknown>;
    expect(metadata).not.toHaveProperty("notifyMember");
  }, 30_000);

  it("suppresses the email and records notifyMember:false for an admin add with notifyMember:false", async () => {
    mockedAuth.mockResolvedValue(makeAdminSession() as any);
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({ guests: [NON_MEMBER_GUEST], notifyMember: false }),
      params,
    );

    expect(res.status).toBe(200);
    expect(mockedSendModifiedEmail).not.toHaveBeenCalled();
    const metadata = mockedLogAudit.mock.calls[0][0].metadata as Record<string, unknown>;
    expect(metadata).toMatchObject({ notifyMember: false });
  });

  it("emails and records no notify field for an admin add with notifyMember:true", async () => {
    mockedAuth.mockResolvedValue(makeAdminSession() as any);
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({ guests: [NON_MEMBER_GUEST], notifyMember: true }),
      params,
    );

    expect(res.status).toBe(200);
    expect(mockedSendModifiedEmail).toHaveBeenCalledTimes(1);
    const metadata = mockedLogAudit.mock.calls[0][0].metadata as Record<string, unknown>;
    expect(metadata).not.toHaveProperty("notifyMember");
  });

  it("rejects a non-boolean notifyMember with 400 and runs no transaction, email, or audit", async () => {
    mockedAuth.mockResolvedValue(makeAdminSession() as any);
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({ guests: [NON_MEMBER_GUEST], notifyMember: "false" }),
      params,
    );

    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockedSendModifiedEmail).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  });

  it("rejects a non-admin actor carrying notifyMember with 403 before any work", async () => {
    // Member session (default): a self-service caller may not suppress their own
    // booking-modified email.
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({ guests: [NON_MEMBER_GUEST], notifyMember: false }),
      params,
    );

    expect(res.status).toBe(403);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockedSendModifiedEmail).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  });
});

// ALP-1384 (`INV-LOCKOUT-042`): this door checks the beds for the party it leaves,
// so an earlier overbooking approval no longer describes the booking.
describe("POST /api/bookings/[id]/guests and an officer's overbooking approval", () => {
  const APPROVED = { capacityOverriddenAt: new Date("2026-06-01T00:00:00.000Z"), capacityOverriddenByMemberId: "officer" };

  async function add() {
    const tx = makeTx(makeBooking(APPROVED));
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");
    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);
    return { res, tx };
  }

  it("is cleared when the bigger party fits", async () => {
    const { res, tx } = await add();
    expect(res.status).toBe(200);
    expect(tx.booking.update.mock.calls[0]![0].data).toMatchObject({ capacityOverriddenAt: null, capacityOverriddenByMemberId: null });
  });

  it("is left alone when the add is refused for beds", async () => {
    mockedCheckCapacityForGuestRanges.mockResolvedValue({ available: false, minAvailable: -1, nightDetails: [] } as any);
    const { res, tx } = await add();
    expect(res.status).toBe(400);
    expect(tx.booking.update).not.toHaveBeenCalled();
  });
});

describe("POST /api/bookings/[id]/guests is not held up by an old open edit review (#4344 wave C2)", () => {
  /**
   * The pending-review fence used to refuse this door with a 409 while an
   * `EDIT_FINANCIAL_REVIEW` task was OPEN on the booking. #4317 prices every
   * edit from stored data, so no edit raises one any more, and wave C2 removed
   * the fence. An OPEN row is arranged on both clients below so a fence put back
   * on either would turn this add into a refusal.
   */
  const OPEN_REVIEW = {
    id: "task-open",
    bookingId: "b1",
    occurrenceKey: "occ-1",
    amountCents: null,
    raisedAmountCents: null,
    reviewContext: null,
  };

  // `vi.clearAllMocks()` keeps implementations: take the OPEN row off the plain
  // client so the suites below do not run against it.
  afterEach(async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.manualRefundTask.findMany).mockResolvedValue([] as never);
  });

  it("adds the guest, saves the new total and emails the member", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    tx.manualRefundTask.findFirst.mockResolvedValue(OPEN_REVIEW);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.manualRefundTask.findMany).mockResolvedValue([OPEN_REVIEW] as never);
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(200);
    expect(tx.bookingGuest.create).toHaveBeenCalled();
    expect(tx.booking.update).toHaveBeenCalled();
    expect(tx.bookingModification.create).toHaveBeenCalled();
    expect(mockedSendModifiedEmail).toHaveBeenCalledTimes(1);
    expect(mockedSendModifiedEmail.mock.calls[0]![0]).not.toHaveProperty("financialReviewPending");
  });

  it("still answers a stranger with 403 and writes nothing", async () => {
    mockedAuth.mockResolvedValue({
      user: {
        id: "m-nobody",
        role: "MEMBER",
        accessRoles: [{ role: "USER" }],
        email: "nobody@test.com",
      },
    } as any);
    const booking = makeBooking();
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(403);
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
  });
});

/**
 * #3166 (epic #2797): the guest-add route is the fourth edit door.
 *
 * It never rewrites an existing strand's night rows, so it is not the
 * write-back mechanism the epic is mostly about. What it does is recompute
 * `Booking.totalPriceCents` from a FULL-PARTY pass in which every existing
 * strand is priced through the LENIENT reader — so a night whose stored price is
 * blank prices at today's rate, lands in the new total, and the difference is
 * billed to the member as an additional amount for a night nobody added.
 *
 * #3170 is what makes a blank storable, so this became reachable in the same
 * release.
 */
describe("#4317 adding a guest to a booking with a blank night charges exactly the added guest", () => {
  /**
   * Four nights, three sold at $50 and one BLANK — what a parked edit left
   * behind before #4317 — against a stored $200. #3166 parked this add;
   * #4317 values the blank at the $50 the total has left (R2, INV-MOD-028) and
   * locks every held night at its value, so the existing guest stays at $200
   * and the add costs exactly the new guest.
   */
  function bookingWithABlankNight() {
    const booking = makeBooking();
    (booking.guests as Array<Record<string, unknown>>)[0].nights = [
      night("1", 5000),
      night("2", 5000),
      {
        stayDate: new Date("2026-08-03T00:00:00.000Z"),
        priceCents: null,
        priceSource: "UNKNOWN" as const,
      },
      night("4", 5000),
    ];
    return booking;
  }

  it("T1/T8: adds the guest at today's rate and leaves the existing guest at their stored $200", async () => {
    const tx = makeTx(bookingWithABlankNight());
    mockTransaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));

    const res = await (
      await import("@/app/api/bookings/[id]/guests/route")
    ).POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);
    expect(res.status).toBe(200);

    expect(tx.bookingGuest.create).toHaveBeenCalledTimes(1);
    // $200 kept + four nights at the $80 non-member rate for the new guest.
    expect(tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalPriceCents: 52000,
          finalPriceCents: 52000,
        }),
      }),
    );
    const body = await res.json();
    expect(body.priceDiffCents).toBe(32000);
    // Nothing is sent to an officer.
    expect(
      (tx.manualRefundTask as unknown as { create?: ReturnType<typeof vi.fn> }).create ?? vi.fn(),
    ).not.toHaveBeenCalled();
  });

  it("CONTROL: the identical add on a fully readable booking bills the same", async () => {
    const tx = makeTx(makeBooking());
    mockTransaction.mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx));

    const res = await (
      await import("@/app/api/bookings/[id]/guests/route")
    ).POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.priceDiffCents).toBe(32000);
  });
});

describe("POST /api/bookings/[id]/guests clears a flagged review in place (#3500)", () => {
  it("adding an adult to a PAID booking under a pending no-adult review clears the review and keeps the status", async () => {
    // INV-ADDPAY-003 / INV-MOD-013: a paid booking that tripped the no-adult
    // rule is FLAGGED, never parked, so clearing the rule wipes the review
    // columns and leaves PAID alone. The release arm this route once carried
    // (AWAITING_REVIEW -> PAYMENT_PENDING) could never run and is gone;
    // awaiting-review-release-one-writer.test.ts pins that only the officer
    // review route writes that transition.
    const booking = makeBooking({
      requiresAdminReview: true,
      adminReviewReason: "No adult guest on the booking",
      adminReviewStatus: "PENDING",
    });
    booking.guests[0].ageTier = "YOUTH";
    Object.assign(booking.guests[0], { member: { ...hostingMemberRow("owner-1"), ageTier: "YOUTH" } });
    const tx = makeTx(booking);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(200);
    expect(tx.booking.update).toHaveBeenCalledTimes(1);
    const data = tx.booking.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(data).toMatchObject({
      status: "PAID",
      requiresAdminReview: false,
      adminReviewReason: null,
      adminReviewStatus: null,
      adminReviewNotes: null,
      adminReviewedById: null,
      adminReviewedAt: null,
    });
  });
});

// #3770, owner decision "only agreed adults count": adding children to a booking
// whose only adult is a member guest from beyond the family who has NOT agreed
// yet raises the adult-supervision review, exactly as children alone would.
describe("POST /api/bookings/[id]/guests: a pending outsider adult is not the responsible adult (#3770)", () => {
  const CHILD_GUEST = { firstName: "Kid", lastName: "Jones", ageTier: "CHILD", isMember: false };
  function bookingWithOutsiderAdult(consentStatus: "PENDING" | "CONFIRMED") {
    const booking = makeBooking();
    booking.guests[0].ageTier = "YOUTH";
    Object.assign(booking.guests[0], { member: { ...hostingMemberRow("owner-1"), ageTier: "YOUTH" } });
    booking.guests.push({
      ...booking.guests[0],
      id: "g2",
      firstName: "Grace",
      lastName: "Hopper",
      ageTier: "ADULT",
      memberId: "member-x",
      consentStatus,
      member: hostingMemberRow("member-x"),
    } as unknown as (typeof booking.guests)[number]);
    return booking;
  }
  async function addAChild(consentStatus: "PENDING" | "CONFIRMED") {
    const tx = makeTx(bookingWithOutsiderAdult(consentStatus));
    // A non-member child rate, so the added child prices.
    tx.season.findMany.mockResolvedValue([
      {
        ...CURRENT_SEASON[0],
        membershipTypeRates: [
          ...CURRENT_SEASON[0].membershipTypeRates,
          { membershipTypeId: "type-nonmember", ageTier: "CHILD", pricePerNightCents: 4000 },
        ],
      },
    ]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");
    const res = await POST(guestsRequest({ guests: [CHILD_GUEST] }), params);
    const written = tx.booking.update.mock.calls.at(-1)?.[0]?.data as Record<string, unknown> | undefined;
    return { tx, res, body: await res.json(), written };
  }

  // ALP-1276 (`INV-MOD-013`): this route has no field for the written reason that
  // opens a review, so it points at Edit Booking instead of leaving a flag no
  // officer can decide.
  it("sends a member to Edit Booking, writing nothing, when the only adult has not agreed yet", async () => {
    const { tx, res, body } = await addAChild("PENDING");
    expect(res.status).toBe(400);
    expect(body.error).toContain("Open Edit Booking");
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
  });

  it("records an officer's own add as approved, naming the officer", async () => {
    mockedAuth.mockResolvedValue(makeAdminSession() as any);
    const { res, body, written } = await addAChild("PENDING");
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(written).toMatchObject({
      requiresAdminReview: true,
      adminReviewStatus: "APPROVED",
      adminReviewedById: "admin1",
    });
    expect(written?.adminReviewedAt).toBeInstanceOf(Date);
  });

  it("CONTROL: an outsider adult who has agreed still counts", async () => {
    const { res, body, written } = await addAChild("CONFIRMED");
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(written).toMatchObject({ requiresAdminReview: false, adminReviewStatus: null });
  });
});

describe("POST /api/bookings/[id]/guests refuses the owner's dependant as a typed guest (#3451)", () => {
  /**
   * `INV-GUEST-019` on the standalone add door. The owner's decision (1 Oct 2026,
   * option C) is "refuse with a pointer" here: this route has no screen and no
   * field for an answer, so a typed guest whose name is one of the booking
   * OWNER's recorded dependants is refused — naming the dependant and pointing at
   * Edit Booking — and nothing is written.
   *
   * Driven through the REAL route and the REAL guard; the only thing arranged is
   * the parent-link read the guard makes on the transaction client.
   */
  const DEPENDANT = { id: "dep-sam", firstName: "Sam", lastName: "Smith" };

  function withDependants(
    tx: ReturnType<typeof makeTx>,
    dependants: Array<typeof DEPENDANT>,
  ) {
    const original = tx.member.findMany;
    const findMany = vi.fn(async (args: unknown) => {
      const where = (args as { where?: { OR?: unknown } })?.where;
      // The guard's read, and only that one, is the parent-link query.
      if (where && "OR" in where) return dependants;
      return (original as (a: unknown) => Promise<unknown>)(args);
    });
    tx.member.findMany = findMany as unknown as typeof tx.member.findMany;
    return findMany;
  }

  it("refuses a member's own dependant with a pointer, and writes nothing", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    const findMany = withDependants(tx, [DEPENDANT]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({
        guests: [{ firstName: "sam", lastName: " Smith ", ageTier: "CHILD", isMember: false }],
      }),
      params,
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("DEPENDANT_IDENTITY_UNRESOLVED");
    expect(body.error).toContain("Sam Smith is already known to the club as your dependant");
    expect(body.error).toContain("Edit Booking");
    // The OWNER's parent links, read on the transaction client.
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ parentMemberId: "m1" }, { secondaryParentId: "m1" }],
        }),
      }),
    );
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(mockedSendModifiedEmail).not.toHaveBeenCalled();
  });

  it("says whose dependant it is to an officer adding for the member", async () => {
    mockedAuth.mockResolvedValue(makeAdminSession() as any);
    const booking = makeBooking();
    const tx = makeTx(booking);
    withDependants(tx, [DEPENDANT]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({
        guests: [{ firstName: "Sam", lastName: "Smith", ageTier: "CHILD", isMember: false }],
      }),
      params,
    );

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("this member's dependant");
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  });

  it("ignores a declaration the body tries to carry — this door takes no answer", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    withDependants(tx, [DEPENDANT]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({
        guests: [{ firstName: "Sam", lastName: "Smith", ageTier: "CHILD", isMember: false }],
        dependantIdentityDeclarations: [
          {
            kind: "different_person_same_name",
            dependantMemberId: DEPENDANT.id,
            normalizedName: "sam smith",
          },
        ],
      }),
      params,
    );

    expect(res.status).toBe(409);
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  });

  // #3451 review, B1: the answer must not depend on whether ANOTHER claimed
  // member id is real — the guard runs before the member lookup reads it.
  it.each([["X is a real member", true], ["X is nobody", false]])(
    "answers identically whether another claimed id resolves (%s)",
    async (_label, xExists) => {
      const booking = makeBooking();
      const tx = makeTx(booking);
      const findMany = withDependants(tx, [DEPENDANT]);
      mockTransaction.mockImplementation((fn: any) => fn(tx));
      const { POST } = await import("@/app/api/bookings/[id]/guests/route");

      const res = await POST(
        guestsRequest({
          guests: [
            { firstName: "Grace", lastName: "Hopper", ageTier: "ADULT", isMember: true, memberId: xExists ? "member-x" : "nobody" },
            { firstName: "Sam", lastName: "Smith", ageTier: "CHILD", isMember: false },
          ],
        }),
        params,
      );

      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("DEPENDANT_IDENTITY_UNRESOLVED");
      // Only the parent-link read happened: no member row was looked up by id.
      const idLookups = findMany.mock.calls.filter(
        ([args]) => (args as { where?: { id?: unknown } })?.where?.id !== undefined,
      );
      expect(idLookups).toHaveLength(0);
    },
  );

  it("adds a guest who is nobody's dependant exactly as before", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    withDependants(tx, [DEPENDANT]);
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(200);
  });
});

describe("POST /api/bookings/[id]/guests measures the booking's own lodge only (#3407 review)", () => {
  /*
    The route used to check the payload against the DEFAULT lodge's capacity
    before the booking - and so its lodge - was loaded. At a second lodge that
    check could only refuse wrongly: an unconfigured default lodge refused every
    add with "not set up for bookings yet", and a smaller one quoted its own
    limit. Removing it changes no real limit; the per-lodge check under the
    capacity lock is the rule, and the control below pins that it still refuses.
  */
  it.each([
    ["unconfigured", null],
    ["smaller than the add", 1],
  ])("adds guests at a configured second lodge when the default lodge is %s", async (_label, defaultCapacity) => {
    mockGlobalLodgeSettingsFindUnique.mockResolvedValue({ capacity: defaultCapacity } as never);
    const booking = makeBooking();
    const tx = makeTx(booking);
    tx.lodgeSettings = { findUnique: async () => ({ capacity: 30 }) };
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(
      guestsRequest({ guests: [NON_MEMBER_GUEST, { ...NON_MEMBER_GUEST, firstName: "Cara" }] }),
      params,
    );

    expect(res.status).toBe(200);
    expect(tx.bookingGuest.create).toHaveBeenCalledTimes(2);
  });

  it("CONTROL: the booking's own lodge still refuses a party above its capacity", async () => {
    const booking = makeBooking();
    const tx = makeTx(booking);
    tx.lodgeSettings = { findUnique: async () => ({ capacity: 1 }) };
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("A booking cannot exceed 1 guests");
    expect(tx.bookingGuest.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/bookings/[id]/guests answers for the saved add, not for its notices (ALP-1099)", () => {
  // Mutation: put either notifier's load back in the route, ahead of a `try`, and this goes red.
  it("answers 200, audits and emails when neither notifier can be loaded", async () => {
    notices.loads.mockImplementation(() => {
      throw new Error("module could not be loaded");
    });
    const { matchMemberGuestNotificationRows } = await import("@/lib/member-guest-add-policy");
    vi.mocked(matchMemberGuestNotificationRows).mockReturnValueOnce([
      { bookingGuestId: "new-g", targetMemberId: "m2", notification: "ADDED_NOTICE" },
    ]);
    const tx = makeTx(makeBooking());
    // The saved row carries a member, so the family notice is owed too.
    tx.bookingGuest.create.mockImplementation(({ data }) =>
      Promise.resolve({ id: "new-g", ...data, memberId: "m2" }),
    );
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    try {
      const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

      expect(res.status).toBe(200);
      expect((await res.json()).booking.id).toBe("bk1");
    } finally {
      notices.loads.mockReset();
    }

    expect(mockedLogAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking.modify.guests.add", outcome: "success" }),
    );
    expect(mockedSendModifiedEmail).toHaveBeenCalledTimes(1);
    const line = { err: expect.any(Error), bookingId: "bk1" };
    expect(logger.error).toHaveBeenCalledWith(line, "Failed to dispatch member-guest add notifications");
    expect(logger.error).toHaveBeenCalledWith(line, "Failed to dispatch family booking-add notifications");
  });
});

describe("POST /api/bookings/[id]/guests reply (INV-LOCKOUT-066)", () => {
  it("names the saved booking and carries no officer-only field", async () => {
    const booking = makeBooking(OFFICER_ONLY_BOOKING_VALUES);
    Object.assign(booking.guests[0], OFFICER_ONLY_BOOKING_VALUES);
    Object.assign(booking.payment, OFFICER_ONLY_BOOKING_VALUES);
    const tx = makeTx(booking);
    tx.bookingGuest.create.mockImplementation(({ data }) =>
      Promise.resolve({ ...OFFICER_ONLY_BOOKING_VALUES, id: "new-g", ...data }));
    mockTransaction.mockImplementation((fn: any) => fn(tx));
    const { POST } = await import("@/app/api/bookings/[id]/guests/route");

    const res = await POST(guestsRequest({ guests: [NON_MEMBER_GUEST] }), params);

    expect(res.status).toBe(200);
    const reply = await res.json();
    expect(reply.booking).toEqual({ id: "bk1", status: expect.any(String) });
    expect(reply.priceDiffCents).toEqual(expect.any(Number));
    expectNoOfficerOnlyFields(reply);
  });
});
