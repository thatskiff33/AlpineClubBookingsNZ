import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { addDaysDateOnly, formatDateOnly } from "@/lib/date-only";
import { clubToday, dateOnlyInstantOf, requireClubTimeZone } from "@/lib/club-time";
import {
  expectNoOfficerOnlyFields,
  OFFICER_ONLY_BOOKING_VALUES,
} from "@/lib/__tests__/support/officer-only-booking-fields";

/*
  #4933: a create that runs out of its lock(1) budget, or loses a write
  conflict, rolled back and saved nothing - so `POST /api/bookings` answers a
  retryable 503 with `Retry-After`, never the generic "Failed to create
  booking". Prisma's P2028 / P2034 are thrown from each create path's service
  spy; the module mocks below are the ones `create-past-dates-admin.test.ts`
  uses to walk an admin's on-behalf create to the service.
*/
const { PERSISTED_CLUB_ZONE } = vi.hoisted(() => ({
  PERSISTED_CLUB_ZONE: "Pacific/Auckland",
}));

const h = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  managementRole: vi.fn(),
  hasAdminAccess: vi.fn(),
  hasAccessRole: vi.fn(),
  loadEffectiveModuleFlags: vi.fn(),
  createConfirmedBooking: vi.fn(),
  createDraftBooking: vi.fn(),
  createWaitlistedBooking: vi.fn(),
  isXeroConnected: vi.fn(),
  getXeroLockDates: vi.fn(),
  getEffectiveXeroLockDate: vi.fn(),
  memberFindUnique: vi.fn(),
  groupDiscountFindUnique: vi.fn(),
  resolveOptionalActiveLodgeId: vi.fn().mockResolvedValue("lodge-1"),
  // #2284 (S2): the route's family-add FYI dispatcher, spied so the wiring on
  // the confirmed and waitlisted create paths can be asserted here — the unit
  // suite in family-booking-add-notifications.test.ts exercises only the
  // dispatcher in isolation and cannot see whether the route ever calls it.
  sendFamilyAddNotifications: vi.fn(),
  // ALP-1082: what each notifier needs before it can send, so a test can break it.
  familySenderLoads: vi.fn(),
  guestSenderLoads: vi.fn(),
  sendMemberGuestAdds: vi.fn(),
  matchGuestRows: vi.fn(),
  consentEntries: new Map<string, unknown>(),
  getMemberDraftSummary: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", () => ({
  requireActiveSessionUser: h.requireActiveSessionUser,
}));
vi.mock("@/lib/rate-limit", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  rateLimiters: { bookingCreate: {}, bookingQuery: {} },
}));
vi.mock("@/lib/logger", () => ({ default: h.logger }));
// Partial: with the hubs live (C18 #4815) the route's preview refusal loads
// admin-preview, which reads the real role labels and permissions at import.
vi.mock("@/lib/access-roles", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/access-roles")),
  hasAdminAccess: h.hasAdminAccess,
  hasAccessRole: h.hasAccessRole,
}));
vi.mock("@/lib/admin-permissions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-permissions")),
  bookingManagementAuthorizationRole: h.managementRole,
}));
vi.mock("@/lib/module-settings", () => ({
  loadEffectiveModuleFlags: h.loadEffectiveModuleFlags,
  // MG2 (#2307): the route now reaches `@/lib/admin-modules` through
  // `member-guest-add-policy` (it reads the memberGuests module flag before
  // opening any transaction), and admin-modules imports these two from this
  // module at module scope. A flags object without `memberGuests` leaves the
  // widening off, which is this test's world unchanged.
  CLUB_MODULE_SETTINGS_ID: "default",
  normalizeClubModuleSettings: (record: unknown) => record ?? {},
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #3770 R2: the create route reads the booker's lodge restrictions before
    // its member lookup; nobody here has one.
    memberLodgeAccess: { findMany: vi.fn().mockResolvedValue([]) },
    // #3451: the own-dependant guard's parent-link read. This suite's party
    // carries member ids its mocked resolution does not return, so the shared
    // entry point reads them as free text and asks; nobody here has a dependant.
    member: { findUnique: h.memberFindUnique, findMany: vi.fn().mockResolvedValue([]) },
    groupDiscountSetting: { findUnique: h.groupDiscountFindUnique },
    // Member self-books (no admin bypass) run the minimum-stay policy check.
    minimumStayPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    // #2364: an on-behalf create evaluates the hosting policy over the submitted
    // party before the transaction. No rows configured, so it never trips.
    adultMemberHostingPolicy: { findMany: vi.fn().mockResolvedValue([]) },
    // The club's persisted timezone. NOT optional on this mock: `getClubTimeZone`
    // degrades silently to the environment when the delegate is missing, so
    // leaving it off would put the route back on the environment's zone with nothing
    // failing.
    clubTimeSettings: {
      findUnique: vi.fn().mockResolvedValue({
        timeZone: PERSISTED_CLUB_ZONE,
        updatedByMemberId: null,
        updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      }),
    },
  },
}));
vi.mock("@/lib/booking-guests", () => ({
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
  // MG2 (#2307): the widened call sites use the boundary-returning variant. An
  // empty boundary is "everybody is inside the booker's family", which is this
  // test's world unchanged.
  resolveLinkedBookingMembersWithBoundary: vi.fn().mockResolvedValue({
    members: new Map(),
    boundary: { scopeByMemberId: new Map(), beyondFamilyMemberIds: [] },
  }),
  assertLinkedBookingMembersCanBeBooked: vi.fn().mockResolvedValue(undefined),
  normalizeBookingGuestInputs: (guests: unknown[]) => guests,
  BookingGuestValidationError: class extends Error {},
  getBookingGuestValidationErrorResponse: (e: { message: string }) => ({
    error: e.message,
  }),
}));
// The request schema's shared shapes stay real (#4199); only these are stubbed.
vi.mock("@/lib/booking-guest-stay-range-input", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-guest-stay-range-input")),
  normalizeGuestStayRanges: (guests: unknown[]) => guests,
  BookingGuestStayRangeValidationError: class extends Error {},
}));
vi.mock("@/lib/booking-member-night-conflicts", () => ({
  findBookingMemberNightConflicts: vi.fn().mockResolvedValue([]),
  BookingMemberNightConflictError: class extends Error {
    conflicts: unknown[] = [];
  },
  getBookingMemberNightConflictResponse: () => ({ error: "conflict" }),
}));
vi.mock("@/lib/lodges", () => ({
  resolveOptionalActiveLodgeId: h.resolveOptionalActiveLodgeId,
  // The member self-book minimum-stay check filters policy rows per lodge.
  resolvePolicyRowsForLodge: () => [],
}));
// Partial on purpose: the route's module graph reaches `@/config/club-identity`
// (through the refund-note manifest recorder, #4525), which reads
// FALLBACK_LODGE_CAPACITY at import time.
vi.mock("@/lib/lodge-capacity", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/lodge-capacity")),
  getLodgeCapacity: vi.fn().mockResolvedValue(30),
}));
vi.mock("@/lib/membership-type-policy", () => ({
  assertMembershipTypeBookingAllowed: vi.fn().mockResolvedValue(undefined),
  getMembershipTypeBookingPolicyErrorBody: (e: { message: string }) => ({
    error: e.message,
  }),
  MembershipTypeBookingPolicyError: class extends Error {
    status = 400;
  },
  requiresPaidSubscriptionForMemberForBooking: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/booking-member-guest-subscriptions", () => ({
  findUnpaidMemberGuests: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/cancellation", () => ({
  getNonMemberHoldPolicy: vi
    .fn()
    .mockResolvedValue({ enabled: false, holdDays: 0, source: "default" }),
}));
vi.mock("@/lib/policies/booking-route-decisions", () => ({
  calculateBookingHoldDecision: () => ({
    shouldBePending: false,
    status: "PAYMENT_PENDING",
  }),
  toGroupDiscountConfig: () => ({}),
}));
vi.mock("@/lib/member-credit", () => ({
  getMemberCreditBalance: vi.fn().mockResolvedValue(0),
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));
vi.mock("@/lib/internet-banking-settings", () => ({
  checkInternetBankingLeadTime: () => ({ allowed: true }),
  loadInternetBankingPaymentSettings: vi.fn().mockResolvedValue({}),
}));
// The lock guard (#1697 extraction) reads connectivity from the source
// domain module, not the @/lib/xero facade.
vi.mock("@/lib/xero-token-store", () => ({
  isXeroConnected: h.isXeroConnected,
}));
vi.mock("@/lib/xero-organisation", () => ({
  getXeroLockDates: h.getXeroLockDates,
  getEffectiveXeroLockDate: h.getEffectiveXeroLockDate,
  // #2543's lockout-mode read refreshes the financial-year config, which asks
  // Xero for the year-end month. Null is the documented "unavailable" answer
  // and falls back to the club default, so these tests stay about date gating.
  getXeroFinancialYearEndMonth: vi.fn(async () => null),
}));
// #3029: the route reads the dietary seeding toggle before any create service
// runs; the real module reaches access-role definitions this file mocks.
vi.mock("@/lib/member-dietary-booking-writes", () => ({
  resolveBookingGuestDietarySeeding: vi.fn(async () => ({ seedFromProfile: false })),
}));
vi.mock("@/lib/booking-create", async () => {
  // Re-export the REAL constant (the factory is hoisted, so it cannot see the
  // top-level import): the route must enforce the same value the test asserts.
  const { RETROACTIVE_BOOKING_MAX_LOOKBACK_DAYS } = (await vi.importActual("@/lib/booking-create-types")) as typeof import("@/lib/booking-create-types");
  return {
    createConfirmedBooking: h.createConfirmedBooking,
    createDraftBooking: h.createDraftBooking,
    createWaitlistedBooking: h.createWaitlistedBooking,
    RETROACTIVE_BOOKING_MAX_LOOKBACK_DAYS,
    BookingLodgeError: class extends Error {},
    BookingPromoError: class extends Error {},
    BookingReviewJustificationRequiredError: class extends Error {},
  };
});

// #2284 (S2): intercept the lazily-imported family-add dispatcher. The route
// `await import(...)`s this module inside `notifyFamilyAdds`; the mock captures
// that dynamic import too.
vi.mock("@/lib/family-booking-add-notifications", () => ({
  get sendFamilyMemberBookingAddNotifications() {
    h.familySenderLoads();
    return h.sendFamilyAddNotifications;
  },
}));
vi.mock("@/lib/member-guest-consent-notifications", () => ({
  get sendMemberGuestAddNotifications() {
    h.guestSenderLoads();
    return h.sendMemberGuestAdds;
  },
}));
vi.mock("@/lib/member-guest-add-policy", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-guest-add-policy");
  return {
    ...actual,
    planMemberGuestConsentWrites: (params: Parameters<typeof actual.planMemberGuestConsentWrites>[0]) => ({
      ...actual.planMemberGuestConsentWrites(params),
      entriesByMemberId: h.consentEntries,
    }),
    matchMemberGuestNotificationRows: h.matchGuestRows,
  };
});
vi.mock("@/lib/member-draft-summary", () => ({ getMemberDraftSummary: h.getMemberDraftSummary }));

import { POST } from "@/app/api/bookings/route";
import { MCP_PRINCIPAL_HEADER } from "@/lib/mcp/principal";
import {
  MISSING_NIGHTLY_RATE_MESSAGE,
  MissingNightlyRateError,
  missingNightlyRateOfficerMessage,
} from "@/lib/policies/missing-nightly-rate";

const BUSY_MESSAGE =
  "The booking system is busy right now. Nothing was saved, so please try again in a moment.";
const RAW_PRISMA_MESSAGE = "Transaction API error: Unable to start a transaction in the given time.";

function prismaError(code: "P2028" | "P2034" | "P2002") {
  return Object.assign(new Error(RAW_PRISMA_MESSAGE), { code });
}

function makeRequest(extra: Record<string, unknown> = {}) {
  const today = dateOnlyInstantOf(clubToday(requireClubTimeZone(PERSISTED_CLUB_ZONE)));
  return new NextRequest("http://localhost/api/bookings", {
    method: "POST",
    body: JSON.stringify({
      lodgeId: "lodge-1",
      checkIn: formatDateOnly(addDaysDateOnly(today, 30)),
      checkOut: formatDateOnly(addDaysDateOnly(today, 32)),
      guests: [
        { firstName: "Jane", lastName: "Doe", ageTier: "ADULT", isMember: true, memberId: "target-m1" },
      ],
      forMemberId: "target-m1",
      ...extra,
    }),
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.auth.mockResolvedValue({
    user: { id: "admin1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] },
  });
  h.requireActiveSessionUser.mockResolvedValue(null);
  h.managementRole.mockReturnValue("ADMIN");
  h.hasAdminAccess.mockReturnValue(true);
  h.hasAccessRole.mockReturnValue(false);
  h.loadEffectiveModuleFlags.mockResolvedValue({
    xeroIntegration: false,
    bedAllocation: false,
    internetBankingPayments: false,
  });
  h.memberFindUnique.mockResolvedValue({ active: true });
  h.groupDiscountFindUnique.mockResolvedValue(null);
  h.isXeroConnected.mockResolvedValue(false);
  h.getEffectiveXeroLockDate.mockReturnValue(null);
  h.familySenderLoads.mockReset();
  h.guestSenderLoads.mockReset();
  h.matchGuestRows.mockReset().mockReturnValue([]);
  h.consentEntries.clear();
});

async function expectBusy(res: Response, logMessage: string) {
  expect(res.status).toBe(503);
  expect(res.headers.get("Retry-After")).toBe("2");
  const body = await res.json();
  expect(body).toEqual({ error: BUSY_MESSAGE, code: "BOOKING_CREATE_CONTENDED" });
  // #1888: the raw Prisma message reaches the log, never the member.
  expect(JSON.stringify(body)).not.toContain(RAW_PRISMA_MESSAGE);
  expect(h.logger.warn).toHaveBeenCalledWith(
    { err: expect.objectContaining({ message: RAW_PRISMA_MESSAGE }) },
    logMessage,
  );
}

describe("POST /api/bookings answers transaction contention as a retryable 503 (#4933)", () => {
  it.each(["P2028", "P2034"] as const)(
    "confirmed create rejecting with %s -> 503 + Retry-After",
    async (code) => {
      h.createConfirmedBooking.mockRejectedValue(prismaError(code));

      const res = await POST(makeRequest());

      expect(h.createConfirmedBooking).toHaveBeenCalledTimes(1);
      await expectBusy(res, "Booking create contended; nothing was saved");
    },
  );

  it.each(["P2028", "P2034"] as const)(
    "draft create rejecting with %s -> 503 + Retry-After",
    async (code) => {
      h.createDraftBooking.mockRejectedValue(prismaError(code));

      const res = await POST(makeRequest({ draft: true }));

      expect(h.createDraftBooking).toHaveBeenCalledTimes(1);
      await expectBusy(res, "Draft booking create contended; nothing was saved");
    },
  );

  it.each(["P2028", "P2034"] as const)(
    "waitlisted create rejecting with %s -> 503 + Retry-After",
    async (code) => {
      h.createConfirmedBooking.mockResolvedValue({
        type: "capacityExceeded",
        fullNights: ["2026-07-31"],
      });
      h.createWaitlistedBooking.mockRejectedValue(prismaError(code));

      const res = await POST(makeRequest({ waitlist: true }));

      expect(h.createWaitlistedBooking).toHaveBeenCalledTimes(1);
      await expectBusy(res, "Waitlisted booking create contended; nothing was saved");
    },
  );

  it("a non-contention error on the confirmed path answers 500, which may follow the commit", async () => {
    h.createConfirmedBooking.mockRejectedValue(prismaError("P2002"));

    const res = await POST(makeRequest());

    expect(res.status).toBe(500);
    expect(res.headers.get("Retry-After")).toBeNull();
    expect(await res.json()).toEqual({ error: "Failed to create booking" });
  });

  it("a non-contention error on the draft path answers 500, which may follow the commit", async () => {
    h.createDraftBooking.mockRejectedValue(prismaError("P2002"));

    const res = await POST(makeRequest({ draft: true }));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to create draft booking" });
  });
});

/*
  ALP-1101: a guest-night no season prices rolled back or never began a write,
  so it is a refusal in the reader's own terms. As a 500 it told the member the
  booking may have been made. Nothing saved, on each path, is proved on a real
  database by `booking-create-same-press.realdb.test.ts`, cases (u).
*/
describe("POST /api/bookings refuses a night with no nightly rate (ALP-1101)", () => {
  const missingRate = () => new MissingNightlyRateError("ADULT", "rate-type-internal-id", new Date("2026-07-31T00:00:00.000Z"));
  const readers = [
    { reader: "a member", forMember: false, error: MISSING_NIGHTLY_RATE_MESSAGE },
    { reader: "an officer", forMember: true, error: missingNightlyRateOfficerMessage() },
  ];
  const paths = [
    { path: "confirmed", body: {}, log: "Booking create refused: no nightly rate; nothing was saved" },
    { path: "draft", body: { draft: true }, log: "Draft booking create refused: no nightly rate; nothing was saved" },
    { path: "waitlisted", body: { waitlist: true }, log: "Waitlisted booking create refused: no nightly rate; nothing was saved" },
  ];

  it.each(paths.flatMap((path) => readers.map((reader) => ({ ...path, ...reader }))))(
    "$path, for $reader: 400 in their words, and the raw error in the log only",
    async ({ body, log, forMember, error }) => {
      if (!forMember) {
        h.hasAccessRole.mockReturnValue(true);
        h.hasAdminAccess.mockReturnValue(false);
        h.managementRole.mockReturnValue("USER");
        h.memberFindUnique.mockResolvedValue({ active: true, emailVerified: true });
      }
      h.createConfirmedBooking.mockRejectedValue(missingRate());
      h.createDraftBooking.mockRejectedValue(missingRate());
      h.createWaitlistedBooking.mockRejectedValue(missingRate());
      if ("waitlist" in body) {
        h.createConfirmedBooking.mockResolvedValue({ type: "capacityExceeded", fullNights: ["2026-07-31"] });
      }

      const res = await POST(makeRequest(forMember ? body : { ...body, forMemberId: undefined }));

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
      expect(h.logger.warn).toHaveBeenCalledWith({ err: expect.any(MissingNightlyRateError) }, log);
      expect(h.logger.error).not.toHaveBeenCalled();
    },
  );

  it("asks a member to go to the club, tells an officer what to check, and names no rate type", () => {
    expect(MISSING_NIGHTLY_RATE_MESSAGE).toBe(
      "This booking cannot be priced, because a guest has no nightly rate for one of the nights. Ask the club to set the rate, then try again.",
    );
    expect(missingNightlyRateOfficerMessage()).toBe(
      "This booking cannot be priced, because a guest has no nightly rate for one of the nights. Check that a season covers the dates and has a rate for every guest.",
    );
  });
});

/*
  ALP-1082: the booking is saved by the time the route tells anybody about it,
  so a notifier that cannot even start is logged and the answer stays 201 with
  the booking's id. A 500 here had the member press again and book twice.
*/
describe("POST /api/bookings answers with the saved booking when a notice fails (ALP-1082)", () => {
  const saved = { id: "booking-1", guests: [{ id: "guest-1", memberId: "target-m1" }] };
  const paths = [
    { path: "confirmed", body: {} },
    { path: "draft", body: { draft: true } },
    { path: "waitlisted", body: { waitlist: true } },
  ];
  const lost = () => {
    throw new Error("module could not be loaded");
  };

  beforeEach(() => {
    h.createConfirmedBooking.mockResolvedValue({ type: "created", booking: saved });
    h.createDraftBooking.mockResolvedValue(saved);
    h.createWaitlistedBooking.mockResolvedValue({ booking: saved, position: 1 });
  });

  async function expectSaved(body: Record<string, unknown>, logMessage: string) {
    if (body.waitlist) {
      h.createConfirmedBooking.mockResolvedValue({ type: "capacityExceeded", fullNights: ["2026-07-31"] });
    }
    const res = await POST(makeRequest(body));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ id: "booking-1" });
    expect(h.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), bookingId: "booking-1" }),
      logMessage,
    );
  }

  it.each(paths)("$path: the family notifier cannot be loaded", async ({ body }) => {
    h.familySenderLoads.mockImplementation(lost);
    await expectSaved(body, "Failed to dispatch family booking-add notifications");
  });

  it.each(paths)("$path: the member-guest notifier cannot be loaded", async ({ body }) => {
    h.consentEntries.set("target-m1", {});
    h.matchGuestRows.mockReturnValue([{ bookingGuestId: "guest-1" }]);
    h.guestSenderLoads.mockImplementation(lost);
    await expectSaved(body, "Failed to dispatch member-guest add notifications");
  });

  it.each(paths)("$path: the member-guest rows cannot be matched", async ({ body }) => {
    h.consentEntries.set("target-m1", {});
    h.matchGuestRows.mockImplementation(lost);
    await expectSaved(body, "Failed to dispatch member-guest add notifications");
  });

  it("sends an AI app the draft's id when the draft's summary cannot be read", async () => {
    h.hasAccessRole.mockReturnValue(true);
    h.hasAdminAccess.mockReturnValue(false);
    h.managementRole.mockReturnValue("USER");
    h.memberFindUnique.mockResolvedValue({ active: true, emailVerified: true });
    h.getMemberDraftSummary.mockRejectedValue(new Error("connection lost"));
    const request = makeRequest({ draft: true, forMemberId: undefined });
    request.headers.set(MCP_PRINCIPAL_HEADER, "signed");

    const res = await POST(request);

    expect(h.getMemberDraftSummary).toHaveBeenCalledWith("admin1", "booking-1");
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "booking-1" });
    expect(h.logger.error).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: "connection lost" }), bookingId: "booking-1" },
      expect.any(String),
    );
  });
});

describe("POST /api/bookings answers with the saved booking's id and status (INV-LOCKOUT-066)", () => {
  const row = (status: string) => ({
    ...OFFICER_ONLY_BOOKING_VALUES,
    id: "booking-1",
    status,
    finalPriceCents: 12_000,
    guests: [{ ...OFFICER_ONLY_BOOKING_VALUES, id: "guest-1", memberId: "target-m1" }],
  });

  it.each([
    { path: "confirmed", status: "PAYMENT_PENDING", body: {} },
    { path: "draft", status: "DRAFT", body: { draft: true } },
    { path: "waitlisted", status: "WAITLISTED", body: { waitlist: true } },
  ])("$path: carries no officer-only field", async ({ path, status, body }) => {
    h.createConfirmedBooking.mockResolvedValue(
      path === "waitlisted"
        ? { type: "capacityExceeded", fullNights: ["2026-07-31"] }
        : { type: "created", booking: row(status) },
    );
    h.createDraftBooking.mockResolvedValue(row(status));
    h.createWaitlistedBooking.mockResolvedValue({ booking: row(status), position: 1 });

    const res = await POST(makeRequest(body));

    expect(res.status).toBe(201);
    const reply = await res.json();
    expect(reply).toEqual({ id: "booking-1", status });
    expectNoOfficerOnlyFields(reply);
  });
});
