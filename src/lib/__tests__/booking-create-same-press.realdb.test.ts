/**
 * Real-PostgreSQL proof of ALP-1093 (`INV-PAY-182`): a repeat of one press of a
 * create button returns the booking the first press made, and makes nothing.
 *
 * The party is the one no older rule caught: people with no member record, so
 * the member-night guard has nobody to match and a second press used to make a
 * second booking. Two non-member adults, Friday and Saturday, $60 a night each:
 * $240, two days ahead, so inside the hold window: payable at once. An unpaid
 * booking holds no beds (`docs/CAPACITY_MODEL.md`), so most cases count the
 * guests booked on each night, and the paid ones count the beds held.
 *
 * EVERY CALL IS THE REAL ROUTE, `POST /api/bookings` (and the real card step for
 * its case), on real rates, seasons and settings. The session is the harness's
 * `@/lib/auth` double and Stripe its `@/lib/stripe` double. The email senders are
 * counted, not run. A "lost reply" is a press whose answer the case ignores: the
 * server cannot tell the two apart.
 *
 * Ordinary Vitest runs skip the file. It runs in CI's `realdb-all` job on the
 * guarded, disposable loopback PostgreSQL (#1881), and cleans its own
 * `race-1093-` rows after every case.
 */
import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { MISSING_NIGHTLY_RATE_MESSAGE } from "@/lib/policies/missing-nightly-rate";

import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, RACE_TRANSACTION_BUDGET, untilBlockedBy, untilBlockedChain } from "./support/race-lock-waits";
import { createRaceMember, expectFulfilled, isDeadlock, previewMerge } from "./support/member-merge-race";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";
import { randomTestTag } from "./support/random-test-tag";

/** The one shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1093-";
const MEMBER = `${PREFIX}member`;
const OTHER_MEMBER = `${PREFIX}other`;
const OFFICER = `${PREFIX}officer`;
const MEMBERS = [MEMBER, OTHER_MEMBER, OFFICER];
const LODGE = `${PREFIX}lodge`;
const OTHER_LODGE = `${PREFIX}lodge-2`;
const LODGES = [LODGE, OTHER_LODGE];
const CAPACITY = 6;
const PROMO_CODE = "RACE1093ONEUSE";
/** The stored digest is keyed with the server's secret; this one is a throwaway for a throwaway database. */
const TEMP_AUTH_SECRET = "made-up-secret-for-the-race-database";
/** A merge's journal event is keyed by its members and outlives them, so every run merges a fresh pair. */
const MERGE_MEMBERS = `${PREFIX}merge-${randomTestTag()}-`;

/** Friday 3 and Saturday 4 July 2026; today is frozen at Wednesday 1 July. */
const SOON = { checkIn: "2026-07-03", checkOut: "2026-07-05" };
/** Beyond the seven-day hold window, where a mixed party splits. */
const LATER = { checkIn: "2026-08-07", checkOut: "2026-08-09" };
const FULL_PRICE = 24_000;

const ALPHA = { firstName: "Alpha", lastName: "Visitor", ageTier: "ADULT", isMember: false };
const BRAVO = { firstName: "Bravo", lastName: "Visitor", ageTier: "ADULT", isMember: false };
const CHARLIE = { firstName: "Charlie", lastName: "Visitor", ageTier: "ADULT", isMember: false };
const THE_MEMBER = { firstName: "Race", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: MEMBER };

/** What a member must have filled in before they can be on a booking (case (r)). */
const COMPLETE_PROFILE = {
  phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100", dateOfBirth: new Date("1980-01-01T00:00:00.000Z"),
  streetAddressLine1: "1 Test Road", streetCity: "Ohakune", streetRegion: "Manawatu-Whanganui", streetPostalCode: "4625", streetCountry: "New Zealand",
  postalAddressLine1: "1 Test Road", postalCity: "Ohakune", postalRegion: "Manawatu-Whanganui", postalPostalCode: "4625", postalCountry: "New Zealand",
  onboardingConfirmedAt: new Date("2026-06-01T00:00:00.000Z"), profileCompletedAt: new Date("2026-06-01T00:00:00.000Z"),
  detailsConfirmedAt: new Date("2026-06-01T00:00:00.000Z"),
};

type Reply = { status: number; body: Record<string, unknown> & { id?: string; code?: string; error?: string; replay?: unknown } };

let prisma: PrismaClient;
let bookingsRoute: typeof import("@/app/api/bookings/route");
let bookingRoute: typeof import("@/app/api/bookings/[id]/route");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let bookingCreate: typeof import("@/lib/booking-create");
let lodgeLock: typeof import("@/lib/lodge-capacity-lock");
let notices: typeof import("@/lib/booking-create-notices");
let capacity: typeof import("@/lib/capacity");
let amountOwed: typeof import("@/lib/booking-amount-owed");
let logger: (typeof import("@/lib/logger"))["default"];
let logErrors: MockInstance;
let senders: Record<"adminAlert" | "confirmed" | "pending" | "waitlist", MockInstance>;
let addressCount = 0;
/** Each case presses from its own network address, so no case spends another's 20 an hour. */
let address = "";

/** What the page sends for the $240 party, less whatever a case changes. */
function ask(key: string | null, changes: Record<string, unknown> = {}, shown: Record<string, unknown> = {}) {
  return {
    ...SOON,
    lodgeId: LODGE,
    guests: [ALPHA, BRAVO],
    ...changes,
    ...(key ? { attempt: { key, quotedPriceCents: FULL_PRICE, useCredit: false, ...shown } } : {}),
  };
}

/** One press, on the real route. */
async function press(body: Record<string, unknown>, as = MEMBER, isOfficer = as === OFFICER): Promise<Reply> {
  signIn(as, isOfficer);
  const response = await bookingsRoute.POST(
    new NextRequest("http://localhost/api/bookings", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", "x-forwarded-for": address },
    }),
  );
  return { status: response.status, body: (await response.json()) as Reply["body"] };
}

function signIn(id: string, isOfficer: boolean) {
  raceSession.current = {
    user: isOfficer
      ? { id, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true }
      : { id, role: "MEMBER", accessRoles: [{ role: "USER" }], canLogin: true },
  };
}

/** Presses that are all inside their create transaction, queued behind `hold` in the order given, before any may go on. */
async function pressAtOnce(hold: (tx: Prisma.TransactionClient) => Promise<unknown>, presses: Array<() => Promise<Reply>>): Promise<Reply[]> {
  const running: Promise<Reply>[] = [];
  await prisma.$transaction(
    async (tx) => {
      await hold(tx);
      const holder = await backendPid(tx);
      let queued: number[] = [];
      for (const go of presses) {
        running.push(go());
        queued = await untilBlockedBy(prisma, [holder, ...queued], running.length);
      }
    },
    { maxWait: 30_000, timeout: 60_000 },
  );
  return Promise.all(running);
}

const holdLock1 = (tx: Prisma.TransactionClient) => tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
const holdLodge = (tx: Prisma.TransactionClient) => lodgeLock.acquireLodgeCapacityLock(tx, LODGE);

/** Everything this suite's lodges hold: what each case is judged on. */
async function world() {
  const bookings = await prisma.booking.findMany({
    where: { lodgeId: { in: LODGES } },
    include: { payment: { select: { changeFeeCents: true } } },
    orderBy: { createdAt: "asc" },
  });
  const owed = await Promise.all(bookings.map(async (booking) => (await amountOwed.readBookingAmountOwed(booking)).dueCents));
  return {
    bookings: bookings.length,
    guestsPerNight: await guestsPerNight(),
    owedCents: owed.reduce((sum, cents) => sum + cents, 0),
    alerts: senders.adminAlert.mock.calls.length,
    memberEmails: senders.confirmed.mock.calls.length + senders.pending.mock.calls.length + senders.waitlist.mock.calls.length,
  };
}

/** The guests booked on each SOON night at the main lodge, whether or not they hold a bed yet. */
async function guestsPerNight(): Promise<number[]> {
  return Promise.all(
    [SOON.checkIn, "2026-07-04"].map((night) =>
      prisma.bookingGuestNight.count({ where: { stayDate: new Date(`${night}T00:00:00.000Z`), bookingGuest: { booking: { lodgeId: LODGE } } } })),
  );
}

async function bedsPerNight(stay: typeof SOON, lodgeId = LODGE): Promise<number[]> {
  const { nightDetails } = await capacity.checkCapacityForGuestRanges(lodgeId, new Date(`${stay.checkIn}T00:00:00.000Z`), new Date(`${stay.checkOut}T00:00:00.000Z`), []);
  return nightDetails.map((night) => night.occupiedBeds);
}

const ONE_BOOKING = { bookings: 1, guestsPerNight: [2, 2], owedCents: FULL_PRICE, alerts: 1, memberEmails: 0 };

/** The first press made the booking and the second was given that same booking. */
function expectReplayed(first: Reply, second: Reply, replay: { amountOwedCents: number; hasGroup: boolean } = { amountOwedCents: FULL_PRICE, hasGroup: false }) {
  expect(first, JSON.stringify(first.body)).toMatchObject({ status: 201 });
  // Exactly this: the row can carry officer-only columns by the time a repeat asks.
  expect(second, JSON.stringify(second.body)).toEqual({ status: 200, body: { id: first.body.id, status: first.body.status, replay } });
}

/** Both orders of two presses at once: one made the booking, the other was given it. */
function expectOneMadeOneReplayed(replies: Reply[], replay?: { amountOwedCents: number; hasGroup: boolean }) {
  const [made, repeated] = [...replies].sort((a, b) => b.status - a.status);
  expectReplayed(made!, repeated!, replay);
}

async function setModules(data: Prisma.ClubModuleSettingsUpdateInput) {
  await prisma.clubModuleSettings.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...(data as object) }, select: { id: true } });
}

async function grantCredit(cents: number) {
  await prisma.memberCredit.create({ data: { memberId: MEMBER, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "ALP-1093 proof" } });
}

/** Fills the lodge for the SOON nights, leaving `free` beds. */
async function fillLodge(free: number): Promise<string> {
  const id = `${PREFIX}filler-${randomUUID()}`;
  const [checkIn, checkOut] = [new Date(`${SOON.checkIn}T00:00:00.000Z`), new Date(`${SOON.checkOut}T00:00:00.000Z`)];
  await prisma.booking.create({
    data: {
      id, memberId: OTHER_MEMBER, lodgeId: LODGE, checkIn, checkOut, status: "CONFIRMED", totalPriceCents: 0, finalPriceCents: 0,
      guests: {
        create: Array.from({ length: CAPACITY - free }, (_, index) => ({
          firstName: `Filler ${index}`, lastName: "Guest", ageTier: "ADULT" as const, isMember: false, stayStart: checkIn, stayEnd: checkOut, priceCents: 0,
          nights: { create: [checkIn, new Date(checkIn.getTime() + 86_400_000)].map((stayDate) => ({ stayDate, priceCents: 0, priceSource: "SOLD" as const })) },
        })),
      },
    },
  });
  return id;
}

/** The club has not priced non-members at the main lodge. Call what it returns to set the rates again. */
async function removeNonMemberRates(): Promise<() => Promise<unknown>> {
  const where = { seasonId: `${LODGE}-season`, membershipType: { key: "NON_MEMBER" } };
  const rates = await prisma.membershipTypeSeasonRate.findMany({ where });
  expect(rates.length).toBeGreaterThan(0);
  await prisma.membershipTypeSeasonRate.deleteMany({ where });
  return () => prisma.membershipTypeSeasonRate.createMany({ data: rates });
}

/** No booking beyond the `before` already there, no record of the press, and nobody told. */
async function expectNothingSaved(before: number) {
  expect(await world()).toMatchObject({ bookings: before, alerts: 0, memberEmails: 0 });
  expect(await prisma.bookingCreateRequest.count({ where: { requestedById: MEMBER } })).toBe(0);
}

async function deleteBookings(where: Prisma.BookingWhereInput) {
  const rows = await prisma.booking.findMany({ where, select: { id: true, payment: { select: { id: true } } } });
  const ids = rows.map((row) => row.id);
  const paymentIds = rows.flatMap((row) => (row.payment ? [row.payment.id] : []));
  const ofBooking = { bookingId: { in: ids } };
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...ids, ...paymentIds] } } });
  await prisma.bedAllocation.deleteMany({ where: ofBooking });
  await prisma.groupBooking.deleteMany({ where: { organiserBookingId: { in: ids } } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: ofBooking });
  await prisma.bookingModification.deleteMany({ where: ofBooking });
  await prisma.bookingEvent.deleteMany({ where: ofBooking });
  await prisma.auditLog.deleteMany({ where: { targetId: { in: ids } } });
  await prisma.payment.updateMany({ where: { id: { in: paymentIds } }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: paymentIds } } });
  await prisma.payment.deleteMany({ where: ofBooking });
  await prisma.booking.deleteMany({ where: { id: { in: ids }, parentBookingId: { not: null } } });
  await prisma.booking.deleteMany({ where: { id: { in: ids } } });
}

/** Everything a case made, leaving the fixtures. */
async function cleanCase() {
  await deleteBookings({ lodgeId: { in: LODGES } });
  await prisma.bookingCreateRequest.deleteMany({ where: { requestedById: { in: MEMBERS } } });
  await prisma.memberCredit.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.promoCode.deleteMany({ where: { code: PROMO_CODE } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.rateLimitCounter.deleteMany({ where: { id: { startsWith: "booking-create:198.51.100." } } });
}

async function cleanFixtures() {
  await cleanCase();
  await prisma.season.deleteMany({ where: { lodgeId: { in: LODGES } } });
  await prisma.lodgeSettings.deleteMany({ where: { lodgeId: { in: LODGES } } });
  await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: { in: MEMBERS } }, { subjectMemberId: { in: MEMBERS } }] } });
  await prisma.member.deleteMany({ where: { id: { in: MEMBERS } } });
  await prisma.lodge.deleteMany({ where: { id: { in: LODGES } } });
}

async function seedFixtures() {
  const typeId = async (key: string) => (await prisma.membershipType.findUniqueOrThrow({ where: { key } })).id;
  const [full, nonMember] = [await typeId("FULL"), await typeId("NON_MEMBER")];
  for (const id of MEMBERS) {
    await prisma.member.create({
      data: {
        id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: id === OTHER_MEMBER ? "Bo" : "Race", lastName: id === OTHER_MEMBER ? "Other" : "Member",
        ageTier: "ADULT", emailVerified: true, canLogin: true, xeroContactId: `${id}-contact`, ...COMPLETE_PROFILE, detailsConfirmedByMemberId: id, ...(id === OFFICER ? { role: "ADMIN" as const, accessRoles: { create: { role: "ADMIN" as const } } } : {}),
      },
    });
    await prisma.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: 2026, membershipTypeId: full } });
    await prisma.memberSubscription.create({ data: { memberId: id, seasonYear: 2026, status: "PAID", paidAt: new Date("2026-06-01T00:00:00.000Z") } });
  }
  for (const id of LODGES) {
    await prisma.lodge.create({ data: { id, name: `Lodge ${id}`, slug: id } });
    await prisma.lodgeSettings.create({ data: { id, lodgeId: id, capacity: CAPACITY } });
    await prisma.season.create({
      data: {
        id: `${id}-season`, name: "Race 1093 season", lodgeId: id, type: "WINTER", active: true,
        startDate: new Date("2026-06-01T00:00:00.000Z"), endDate: new Date("2026-09-30T00:00:00.000Z"),
        membershipTypeRates: {
          create: [[full, 4_000] as const, [nonMember, 6_000] as const].flatMap(([membershipTypeId, pricePerNightCents]) =>
            (["ADULT", null] as const).map((ageTier) => ({ membershipTypeId, ageTier, pricePerNightCents }))),
        },
      },
    });
  }
}

(RUN ? describe : describe.skip)("a repeat of one press makes one booking — real PostgreSQL (ALP-1093)", { timeout: 180_000 }, () => {
  let savedAuthSecret: string | undefined;
  let savedModules: Pick<Prisma.ClubModuleSettingsUpdateInput, "waitlist" | "internetBankingPayments" | "xeroIntegration"> | null;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Booking create, same press");
    process.env.DATABASE_URL = RACE_DB_URL;
    savedAuthSecret = process.env.AUTH_SECRET;
    process.env.AUTH_SECRET = TEMP_AUTH_SECRET;
    ({ prisma } = await import("@/lib/prisma"));
    bookingsRoute = await import("@/app/api/bookings/route");
    bookingRoute = await import("@/app/api/bookings/[id]/route");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    bookingCreate = await import("@/lib/booking-create");
    lodgeLock = await import("@/lib/lodge-capacity-lock");
    notices = await import("@/lib/booking-create-notices");
    capacity = await import("@/lib/capacity");
    amountOwed = await import("@/lib/booking-amount-owed");
    logger = (await import("@/lib/logger")).default;
    savedModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { waitlist: true, internetBankingPayments: true, xeroIntegration: true } });
    await cleanFixtures();
    await seedFixtures();
  }, 120_000);

  beforeEach(async () => {
    addressCount += 1;
    address = `198.51.100.${addressCount}`;
    const email = await import("@/lib/email");
    senders = {
      adminAlert: vi.spyOn(email, "sendAdminNewBookingAlert").mockResolvedValue(undefined as never),
      confirmed: vi.spyOn(email, "sendBookingConfirmedEmail").mockResolvedValue(undefined as never),
      pending: vi.spyOn(email, "sendBookingPendingEmail").mockResolvedValue(undefined as never),
      waitlist: vi.spyOn(email, "sendWaitlistConfirmationEmail").mockResolvedValue(undefined as never),
    };
    logErrors = vi.spyOn(logger, "error");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.AUTH_SECRET = TEMP_AUTH_SECRET;
    resetStripeRaceHooks();
    raceSession.current = null;
    if (!prisma) return;
    await cleanCase();
    if (savedModules) await setModules(savedModules);
  }, 60_000);

  afterAll(async () => {
    if (savedAuthSecret === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = savedAuthSecret;
    if (prisma) await cleanFixtures();
  }, 60_000);

  describe("the $240 party of non-members", () => {
    it("(a) the same press twice in a row: one booking, and the second reply is the first booking", async () => {
      const body = ask(randomUUID());
      expectReplayed(await press(body), await press(body));
      expect(await world()).toEqual(ONE_BOOKING);
    });

    it("(b) the same press twice at once, both queued behind the lock: one booking, and the loser stops at the lock, not at a fault", async () => {
      const body = ask(randomUUID());
      expectOneMadeOneReplayed(await pressAtOnce(holdLock1, [() => press(body), () => press(body)]));
      expect(await world()).toEqual(ONE_BOOKING);
      // Look 2: the loser never reaches the insert, so no unique-index refusal is logged.
      expect(logErrors).not.toHaveBeenCalled();
    });

    it("(c) the first press commits and then fails: it answers with the booking it made, and so does the repeat", async () => {
      const body = ask(randomUUID());
      const alert = notices.alertAdminsOfNewBooking;
      vi.spyOn(notices, "alertAdminsOfNewBooking").mockImplementationOnce((...args) => {
        alert(...args);
        throw new Error("the process failed after the commit");
      });
      const first = await press(body);
      expect(first).toMatchObject({ status: 200, body: { replay: { amountOwedCents: FULL_PRICE, hasGroup: false } } });
      expect(await press(body)).toMatchObject({ status: 200, body: { id: first.body.id } });
      expect(await world()).toEqual(ONE_BOOKING);
    });

    it("(d) two different presses still make two bookings", async () => {
      expect((await press(ask(randomUUID()))).status).toBe(201);
      expect((await press(ask(randomUUID()))).status).toBe(201);
      expect(await world()).toEqual({ bookings: 2, guestsPerNight: [4, 4], owedCents: 48_000, alerts: 2, memberEmails: 0 });
    });

    it("(e) another member sending the same key gets their own booking, never the first one", async () => {
      const body = ask(randomUUID());
      const first = await press(body);
      const other = await press(body, OTHER_MEMBER);
      expect(other.status).toBe(201);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: other.body.id } })).toMatchObject({ memberId: OTHER_MEMBER });
      expect(other.body.id).not.toBe(first.body.id);
      expect((await world()).bookings).toBe(2);
    });

    it("(f) a page that sends no key books as it always did", async () => {
      expect((await press(ask(null))).status).toBe(201);
      expect((await press(ask(null))).status).toBe(201);
      expect((await world()).bookings).toBe(2);
    });

    it("(d, officer) an officer's repeat for a member is answered with the member's booking", async () => {
      const body = ask(randomUUID(), { forMemberId: MEMBER });
      expectReplayed(await press(body, OFFICER), await press(body, OFFICER));
      expect(await world()).toEqual(ONE_BOOKING);
      expect(await prisma.bookingCreateRequest.count({ where: { requestedById: OFFICER } })).toBe(1);
    });
  });

  it("carries nothing an officer has recorded on the booking since the first press", async () => {
    const body = ask(randomUUID());
    const first = await press(body);
    const at = new Date("2026-07-01T00:00:00.000Z");
    await prisma.booking.update({
      where: { id: first.body.id },
      data: {
        adminReviewNotes: "For officers only", adminReviewedById: OFFICER, adminReviewedAt: at,
        adultMemberHostingReviewReason: "For officers only", adultMemberHostingReviewedById: OFFICER, adultMemberHostingReviewedAt: at,
        capacityOverriddenAt: at, capacityOverriddenByMemberId: OFFICER, noEmails: true, noEmailsAt: at, noEmailsByMemberId: OFFICER,
      },
    });
    const second = await press(body);
    expect(second.status).toBe(200);
    expect(Object.keys(second.body).sort()).toEqual(["id", "replay", "status"]);
    expect(Object.keys(second.body.replay as object).sort()).toEqual(["amountOwedCents", "hasGroup"]);
  });

  it("after the server's secret changes, refuses an older press as different and books nothing", async () => {
    const body = ask(randomUUID());
    const first = await press(body);
    process.env.AUTH_SECRET = `${TEMP_AUTH_SECRET}-changed`;
    expect(await press(body)).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_DIFFERENT", bookingId: first.body.id } });
    expect(await world()).toEqual(ONE_BOOKING);
  });

  it("two members holding one key merge: the survivor keeps their own press, and the other's remaining presses move", async () => {
    const [master, loser] = [`${MERGE_MEMBERS}master`, `${MERGE_MEMBERS}loser`];
    const [shared, own] = [randomUUID(), randomUUID()];
    await createRaceMember(prisma, master);
    await createRaceMember(prisma, loser);
    try {
      const row = (requestedById: string, requestKey: string) => ({ requestedById, requestKey, fingerprint: `${requestedById}-digest` });
      await prisma.bookingCreateRequest.createMany({ data: [row(master, shared), row(loser, shared), row(loser, own)] });
      const merge = await previewMerge(master, loser, OFFICER);
      const [merged] = await Promise.allSettled([merge()]);
      expectFulfilled(merged!);
      const kept = await prisma.bookingCreateRequest.findMany({ where: { requestKey: { in: [shared, own] } }, select: { requestedById: true, requestKey: true, fingerprint: true } });
      expect(kept).toHaveLength(2);
      expect(kept).toEqual(expect.arrayContaining([row(master, shared), { ...row(loser, own), requestedById: master }]));
    } finally {
      const members = { startsWith: MERGE_MEMBERS };
      await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: members }, { subjectMemberId: members }, { targetId: members }] } });
      await prisma.member.deleteMany({ where: { id: members } });
    }
  });

  it("MUTATION: merging an officer's duplicate account while a draft it saved is being deleted: no deadlock, and both commit", async () => {
    const [master, loser] = [`${MERGE_MEMBERS}race-master`, `${MERGE_MEMBERS}race-loser`];
    const draftId = `${MERGE_MEMBERS}draft`;
    await createRaceMember(prisma, master);
    await createRaceMember(prisma, loser);
    try {
      await prisma.booking.create({
        data: {
          id: draftId, memberId: MEMBER, createdById: loser, lodgeId: LODGE, status: "DRAFT", totalPriceCents: 0, finalPriceCents: 0,
          checkIn: new Date(`${SOON.checkIn}T00:00:00.000Z`), checkOut: new Date(`${SOON.checkOut}T00:00:00.000Z`),
        },
      });
      const requestKey = randomUUID();
      await prisma.bookingCreateRequest.create({ data: { requestedById: loser, requestKey, fingerprint: "digest", bookingId: draftId } });
      const merge = await previewMerge(master, loser, OFFICER);
      let merging: Promise<unknown> | undefined;
      // The deletion's own locks: its booking's row, then, as the key sets null, the press that made it.
      const [deleted] = await Promise.allSettled([prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "Booking" WHERE "id" = ${draftId} FOR UPDATE`;
        const pid = await backendPid(tx);
        merging = merge();
        merging.catch(() => undefined);
        await untilBlockedChain(prisma, pid);
        await tx.booking.delete({ where: { id: draftId } });
      }, RACE_TRANSACTION_BUDGET)]);
      const [merged] = await Promise.allSettled([merging]);
      for (const side of [deleted!, merged!]) {
        expect(side.status === "rejected" && isDeadlock(side.reason), side.status === "rejected" ? String(side.reason) : "").toBe(false);
        expectFulfilled(side);
      }
      expect(await prisma.bookingCreateRequest.findMany({ where: { requestKey }, select: { requestedById: true, bookingId: true } })).toEqual([{ requestedById: master, bookingId: null }]);
    } finally {
      const members = { startsWith: MERGE_MEMBERS };
      await prisma.booking.deleteMany({ where: { id: draftId } });
      await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: members }, { subjectMemberId: members }, { targetId: members }] } });
      await prisma.member.deleteMany({ where: { id: members } });
    }
  });

  describe("a first press that made nothing", () => {
    it("(g) lodge full, then beds free up: the same key books", async () => {
      const filler = await fillLodge(1);
      const body = ask(randomUUID());
      expect((await press(body)).status).toBe(409);
      expect(await prisma.bookingCreateRequest.count({ where: { requestedById: MEMBER } })).toBe(0);
      await deleteBookings({ id: filler });
      expect((await press(body)).status).toBe(201);
      expect(await world()).toEqual(ONE_BOOKING);
    });

    it("(g) a transaction that ran out of time: the 503 made nothing, and the same key books", async () => {
      const body = ask(randomUUID());
      vi.spyOn(lodgeLock, "acquireLodgeCapacityLock").mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Transaction already closed", { code: "P2028", clientVersion: "test" }),
      );
      expect(await press(body)).toMatchObject({ status: 503, body: { code: "BOOKING_CREATE_CONTENDED" } });
      expect((await press(body)).status).toBe(201);
      expect(await world()).toEqual(ONE_BOOKING);
    });

    // ALP-1101: a guest-night the season does not price. Each path throws at a
    // different point, and none of them may leave a row behind.
    it.each([
      { path: "confirm", changes: {}, before: 0, status: "PAYMENT_PENDING" },
      { path: "draft", changes: { draft: true }, before: 0, status: "DRAFT" },
      { path: "waitlist", changes: { waitlist: true }, before: 1, status: "WAITLISTED" },
    ])("(u) $path with no nightly rate: refused and nothing saved, and the same key books once the club sets it", async ({ path, changes, before, status }) => {
      if (path === "waitlist") {
        await setModules({ waitlist: true });
        await fillLodge(1);
        // The confirm that runs first prices the party too, so it is told the lodge
        // is full: the waitlist's own pricing is then what meets the missing rate.
        vi.spyOn(bookingCreate, "createConfirmedBooking").mockResolvedValue({ type: "capacityExceeded", fullNights: [] });
      }
      const body = ask(randomUUID(), changes);
      const putBack = await removeNonMemberRates();
      try {
        expect(await press(body)).toEqual({ status: 400, body: { error: MISSING_NIGHTLY_RATE_MESSAGE } });
        await expectNothingSaved(before);
      } finally {
        await putBack();
      }
      expect(await press(body)).toMatchObject({ status: 201, body: { status } });
    });

    it("(u) a split whose guest half has no nightly rate: the member's half, already written, is rolled back with it", async () => {
      const body = ask(randomUUID(), { ...LATER, guests: [THE_MEMBER, ALPHA] }, { quotedPriceCents: 20_000 });
      const deferredPortion = await import("@/lib/policies/booking-route-decisions");
      const priceGuestHalf = deferredPortion.priceDeferredNonMemberPortion;
      const writtenByThen: number[] = [];
      vi.spyOn(deferredPortion, "priceDeferredNonMemberPortion").mockImplementation(async (db, input) => {
        writtenByThen.push(await (db as Prisma.TransactionClient).booking.count({ where: { lodgeId: LODGE } }));
        return priceGuestHalf(db, input);
      });
      const putBack = await removeNonMemberRates();
      try {
        expect(await press(body)).toEqual({ status: 400, body: { error: MISSING_NIGHTLY_RATE_MESSAGE } });
        await expectNothingSaved(0);
      } finally {
        await putBack();
      }
      expect(writtenByThen).toEqual([1]);
      expect((await press(body)).status).toBe(201);
      expect(await prisma.booking.count({ where: { lodgeId: LODGE } })).toBe(2);
    });

    it("(h) the last two beds, the same press twice at once: nobody is told the lodge is full", async () => {
      const filler = await fillLodge(2);
      // Paid by credit, so the booking takes the beds the moment it commits.
      await grantCredit(FULL_PRICE);
      const body = ask(randomUUID(), { applyCreditCents: FULL_PRICE }, { useCredit: true });
      expectOneMadeOneReplayed(await pressAtOnce(holdLock1, [() => press(body), () => press(body)]), { amountOwedCents: 0, hasGroup: false });
      expect(await bedsPerNight(SOON)).toEqual([CAPACITY, CAPACITY]);
      expect(await prisma.booking.count({ where: { lodgeId: LODGE, id: { not: filler } } })).toBe(1);
    });

    it("(h) the last two beds went to the first press while a changed second one was refused: told of that booking, never given it as its own", async () => {
      await fillLodge(2);
      const key = randomUUID();
      const three = ask(key, { guests: [ALPHA, BRAVO, CHARLIE] });
      // The first press commits after the second's own looks, and before its refusal leaves.
      const create = bookingCreate.createConfirmedBooking;
      let first: Reply | undefined;
      vi.spyOn(bookingCreate, "createConfirmedBooking").mockImplementationOnce(async (input) => {
        const outcome = await create(input);
        first = await press(ask(key));
        return outcome;
      });
      const second = await press(three);
      expect(first?.status).toBe(201);
      expect(second).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_DIFFERENT", bookingId: first?.body.id } });
      expect(second.body.replay).toBeUndefined();
    });

    it("the unique index is the last guard: a press that could not see the first one's uncommitted row is still given its booking", async () => {
      const key = randomUUID();
      const first = await press(ask(key));
      const row = await prisma.bookingCreateRequest.findFirstOrThrow({ where: { requestKey: key } });
      await prisma.bookingCreateRequest.delete({ where: { id: row.id } });
      const [second] = await pressAtOnce(
        (tx) => tx.bookingCreateRequest.create({ data: row }),
        [() => press(ask(key))],
      );
      expectReplayed(first, second!);
      expect((await world()).bookings).toBe(1);
    });
  });

  describe("payment, credit, waitlist and drafts", () => {
    it("(i) Internet Banking: one payment, one queued invoice, $240 once", async () => {
      await setModules({ internetBankingPayments: true, xeroIntegration: true });
      const body = ask(randomUUID(), { paymentMethod: "internet_banking" });
      const first = await press(body);
      expectReplayed(first, await press(body));
      const payments = await prisma.payment.findMany({ where: { bookingId: first.body.id }, select: { id: true, source: true, amountCents: true } });
      expect(payments).toEqual([{ id: expect.any(String), source: "INTERNET_BANKING", amountCents: FULL_PRICE }]);
      expect(await prisma.xeroSyncOperation.count({ where: { localId: payments[0]!.id, entityType: "INVOICE" } })).toBe(1);
      expect((await world()).owedCents).toBe(FULL_PRICE);
    });

    it("(j) $240 of credit: used once, nothing owed, one confirmation", async () => {
      await grantCredit(FULL_PRICE);
      const key = randomUUID();
      const first = await press(ask(key, { applyCreditCents: FULL_PRICE }, { useCredit: true }));
      // The page re-quotes with the credit gone, so its repeat asks for none.
      const second = await press(ask(key, { applyCreditCents: 0 }, { useCredit: true }));
      expectReplayed(first, second, { amountOwedCents: 0, hasGroup: false });
      expect(first.body.status).toBe("PAID");
      const { _sum } = await prisma.memberCredit.aggregate({ where: { memberId: MEMBER }, _sum: { amountCents: true } });
      expect(_sum.amountCents).toBe(0);
      expect(await world()).toMatchObject({ bookings: 1, owedCents: 0, memberEmails: 1, alerts: 1 });
      expect(await bedsPerNight(SOON)).toEqual([2, 2]);
    });

    it("(k) $100 of credit: the repeat says $140 is owed", async () => {
      await grantCredit(10_000);
      const body = ask(randomUUID(), { applyCreditCents: 10_000 }, { useCredit: true });
      expectReplayed(await press(body), await press(body), { amountOwedCents: 14_000, hasGroup: false });
      expect(await prisma.memberCredit.count({ where: { memberId: MEMBER, amountCents: -10_000 } })).toBe(1);
    });

    it("(l) the waitlist twice in a row: one place, one email", async () => {
      await setModules({ waitlist: true });
      const filler = await fillLodge(1);
      const body = ask(randomUUID(), { waitlist: true });
      const first = await press(body);
      expect(first.body.status).toBe("WAITLISTED");
      expectReplayed(first, await press(body), { amountOwedCents: 0, hasGroup: false });
      expect(await prisma.booking.count({ where: { lodgeId: LODGE, id: { not: filler } } })).toBe(1);
      expect(await bedsPerNight(SOON)).toEqual([5, 5]);
      expect(senders.waitlist).toHaveBeenCalledTimes(1);
      expect(senders.adminAlert).toHaveBeenCalledTimes(1);
    });

    it("(l) the waitlist twice at once, both at the waitlist's own lock: one place, one email", async () => {
      await setModules({ waitlist: true });
      const filler = await fillLodge(1);
      const body = ask(randomUUID(), { waitlist: true });
      // Both have been told the lodge is full, and meet at the waitlist's lock.
      vi.spyOn(bookingCreate, "createConfirmedBooking").mockResolvedValue({ type: "capacityExceeded", fullNights: [] });
      expectOneMadeOneReplayed(
        await pressAtOnce(holdLodge, [() => press(body), () => press(body)]),
        { amountOwedCents: 0, hasGroup: false },
      );
      expect(await prisma.booking.count({ where: { lodgeId: LODGE, id: { not: filler } } })).toBe(1);
      expect(senders.waitlist).toHaveBeenCalledTimes(1);
      expect(logErrors).not.toHaveBeenCalled();
    });

    it("(m) a draft, in a row and at once: one draft, no beds, nothing owed, no email", async () => {
      const body = ask(randomUUID(), { draft: true });
      const [first, second] = await pressAtOnce(holdLock1, [() => press(body), () => press(body)]);
      expectOneMadeOneReplayed([first!, second!], { amountOwedCents: 0, hasGroup: false });
      expect(logErrors).not.toHaveBeenCalled();
      expect(await press(body)).toMatchObject({ status: 200, body: { id: first!.body.id, status: "DRAFT" } });
      expect(await world()).toMatchObject({ bookings: 1, alerts: 0, memberEmails: 0 });
      expect(await bedsPerNight(SOON)).toEqual([0, 0]);
    });
  });

  it("a confirm at one lodge and a waitlist press at another, one key and one shared code: one booking, and neither waits on the other for ever", async () => {
    await setModules({ waitlist: true });
    const code = await prisma.promoCode.create({ data: { code: PROMO_CODE, type: "FIXED_AMOUNT", valueCents: 2_000 } });
    const key = randomUUID();
    const promo = { promoCode: PROMO_CODE };
    const confirm = ask(key, promo, { quotedPriceCents: 20_000 });
    const waitlist = ask(key, { ...promo, lodgeId: OTHER_LODGE, waitlist: true }, { quotedPriceCents: 20_000 });
    // The other lodge is full, so its press goes to the waitlist's own transaction.
    const create = bookingCreate.createConfirmedBooking;
    vi.spyOn(bookingCreate, "createConfirmedBooking").mockImplementation((input) =>
      input.lodgeId === OTHER_LODGE ? Promise.resolve({ type: "capacityExceeded" as const, fullNights: [] }) : create(input));

    // The confirm queues for the code first. The waitlist press then writes its
    // booking and queues behind it.
    const [first, second] = await pressAtOnce(
      (tx) => tx.$executeRaw`SELECT 1 FROM "PromoCode" WHERE "id" = ${code.id} FOR UPDATE`,
      [() => press(confirm), () => press(waitlist)],
    );
    expect(first!.status, JSON.stringify(first!.body)).toBe(201);
    expect(second).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_DIFFERENT", bookingId: first!.body.id } });
    expect(await prisma.booking.count({ where: { lodgeId: { in: LODGES } } })).toBe(1);
    expect(await prisma.promoRedemption.count({ where: { promoCodeId: code.id } })).toBe(1);
    // The waitlist press stopped at the unique pair, not at a deadlock.
    expect(logErrors.mock.calls.map(([fields]) => (fields as { err?: { code?: string } }).err?.code)).toEqual(["P2002"]);
  });

  describe("the same key for something else", () => {
    it.each([
      ["a third guest", { guests: [ALPHA, BRAVO, CHARLIE] }, {}],
      ["other dates", { checkIn: "2026-07-10", checkOut: "2026-07-12" }, {}],
      ["another lodge", { lodgeId: OTHER_LODGE }, {}],
      ["another price on the page", {}, { quotedPriceCents: 20_000 }],
    ])("(n) %s: refused with the first booking, and nothing new", async (_what, changes, shown) => {
      const key = randomUUID();
      const first = await press(ask(key));
      const second = await press(ask(key, changes, shown));
      expect(second).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_DIFFERENT", bookingId: first.body.id } });
      // No name: a member's own press is never told whose booking it is.
      expect(second.body.error).toContain("An earlier press on this page already made a booking for");
      expect(second.body.error).toContain("Nothing new was booked.");
      expect(await world()).toEqual(ONE_BOOKING);
    });

    it("names the first booking's member to the officer who booked it for them, and not once they are no longer an officer", async () => {
      const key = randomUUID();
      const first = await press(ask(key, { forMemberId: MEMBER }), OFFICER);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      // The reply was lost, and the officer picks somebody else on the same page.
      const second = await press(ask(key, { forMemberId: OTHER_MEMBER }), OFFICER);
      expect(second).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_DIFFERENT", bookingId: first.body.id } });
      expect(second.body.error).toContain("already made a booking in Race Member's name for");
      expect(second.body.error).not.toContain("Bo Other");
      // Once they are no longer an officer, their own key names nobody.
      const asMember = await press(ask(key), OFFICER, false);
      expect(asMember.body.code, JSON.stringify(asMember.body)).toBe("BOOKING_ATTEMPT_DIFFERENT");
      expect(asMember.body.error).toContain("already made a booking for");
      expect(await world()).toEqual(ONE_BOOKING);
    });

    it("names the member to the officer, never to a member, when the booking has since been changed, cancelled or removed", async () => {
      const key = randomUUID();
      const first = await press(ask(key, { forMemberId: MEMBER }), OFFICER);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      const id = first.body.id!;
      const at = new Date("2026-07-01T00:00:00.000Z");
      await prisma.bookingModification.create({ data: { bookingId: id, memberId: OFFICER, modificationType: "GUEST_ADD", previousData: {}, newData: {} } });
      for (const [how, data] of [["changed", {}], ["cancelled", { status: "CANCELLED" }], ["removed", { deletedAt: at }]] as const) {
        await prisma.booking.update({ where: { id }, data });
        // The officer picks somebody else on the same page: the name must be the first booking's.
        const officer = await press(ask(key, { forMemberId: OTHER_MEMBER }), OFFICER);
        expect(officer).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_ENDED", bookingId: how === "removed" ? null : id } });
        expect(officer.body.error).toContain(`but what it made in Race Member's name has since been ${how}.`);
        expect(officer.body.error).not.toContain("Bo Other");
        const asMember = await press(ask(key), OFFICER, false);
        expect(asMember.body.code, JSON.stringify(asMember.body)).toBe("BOOKING_ATTEMPT_ENDED");
        expect(asMember.body.error).toContain(`but what it made has since been ${how}.`);
      }
      // The row is gone altogether: there is nobody left to name.
      await deleteBookings({ id });
      const gone = await press(ask(key, { forMemberId: OTHER_MEMBER }), OFFICER);
      expect(gone).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_ENDED", bookingId: null } });
      expect(gone.body.error).toContain("but what it made has since been removed.");
    });

    it("(o) after a cancellation, an edit or a deleted draft: refused as ended, and a new key books", async () => {
      const cancelled = randomUUID();
      const first = await press(ask(cancelled));
      await prisma.booking.update({ where: { id: first.body.id }, data: { status: "CANCELLED" } });
      expect(await press(ask(cancelled))).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_ENDED", bookingId: first.body.id, error: expect.stringContaining("since been cancelled") } });

      const edited = randomUUID();
      const second = await press(ask(edited));
      await prisma.bookingModification.create({ data: { bookingId: second.body.id!, memberId: MEMBER, modificationType: "GUEST_ADD", previousData: {}, newData: {} } });
      expect(await press(ask(edited))).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_ENDED", bookingId: second.body.id, error: expect.stringContaining("since been changed") } });

      const draftKey = randomUUID();
      const draft = await press(ask(draftKey, { draft: true }));
      const removed = await bookingRoute.DELETE(
        new NextRequest(`http://localhost/api/bookings/${draft.body.id}`, { method: "DELETE" }),
        { params: Promise.resolve({ id: draft.body.id! }) },
      );
      expect(removed.status).toBe(200);
      expect(await press(ask(draftKey, { draft: true }))).toMatchObject({ status: 409, body: { code: "BOOKING_ATTEMPT_ENDED", bookingId: null, error: expect.stringContaining("since been removed") } });

      expect(await prisma.booking.count({ where: { lodgeId: LODGE } })).toBe(2);
      expect((await press(ask(randomUUID()))).status).toBe(201);
    });

    it("(p) reply lost, party changed: refused, still one booking; pressing once more makes a second on purpose", async () => {
      const key = randomUUID();
      await press(ask(key));
      const changed = { guests: [ALPHA, BRAVO, CHARLIE] };
      expect((await press(ask(key, changed))).body.code).toBe("BOOKING_ATTEMPT_DIFFERENT");
      expect((await world()).bookings).toBe(1);
      expect((await press(ask(randomUUID(), changed))).status).toBe(201);
      expect((await world()).bookings).toBe(2);
    });

    it("(q) a one-use $40 code: the repeat is the $200 booking, and a page re-quoted without the code is refused", async () => {
      await prisma.promoCode.create({ data: { code: PROMO_CODE, type: "FIXED_AMOUNT", valueCents: 2_000, maxRedemptionsTotal: 1 } });
      const key = randomUUID();
      const body = ask(key, { promoCode: PROMO_CODE }, { quotedPriceCents: 20_000 });
      const first = await press(body);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: first.body.id } })).toMatchObject({ finalPriceCents: 20_000 });
      expectReplayed(first, await press(body), { amountOwedCents: 20_000, hasGroup: false });
      expect(await prisma.promoRedemption.count({ where: { bookingId: first.body.id } })).toBe(1);
      expect((await prisma.promoCode.findUniqueOrThrow({ where: { code: PROMO_CODE } })).currentRedemptions).toBe(1);
      expect((await press(ask(key))).body.code).toBe("BOOKING_ATTEMPT_DIFFERENT");
      expect(await world()).toMatchObject({ bookings: 1, owedCents: 20_000 });
    });
  });

  it.each([["in a row", false], ["at once", true]])("(r) a member and a guest beyond the hold window split once, twice %s", async (_how, atOnce) => {
    const body = ask(randomUUID(), { ...LATER, guests: [THE_MEMBER, ALPHA] }, { quotedPriceCents: 20_000 });
    const replies = atOnce
      ? await pressAtOnce(holdLock1, [() => press(body), () => press(body)])
      : [await press(body), await press(body)];
    expectOneMadeOneReplayed(replies, { amountOwedCents: 8_000, hasGroup: false });
    const rows = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { finalPriceCents: true, parentBookingId: true }, orderBy: { finalPriceCents: "asc" } });
    expect(rows).toEqual([
      { finalPriceCents: 8_000, parentBookingId: null },
      { finalPriceCents: 12_000, parentBookingId: replies[0]!.body.id },
    ]);
    expect(await prisma.bookingCreateRequest.count({ where: { requestedById: MEMBER } })).toBe(1);
  });

  it("(s) the card step after a repeat, and twice at once: one Stripe intent for $240", async () => {
    const minted: Array<Record<string, unknown>> = [];
    stripeRaceHooks.customer = async () => ({ id: "cus_race_1093" });
    stripeRaceHooks.create = async (args) => {
      const id = `pi_race_1093_${randomUUID()}`;
      const intent = { id, client_secret: `${id}_secret`, amount: args.amountCents, currency: "nzd", status: "requires_payment_method", metadata: args.metadata };
      minted.push(intent);
      return intent;
    };
    stripeRaceHooks.get = async (id) => minted.find((intent) => intent.id === id);
    const cardStep = async (bookingId: string) => {
      const response = await payRoute.POST(new NextRequest("http://localhost/api/payments/create-payment-intent", {
        method: "POST", body: JSON.stringify({ bookingId }), headers: { "content-type": "application/json" },
      }));
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const primaryRows = (bookingId: string) => prisma.paymentTransaction.findMany({ where: { payment: { bookingId } }, select: { kind: true, amountCents: true } });

    const body = ask(randomUUID());
    const first = await press(body);
    const bookingId = first.body.id!;
    const paid = await cardStep(bookingId);
    expect(paid).toMatchObject({ status: 200, body: { chargedAmountCents: FULL_PRICE } });
    expectReplayed(first, await press(body));
    expect((await cardStep(bookingId)).body.paymentIntentId).toBe(paid.body.paymentIntentId);
    expect(minted).toHaveLength(1);
    expect(await primaryRows(bookingId)).toEqual([{ kind: "PRIMARY", amountCents: FULL_PRICE }]);

    // A booking whose card step has never run, opened by both presses at once.
    const fresh = (await press(ask(randomUUID()))).body.id!;
    const both = await Promise.all([cardStep(fresh), cardStep(fresh)]);
    expect(both.map((reply) => reply.status)).toEqual([200, 200]);
    expect(both[0]!.body.paymentIntentId).toBe(both[1]!.body.paymentIntentId);
    expect(minted).toHaveLength(2);
    expect(await primaryRows(fresh)).toEqual([{ kind: "PRIMARY", amountCents: FULL_PRICE }]);
  });

  it("(t) the 20th press of the hour books: its repeat is answered, and a new key is still refused", async () => {
    // Nineteen counted requests that book nothing.
    for (let count = 0; count < 19; count += 1) await press({});
    const body = ask(randomUUID());
    expectReplayed(await press(body), await press(body));
    expect((await press(ask(randomUUID()))).status).toBe(429);
    expect((await press(ask(null))).status).toBe(429);
    expect((await press({})).status).toBe(429);
    expect(await world()).toEqual(ONE_BOOKING);
  });
});
