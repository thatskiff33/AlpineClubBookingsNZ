/**
 * ALP-1269 (`INV-CAP-044`, `INV-CAP-012`): once a night of a waitlisted stay has
 * passed, the offer, the price, the accept and an officer's confirm by hand cover
 * only the nights left, and the lodge's setting says whether the minimum stay
 * counts them. Against real PostgreSQL, because what matters is what COMMITS: the
 * shorter stay is stored by a transaction that books nothing.
 *
 * Every night is $50.00 at both lodges and Sam asks for 1 to 4 September 2026.
 * New Zealand is UTC+12 until 27 September 2026, so `2026-09-01T12:00Z` is
 * midnight at the start of 2 September at the club.
 *
 * `expireStaleOffers` works across the whole database, so nothing here asserts
 * its counts. The club-wide `WaitlistMinimumStayPolicy` row is put back after.
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient, WaitlistMinimumStayBasis } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { reviewCardKey } from "./support/review-card-key";
import { releaseBookingFinancialHistoryForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

vi.mock("@/lib/email", async (importOriginal) => {
  // No mail leaves a test; every sender resolves as if sent.
  const actual = (await importOriginal()) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      name.startsWith("send") && typeof value === "function" ? vi.fn().mockResolvedValue(undefined) : value,
    ]),
  );
});
// A full factory: the real module imports next-auth, which plain Node cannot load.
vi.mock("@/lib/session-guards", () => ({
  requireAdmin: vi.fn(async () => ({ ok: true, session: { user: { id: "alp1269adminm" } } })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: async () => ({ ok: true }) }));
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "alp1269";
const LODGE_A = `${PREFIX}lodgea`;
const LODGE_B = `${PREFIX}lodgeb`;
const SAM = `${PREFIX}sam`;
const PAT = `${PREFIX}pat`;
const NIGHT_CENTS = 5000;

let prisma: PrismaClient;
let waitlist: typeof import("@/lib/waitlist");
let email: typeof import("@/lib/email");
let waitlistRemovedGuestCount: (typeof import("@/lib/waitlist-offer-checks"))["waitlistRemovedGuestCount"];
let cancelBooking: (typeof import("@/lib/booking-cancel"))["cancelBooking"];
let forceConfirmRoute: (typeof import("@/app/api/admin/bookings/[id]/force-confirm/route"))["POST"];
let clubBeds = false;
let clubSetting: { basis: WaitlistMinimumStayBasis | null } | null = null;

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const at = (instant: string) => vi.setSystemTime(new Date(instant));
const FIRST_AFTERNOON = "2026-09-01T02:00:00Z";
const SECOND_MORNING = "2026-09-01T22:00:00Z";
const THIRD_MORNING = "2026-09-02T21:00:00Z";
const FOURTH_MORNING = "2026-09-03T22:00:00Z";

function nightsOf(checkIn: string, checkOut: string): Date[] {
  const nights: Date[] = [];
  for (let night = day(checkIn); night < day(checkOut); night = new Date(night.getTime() + 86_400_000)) nights.push(night);
  return nights;
}

function guestRow(checkIn: string, checkOut: string, over: { ageTier?: "ADULT" | "CHILD"; unpriced?: boolean } = {}) {
  const nights = nightsOf(checkIn, checkOut);
  return {
    firstName: "Guest",
    lastName: "Test",
    ageTier: over.ageTier ?? ("ADULT" as const),
    isMember: false,
    stayStart: day(checkIn),
    stayEnd: day(checkOut),
    priceCents: NIGHT_CENTS * nights.length,
    nights: {
      create: nights.map((stayDate) => ({
        stayDate,
        priceCents: over.unpriced ? null : NIGHT_CENTS,
        priceSource: over.unpriced ? ("UNKNOWN" as const) : ("SOLD" as const),
      })),
    },
  };
}

async function booking(
  id: string,
  over: {
    checkIn?: string;
    checkOut?: string;
    status?: "WAITLISTED" | "WAITLIST_OFFERED" | "PAID";
    lodgeId?: string;
    alternate?: string;
    minute?: number;
    guests?: Array<ReturnType<typeof guestRow>>;
  } = {},
) {
  const checkIn = over.checkIn ?? "2026-09-01";
  const checkOut = over.checkOut ?? "2026-09-04";
  const guests = over.guests ?? [guestRow(checkIn, checkOut)];
  const total = guests.reduce((sum, guest) => sum + guest.priceCents, 0);
  await prisma.member.upsert({
    where: { id: `${id}m` },
    create: { id: `${id}m`, email: `${id}@example.invalid`, passwordHash: "x", firstName: id, lastName: "Test", ageTier: "ADULT" },
    update: {},
  });
  await prisma.booking.create({
    data: {
      id,
      memberId: `${id}m`,
      lodgeId: over.lodgeId ?? LODGE_A,
      checkIn: day(checkIn),
      checkOut: day(checkOut),
      status: over.status ?? "WAITLISTED",
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, over.minute ?? 1)),
      totalPriceCents: total,
      finalPriceCents: total,
      guests: { create: guests },
      waitlistAlternateLodges: over.alternate ? { create: [{ lodgeId: over.alternate }] } : undefined,
    },
  });
}

/** What the database holds, in the words a failure should read. */
async function stored(id: string) {
  const row = await prisma.booking.findUniqueOrThrow({
    where: { id },
    include: { guests: { include: { nights: { orderBy: { stayDate: "asc" } } } } },
  });
  const date = (value: Date | null) => value && value.toISOString().slice(0, 10);
  return {
    status: row.status,
    stay: `${date(row.checkIn)} to ${date(row.checkOut)}`,
    askedFrom: date(row.waitlistRequestedCheckIn),
    finalPriceCents: row.finalPriceCents,
    nights: row.guests.map((guest) => guest.nights.map((night) => date(night.stayDate)!.slice(8)).join(",")).sort(),
    nightCents: row.guests.flatMap((guest) => guest.nights).reduce((sum, night) => sum + (night.priceCents ?? 0), 0),
  };
}
const row = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id } });

const SHORTENED = {
  stay: "2026-09-02 to 2026-09-04",
  askedFrom: "2026-09-01",
  finalPriceCents: 10000,
  nights: ["02,03"],
  nightCents: 10000,
};
const WHOLE = {
  stay: "2026-09-01 to 2026-09-04",
  askedFrom: null,
  finalPriceCents: 15000,
  nights: ["01,02,03"],
  nightCents: 15000,
};

const setCapacity = (lodgeId: string, capacity: number) =>
  prisma.lodgeSettings.upsert({ where: { id: lodgeId }, create: { id: lodgeId, lodgeId, capacity }, update: { capacity } });

/** A bed frees for the nights given; the passed ones are the pass's to drop. */
const pass = (lodgeId = LODGE_A, checkIn = "2026-09-01") =>
  waitlist.processWaitlistForDates({ checkIn: day(checkIn), checkOut: day("2026-09-04"), lodgeId }, CLUB_FORMAT_TEST);
const accept = (shownCheckIn?: string, id = SAM) =>
  waitlist.confirmWaitlistOffer(id, `${id}m`, CLUB_FORMAT_TEST, shownCheckIn ? { shownCheckIn: day(shownCheckIn) } : {});

async function byHand(id = SAM, body: object = {}) {
  const response = await forceConfirmRoute(
    new NextRequest(`http://localhost/api/admin/bookings/${id}/force-confirm`, { method: "POST", body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
  return { httpStatus: response.status, body: await response.json() };
}

/** A party of children alone needs a rate of its own. */
async function childRate(pricePerNightCents = NIGHT_CENTS, lodgeId = LODGE_A) {
  const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
  const rate = { seasonId: `${lodgeId}season`, membershipTypeId, ageTier: "CHILD" as const };
  await prisma.membershipTypeSeasonRate.deleteMany({ where: rate });
  await prisma.membershipTypeSeasonRate.create({ data: { ...rate, pricePerNightCents } });
}

/** A bed for every guest-night, with the bed module on until `clean` puts the club's setting back. */
async function giveBeds(id = SAM) {
  await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { bedAllocation: true }, update: { bedAllocation: true }, select: { id: true } });
  const { lodgeId } = await row(id);
  const room = await prisma.lodgeRoom.create({ data: { id: `${PREFIX}room`, name: "Room", lodgeId } });
  const guests = await prisma.bookingGuest.findMany({ where: { bookingId: id }, include: { nights: true } });
  for (const [index, guest] of guests.entries()) {
    const bed = await prisma.lodgeBed.create({ data: { id: `${PREFIX}bed${index}`, name: `Bed ${index}`, roomId: room.id } });
    await prisma.bedAllocation.createMany({
      data: guest.nights.map(({ stayDate }) => ({ bookingId: id, bookingGuestId: guest.id, roomId: room.id, bedId: bed.id, stayDate })),
    });
  }
}
const bedNights = async (id = SAM) =>
  (await prisma.bedAllocation.findMany({ where: { bookingId: id }, orderBy: { stayDate: "asc" } }))
    .map(({ stayDate }) => stayDate.toISOString().slice(8, 10));

/** The guests an audit row says a shortened stay left behind; the row is written after the commit. */
const removedGuestsRecorded = (action: string) =>
  vi.waitFor(async () => {
    const entry = await prisma.auditLog.findFirstOrThrow({ where: { targetId: SAM, action } });
    return (entry.metadata as { removedGuests?: string[] }).removedGuests;
  });

const threeNightMinimum = (lodgeId: string) =>
  prisma.minimumStayPolicy.create({
    data: {
      id: `${lodgeId}min`,
      name: "Three nights",
      startDate: day("2026-08-01"),
      endDate: day("2026-09-30"),
      triggerDays: [0, 1, 2, 3, 4, 5, 6],
      minimumNights: 3,
      active: true,
      lodgeId,
    },
  });

/** `null` lodge is the club's row; an `undefined` basis removes the row. */
async function minimumStayCounts(lodgeId: string | null, basis: WaitlistMinimumStayBasis | null | undefined) {
  const scopeKey = lodgeId ?? "club-wide";
  await prisma.waitlistMinimumStayPolicy.deleteMany({ where: { scopeKey } });
  if (basis !== undefined) await prisma.waitlistMinimumStayPolicy.create({ data: { lodgeId, scopeKey, basis } });
}

async function givePromo(id: string, promo: object, adjustmentCents: number) {
  const code = await prisma.promoCode.create({
    data: { id: `${PREFIX}promo`, code: "ALP1269", type: "PERCENTAGE", percentOff: 50, ...promo },
  });
  await prisma.promoRedemption.create({
    data: { promoCodeId: code.id, bookingId: id, memberId: `${id}m`, discountCents: -adjustmentCents, priceAdjustmentCents: adjustmentCents },
  });
  // A trigger wrote the member's share, without what it took off.
  await prisma.promoRedemptionAllocation.updateMany({ where: { bookingId: id }, data: { priceAdjustmentCents: adjustmentCents } });
  const { totalPriceCents } = await row(id);
  await prisma.booking.update({
    where: { id },
    data: { discountCents: -adjustmentCents, promoAdjustmentCents: adjustmentCents, finalPriceCents: totalPriceCents + adjustmentCents },
  });
}

async function clean() {
  const mine = { startsWith: PREFIX };
  const ids = { in: (await prisma.booking.findMany({ where: { memberId: mine }, select: { id: true } })).map((b) => b.id) };
  const members = (await prisma.member.findMany({ where: { id: mine }, select: { id: true } })).map((member) => member.id);
  await releaseBookingFinancialHistoryForTeardown(prisma, ids.in);
  await releaseMemberJournalsForTeardown(prisma, members);
  await prisma.memberCredit.deleteMany({ where: { memberId: mine } });
  const payments = await prisma.payment.findMany({ where: { bookingId: ids }, select: { id: true } });
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...ids.in, ...payments.map(({ id }) => id)] } } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId: ids } });
  await prisma.auditLog.deleteMany({ where: { targetId: ids } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: ids } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: ids } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: ids } });
  await prisma.promoRedemption.deleteMany({ where: { bookingId: ids } });
  await prisma.promoCode.deleteMany({ where: { id: mine } });
  await prisma.bookingRequest.deleteMany({ where: { id: mine } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingWaitlistAlternateLodge.deleteMany({ where: { bookingId: ids } });
  await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId: ids } } });
  await prisma.payment.deleteMany({ where: { bookingId: ids } });
  await prisma.booking.deleteMany({ where: { id: ids } });
  await prisma.lodgeBed.deleteMany({ where: { id: mine } });
  await prisma.lodgeRoom.deleteMany({ where: { id: mine } });
  await prisma.clubModuleSettings.updateMany({ data: { bedAllocation: clubBeds } });
  await prisma.minimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.waitlistMinimumStayPolicy.deleteMany({ where: { OR: [{ lodgeId: mine }, { lodgeId: null }] } });
}

(RUN ? describe : describe.skip)("a waitlisted stay with nights that have passed (real PostgreSQL)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "waitlist-nights-left.realdb.test.ts");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("@/lib/prisma"));
    waitlist = await import("@/lib/waitlist");
    email = await import("@/lib/email");
    ({ waitlistRemovedGuestCount } = await import("@/lib/waitlist-offer-checks"));
    ({ cancelBooking } = await import("@/lib/booking-cancel"));
    ({ POST: forceConfirmRoute } = await import("@/app/api/admin/bookings/[id]/force-confirm/route"));
    clubBeds = (await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { bedAllocation: true } }))?.bedAllocation ?? false;
    clubSetting = await prisma.waitlistMinimumStayPolicy.findFirst({ where: { lodgeId: null }, select: { basis: true } });
    await clean();
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    for (const id of [LODGE_A, LODGE_B]) {
      await prisma.lodge.upsert({ where: { id }, create: { id, name: id, slug: id, active: true }, update: { active: true } });
      await prisma.season.deleteMany({ where: { lodgeId: id } });
      await prisma.season.create({
        data: {
          id: `${id}season`, name: "Winter", type: "WINTER", active: true, lodgeId: id,
          startDate: day("2026-08-01"), endDate: day("2026-09-30"),
          membershipTypeRates: {
            create: [
              { membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: NIGHT_CENTS },
              { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: NIGHT_CENTS },
            ],
          },
        },
      });
    }
    await prisma.member.upsert({
      where: { id: "alp1269adminm" },
      create: { id: "alp1269adminm", email: "alp1269admin@example.invalid", passwordHash: "x", firstName: "Olive", lastName: "Officer", ageTier: "ADULT" },
      update: {},
    });
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    await clean();
    await prisma.season.updateMany({ where: { lodgeId: LODGE_A }, data: { active: true } });
    await setCapacity(LODGE_A, 1);
    await setCapacity(LODGE_B, 0);
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    if (clubSetting) await prisma.waitlistMinimumStayPolicy.create({ data: { scopeKey: "club-wide", basis: clubSetting.basis } });
    // The suites after this one share the database, and some count every member or lodge in it.
    const mine = { startsWith: PREFIX };
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: mine }, { subjectMemberId: mine }] } });
    await prisma.season.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    await prisma.$disconnect();
  });

  describe("the offer", () => {
    it("offers Sam the two nights left, at $100.00, and keeps the check-in asked for", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      expect(await pass()).toEqual({ offeredBookingId: SAM });
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
      expect((await row(SAM)).waitlistOfferMinimumStayBasis).toBe("NIGHTS_ASKED_FOR");
      const sent = vi.mocked(email.sendWaitlistOfferEmail).mock.calls[0]!;
      expect(sent).toContainEqual(day("2026-09-02"));
      expect(sent).toContain(10000);
      expect(sent.at(-2)).toEqual(day("2026-09-01"));

      expect(await accept("2026-09-02")).toMatchObject({ success: true, newStatus: "PAYMENT_PENDING" });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
      expect((await row(SAM)).waitlistOfferMinimumStayBasis).toBeNull();
    });

    it("keeps Sam ahead of Pat when the night that has passed was full", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await booking(PAT, { checkIn: "2026-09-02", minute: 5 });
      await booking(`${PREFIX}full`, { checkOut: "2026-09-02", status: "PAID" });
      await pass();
      expect((await stored(SAM)).status).toBe("WAITLIST_OFFERED");
      expect((await stored(PAT)).status).toBe("WAITLISTED");
    });

    it("offers nothing when the only night freed has passed", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      const freed = { checkIn: day("2026-09-01"), checkOut: day("2026-09-02"), lodgeId: LODGE_A };
      expect(await waitlist.processWaitlistForDates(freed, CLUB_FORMAT_TEST)).toEqual({ offeredBookingId: null });
      expect(await stored(SAM)).toEqual({ status: "WAITLISTED", ...WHOLE });
    });

    it("offers nothing when every freed night has passed, and nothing to a finished stay", async () => {
      at(FOURTH_MORNING);
      await booking(SAM);
      expect(await pass()).toEqual({ offeredBookingId: null });
      await waitlist.processWaitlistForDates({ checkIn: day("2026-09-01"), checkOut: day("2026-09-09"), lodgeId: LODGE_A }, CLUB_FORMAT_TEST);
      expect(await stored(SAM)).toEqual({ status: "WAITLISTED", ...WHOLE });
    });

    it("takes off a guest whose only night has passed", async () => {
      at(SECOND_MORNING);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04"), guestRow("2026-09-01", "2026-09-02")] });
      await pass();
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
      expect(await removedGuestsRecorded("waitlist.offer_sent")).toEqual(["Guest Test"]);
      // The member's card reads the count back for this offer, not for one before it.
      const offer = await row(SAM);
      expect(await waitlistRemovedGuestCount(prisma, offer)).toBe(1);
      const recorded = await prisma.auditLog.findFirstOrThrow({ where: { targetId: SAM, action: "waitlist.offer_sent" } });
      const offeredAt = (minutesAfter: number) => ({ ...offer, waitlistOfferedAt: new Date(recorded.createdAt.getTime() + minutesAfter * 60_000) });
      expect(await waitlistRemovedGuestCount(prisma, offeredAt(1))).toBe(1);
      expect(await waitlistRemovedGuestCount(prisma, offeredAt(3))).toBe(0);
      expect(await waitlistRemovedGuestCount(prisma, { ...offer, status: "WAITLISTED" })).toBe(0);
    });

    it("flags a party the passed night left without an adult for review", async () => {
      at(SECOND_MORNING);
      await booking(SAM, {
        guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), guestRow("2026-09-01", "2026-09-02")],
      });
      await childRate();
      await pass();
      expect(await row(SAM)).toMatchObject({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
      expect(vi.mocked(email.sendWaitlistOfferEmail).mock.calls[0]!.at(-1)).toMatchObject({ removedGuestCount: 1, reviewBeforePayment: true });
    });

    it("tries the next person when the nights left cannot be priced, and leaves Sam's rows alone", async () => {
      at(SECOND_MORNING);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { unpriced: true })] });
      await booking(PAT, { checkIn: "2026-09-02", minute: 5 });
      expect(await pass()).toEqual({ offeredBookingId: PAT });
      expect(await stored(SAM)).toMatchObject({ status: "WAITLISTED", stay: WHOLE.stay, nights: WHOLE.nights, finalPriceCents: 15000 });
    });

    it("still offers a whole stay at its stored price when that cannot be priced", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { unpriced: true })] });
      expect(await pass()).toEqual({ offeredBookingId: SAM });
      expect(await stored(SAM)).toMatchObject({ stay: WHOLE.stay, finalPriceCents: 15000 });
    });
  });

  describe("promo codes", () => {
    /** For arrivals up to 1 September: the end of the window is exclusive. */
    const FIRST_ONLY = { bookingStartUntil: day("2026-09-02") };

    it("caps the discount on the nights left only", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await givePromo(SAM, { maxNightlyValueCents: 1000 }, -3000);
      await pass();
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED, finalPriceCents: 8000 });
    });

    it.each(["NIGHTS_ASKED_FOR", "NIGHTS_LEFT"] as const)(
      "judges a code limited to arrival dates on the check-in asked for, with %s",
      async (basis) => {
        at(SECOND_MORNING);
        await minimumStayCounts(null, basis);
        await booking(SAM);
        await givePromo(SAM, FIRST_ONLY, -7500);
        await pass();
        expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED, finalPriceCents: 5000 });
        // And again a day later, when the stored check-in is already the second.
        at(THIRD_MORNING);
        expect(await accept("2026-09-02")).toMatchObject({ code: "OFFER_NIGHTS_CHANGED", nightsChanged: { priceCents: 2500 } });
      },
    );

    it.each(["NIGHTS_ASKED_FOR", "NIGHTS_LEFT"] as const)("keeps that code when confirmed by hand, with %s", async (basis) => {
      at(SECOND_MORNING);
      await minimumStayCounts(LODGE_A, basis);
      await booking(SAM);
      await givePromo(SAM, FIRST_ONLY, -7500);
      expect((await byHand()).httpStatus).toBe(200);
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED, finalPriceCents: 5000 });
    });
  });

  describe("the accept", () => {
    it("books nothing when a night has passed since the offer, keeps it, then books the nights left", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      const offer = await row(SAM);
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...WHOLE });

      at(SECOND_MORNING);
      expect(await accept("2026-09-01")).toEqual({
        success: false,
        error: expect.stringContaining("Nothing is booked yet"),
        code: "OFFER_NIGHTS_CHANGED",
        nightsChanged: { checkIn: day("2026-09-02"), checkOut: day("2026-09-04"), priceCents: 10000, shortened: true, removedGuests: [], reviewBeforePayment: false },
      });
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
      const kept = await row(SAM);
      expect(kept.waitlistOfferExpiresAt).toEqual(offer.waitlistOfferExpiresAt);
      expect(kept.waitlistOfferMinimumStayBasis).toBe(offer.waitlistOfferMinimumStayBasis);

      expect(await accept("2026-09-02")).toMatchObject({ success: true, newStatus: "PAYMENT_PENDING" });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });

    it("records a guest taken off when the member is asked again", async () => {
      at(FIRST_AFTERNOON);
      await setCapacity(LODGE_A, 2);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04"), guestRow("2026-09-01", "2026-09-02")] });
      await pass();
      at(SECOND_MORNING);
      expect(await accept("2026-09-01")).toMatchObject({ code: "OFFER_NIGHTS_CHANGED" });
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
      expect(await removedGuestsRecorded("waitlist.offer_nights_changed")).toEqual(["Guest Test"]);
      expect(await waitlistRemovedGuestCount(prisma, await row(SAM))).toBe(1);
    });

    it("asks again on the third, for one night at $50.00", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await pass();
      at(THIRD_MORNING);
      expect(await accept("2026-09-02")).toMatchObject({
        code: "OFFER_NIGHTS_CHANGED",
        nightsChanged: { checkIn: day("2026-09-03"), priceCents: 5000 },
      });
      expect(await accept("2026-09-03")).toMatchObject({ success: true });
      expect(await stored(SAM)).toEqual({
        status: "PAYMENT_PENDING", stay: "2026-09-03 to 2026-09-04", askedFrom: "2026-09-01",
        finalPriceCents: 5000, nights: ["03"], nightCents: 5000,
      });
    });

    it("books the whole stay at 11.59pm and asks again at midnight", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      at("2026-09-01T11:59:00Z");
      expect(await accept("2026-09-01")).toMatchObject({ success: true });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...WHOLE });

      await clean();
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      at("2026-09-01T12:00:00Z");
      expect(await accept("2026-09-01")).toMatchObject({ code: "OFFER_NIGHTS_CHANGED" });
    });

    it("asks a stale page again without writing, and a caller that names no night until it does", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await pass();
      const before = await row(SAM);
      expect(await accept("2026-09-01")).toMatchObject({
        code: "OFFER_NIGHTS_CHANGED",
        nightsChanged: { checkIn: day("2026-09-02"), priceCents: 10000, shortened: false },
      });
      expect(await accept()).toMatchObject({
        code: "OFFER_NIGHTS_CHANGED",
        error: expect.stringMatching(/2 to 4 September, for \$100\.00\. Reload/),
      });
      expect(await row(SAM)).toEqual(before);
      expect(await accept("2026-09-02")).toMatchObject({ success: true });
    });

    it("books a whole stay for a caller that names no night", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      expect(await accept()).toMatchObject({ success: true });
    });

    it.each([
      { party: "a whole stay", now: FIRST_AFTERNOON, shown: "2026-09-01", stay: WHOLE.stay },
      { party: "a stay the passed night left without an adult", now: SECOND_MORNING, shown: "2026-09-02", stay: SHORTENED.stay },
    ])("waits for an officer before a party with no adult can pay: $party", async ({ now, shown, stay }) => {
      at(now);
      await childRate();
      const child = guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" });
      await booking(SAM, { guests: now === FIRST_AFTERNOON ? [child] : [child, guestRow("2026-09-01", "2026-09-02")] });
      await pass();
      expect(await accept(shown)).toMatchObject({ success: true, newStatus: "AWAITING_REVIEW" });
      expect(await stored(SAM)).toMatchObject({ status: "AWAITING_REVIEW", stay });
      expect(await row(SAM)).toMatchObject({
        requiresAdminReview: true,
        adminReviewStatus: "PENDING",
        nonMemberHoldUntil: null,
        waitlistOfferExpiresAt: null,
      });
      await vi.waitFor(() =>
        expect(vi.mocked(email.sendAdminNewBookingAlert).mock.calls).toEqual([
          [expect.objectContaining({ status: "AWAITING_REVIEW", checkIn: day(shown), guestCount: 1, reviewReason: expect.any(String) }), expect.anything()],
        ]),
      );
    });

    it("books a free party with no adult at once, its review still waiting", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await childRate(0);
      await pass();
      // Asked again first, the member is not told the club must approve it.
      expect(vi.mocked(email.sendWaitlistOfferEmail).mock.calls[0]!.at(-1)).toMatchObject({ reviewBeforePayment: false });
      at(SECOND_MORNING);
      expect(await accept("2026-09-01")).toMatchObject({ code: "OFFER_NIGHTS_CHANGED", nightsChanged: { priceCents: 0, reviewBeforePayment: false } });
      expect(await accept("2026-09-02")).toMatchObject({ success: true, newStatus: "PAYMENT_PENDING" });
      expect(await row(SAM)).toMatchObject({ finalPriceCents: 0, requiresAdminReview: true, adminReviewStatus: "PENDING" });
      await vi.waitFor(() => expect(email.sendAdminNewBookingAlert).toHaveBeenCalledTimes(1));
    });

    it("refuses a party an officer has turned down, and leaves its review decided", async () => {
      at(FIRST_AFTERNOON);
      await childRate();
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({ where: { id: SAM }, data: { requiresAdminReview: true, adminReviewStatus: "REJECTED" } });
      await pass();
      expect(await accept("2026-09-01")).toMatchObject({ success: false, error: expect.stringContaining("declined") });
      expect(await row(SAM)).toMatchObject({ status: "WAITLIST_OFFERED", adminReviewStatus: "REJECTED" });
    });

    it("lets a party with no adult pay once an officer has approved it", async () => {
      at(FIRST_AFTERNOON);
      await childRate();
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({ where: { id: SAM }, data: { requiresAdminReview: true, adminReviewStatus: "APPROVED" } });
      await pass();
      expect(await accept("2026-09-01")).toMatchObject({ success: true, newStatus: "PAYMENT_PENDING" });
    });

    it("refuses once no night is left, and leaves the offer", async () => {
      at(THIRD_MORNING);
      await booking(SAM);
      await pass();
      at("2026-09-03T12:30:00Z");
      expect(await accept("2026-09-03")).toMatchObject({ success: false, error: expect.stringContaining("Every night") });
      expect((await stored(SAM)).status).toBe("WAITLIST_OFFERED");
    });

    it("books once when two accepts arrive together", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await pass();
      const answers = await Promise.all([accept("2026-09-02"), accept("2026-09-02")]);
      expect(answers.filter((answer) => answer.success)).toHaveLength(1);
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });

    it("shortens once when two accepts arrive together after midnight", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      at(SECOND_MORNING);
      const answers = await Promise.all([accept("2026-09-01"), accept("2026-09-01")]);
      expect(answers.some((answer) => answer.success)).toBe(false);
      expect(answers.map((answer) => answer.code)).toContain("OFFER_NIGHTS_CHANGED");
      expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
    });

    it("leaves one outcome when it races a cancel", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await pass();
      const [accepted, cancelled] = await Promise.all([
        accept("2026-09-02"),
        cancelBooking(SAM, `${SAM}m`, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST),
      ]);
      const { status } = await stored(SAM);
      if (cancelled.status === 200) expect(status).toBe("CANCELLED");
      else expect(accepted.success && status).toBe("PAYMENT_PENDING");
    });

    it("cannot book an offer that lapses beside it, and the lapse clears what the offer stamped", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM);
      await pass();
      at("2026-09-03T03:00:00Z");
      await setCapacity(LODGE_A, 0);
      const [accepted] = await Promise.all([accept("2026-09-01"), waitlist.expireStaleOffers(CLUB_FORMAT_TEST)]);
      expect(accepted.success).toBe(false);
      expect(await stored(SAM)).toMatchObject({ status: "WAITLISTED", stay: WHOLE.stay });
      expect(await row(SAM)).toMatchObject({ waitlistOfferMinimumStayBasis: null, waitlistOfferedAt: null });
    });
  });

  describe("an offer at another lodge", () => {
    beforeEach(async () => {
      await setCapacity(LODGE_A, 0);
      await setCapacity(LODGE_B, 1);
      await booking(SAM, { alternate: LODGE_B });
    });

    it("quotes the nights left there, and the entry keeps the stored prices of the nights that remain", async () => {
      at(SECOND_MORNING);
      await prisma.membershipTypeSeasonRate.updateMany({ where: { seasonId: `${LODGE_A}season` }, data: { pricePerNightCents: 9900 } });
      try {
        await pass(LODGE_B);
        expect(await stored(SAM)).toEqual({ status: "WAITLIST_OFFERED", ...SHORTENED });
        expect((await row(SAM)).waitlistOfferedPriceCents).toBe(10000);
      } finally {
        await prisma.membershipTypeSeasonRate.updateMany({ where: { seasonId: `${LODGE_A}season` }, data: { pricePerNightCents: NIGHT_CENTS } });
      }
      const answer = await accept("2026-09-02");
      expect(answer).toMatchObject({ success: true });
      expect(await stored(answer.newBookingId!)).toMatchObject({
        stay: "2026-09-02 to 2026-09-04", finalPriceCents: 10000, nights: ["02,03"],
      });
    });

    it("refuses a declined review even before cancellation at another lodge", async () => {
      at(SECOND_MORNING);
      await pass(LODGE_B);
      await prisma.booking.update({ where: { id: SAM }, data: { adminReviewStatus: "REJECTED" } });
      expect(await accept("2026-09-02")).toMatchObject({ success: false, error: expect.stringContaining("declined") });
      expect((await row(SAM)).status).toBe("WAITLIST_OFFERED");
    });

    it("asks again when a night passes, then books the nights left there", async () => {
      at(SECOND_MORNING);
      await pass(LODGE_B);
      await giveBeds();
      at(THIRD_MORNING);
      expect(await accept("2026-09-02")).toMatchObject({
        success: false,
        code: "OFFER_NIGHTS_CHANGED",
        nightsChanged: { checkIn: day("2026-09-03"), priceCents: 5000, shortened: true },
      });
      expect(await stored(SAM)).toMatchObject({ status: "WAITLIST_OFFERED", stay: "2026-09-03 to 2026-09-04", finalPriceCents: 5000 });
      expect((await row(SAM)).waitlistOfferedPriceCents).toBe(5000);
      expect(await bedNights()).not.toContain("02");
      const answer = await accept("2026-09-03");
      expect(await stored(answer.newBookingId!)).toMatchObject({ stay: "2026-09-03 to 2026-09-04", finalPriceCents: 5000 });
    });

    it("asks a caller that names no night again there too", async () => {
      at(SECOND_MORNING);
      await pass(LODGE_B);
      at(THIRD_MORNING);
      expect(await accept()).toMatchObject({ code: "OFFER_NIGHTS_CHANGED", nightsChanged: { priceCents: 5000 } });
      expect(await accept()).toMatchObject({ code: "OFFER_NIGHTS_CHANGED", nightsChanged: { shortened: false } });
      expect((await stored(SAM)).status).toBe("WAITLIST_OFFERED");
      expect(await accept("2026-09-03")).toMatchObject({ success: true });
    });

    it("skips an entry with a night whose stored price is not known", async () => {
      at(SECOND_MORNING);
      await prisma.bookingGuestNight.updateMany({
        where: { bookingGuest: { bookingId: SAM }, stayDate: day("2026-09-03") },
        data: { priceCents: null, priceSource: "UNKNOWN" },
      });
      expect(await pass(LODGE_B)).toEqual({ offeredBookingId: null });
      expect(await stored(SAM)).toMatchObject({ status: "WAITLISTED", stay: WHOLE.stay, nights: WHOLE.nights });
    });

    it("uses that lodge's setting and rule, not the home lodge's", async () => {
      at(SECOND_MORNING);
      await threeNightMinimum(LODGE_B);
      await minimumStayCounts(LODGE_A, "NIGHTS_ASKED_FOR");
      await minimumStayCounts(LODGE_B, "NIGHTS_LEFT");
      expect(await pass(LODGE_B)).toEqual({ offeredBookingId: null });

      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      await minimumStayCounts(LODGE_B, "NIGHTS_ASKED_FOR");
      expect(await pass(LODGE_B)).toEqual({ offeredBookingId: SAM });
      expect((await row(SAM)).waitlistOfferMinimumStayBasis).toBe("NIGHTS_ASKED_FOR");
      expect(await accept("2026-09-02")).toMatchObject({ success: true });
    });
  });

  describe("the setting, under a three-night minimum", () => {
    beforeEach(async () => {
      at(SECOND_MORNING);
      await threeNightMinimum(LODGE_A);
      await booking(SAM);
      await booking(PAT, { checkIn: "2026-09-02", checkOut: "2026-09-05", minute: 5 });
    });

    it.each([
      { club: undefined, lodge: undefined, counts: "NIGHTS_ASKED_FOR" },
      { club: "NIGHTS_ASKED_FOR", lodge: undefined, counts: "NIGHTS_ASKED_FOR" },
      { club: "NIGHTS_LEFT", lodge: undefined, counts: "NIGHTS_LEFT" },
      { club: "NIGHTS_LEFT", lodge: "NIGHTS_ASKED_FOR", counts: "NIGHTS_ASKED_FOR" },
      { club: "NIGHTS_ASKED_FOR", lodge: "NIGHTS_LEFT", counts: "NIGHTS_LEFT" },
      { club: "NIGHTS_LEFT", lodge: null, counts: "NIGHTS_LEFT" },
    ] as const)("club $club, lodge $lodge counts $counts", async ({ club, lodge, counts }) => {
      await minimumStayCounts(null, club);
      await minimumStayCounts(LODGE_A, lodge);
      // Pat asked for two nights, so no night of Pat's stay has passed: a whole
      // stay is not refused here, and is offered when Sam's is skipped.
      expect(await pass()).toEqual({ offeredBookingId: counts === "NIGHTS_LEFT" ? PAT : SAM });
      expect((await stored(SAM)).stay).toBe(counts === "NIGHTS_LEFT" ? WHOLE.stay : SHORTENED.stay);
    });

    it("keeps an open offer's answer when the setting changes to the nights left", async () => {
      await pass();
      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      expect(await accept("2026-09-02")).toMatchObject({ success: true });
    });

    it("keeps an open offer's answer when the setting changes to the nights asked for", async () => {
      await prisma.minimumStayPolicy.deleteMany({ where: { lodgeId: LODGE_A } });
      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      await pass();
      await threeNightMinimum(LODGE_A);
      await minimumStayCounts(LODGE_A, "NIGHTS_ASKED_FOR");
      expect(await accept("2026-09-02")).toMatchObject({ success: false, code: "MINIMUM_STAY_VIOLATION" });
    });

    it("sends Sam back, place kept, when another night passes under the nights left", async () => {
      await prisma.minimumStayPolicy.updateMany({ where: { lodgeId: LODGE_A }, data: { minimumNights: 2 } });
      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      const { createdAt } = await row(SAM);
      await pass();
      at(THIRD_MORNING);
      expect(await accept("2026-09-02")).toMatchObject({
        success: false,
        code: "MINIMUM_STAY_VIOLATION",
        error: expect.stringContaining("A night of your stay has passed"),
      });
      expect(await row(SAM)).toMatchObject({ status: "WAITLISTED", createdAt, waitlistOfferMinimumStayBasis: null });
    });

    it.each([
      { loses: "a night", offered: FIRST_AFTERNOON, accepted: SECOND_MORNING, answer: { code: "OFFER_NIGHTS_CHANGED" } },
      { loses: "no night", offered: FIRST_AFTERNOON, accepted: FIRST_AFTERNOON, answer: { success: true } },
    ])("reads an offer from before the stamp as the nights asked for: it loses $loses", async ({ offered, accepted, answer }) => {
      at(offered);
      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      await pass();
      await prisma.booking.update({ where: { id: SAM }, data: { waitlistOfferMinimumStayBasis: null } });
      at(accepted);
      expect(await accept("2026-09-01")).toMatchObject(answer);
      if ("code" in answer) expect(await accept("2026-09-02")).toMatchObject({ success: true });
    });

    it("never refuses an officer's confirm by hand", async () => {
      await minimumStayCounts(LODGE_A, "NIGHTS_LEFT");
      expect((await byHand()).httpStatus).toBe(200);
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });
  });

  describe("approval after the waitlist", () => {
    async function review(body: object, id = SAM) {
      const { PATCH } = await import("@/app/api/admin/bookings/[id]/review/route");
      const response = await PATCH(new NextRequest(`http://localhost/api/admin/bookings/${id}/review`, {
        method: "PATCH", body: JSON.stringify({ reviewKey: await reviewCardKey(id), ...body }),
      }), { params: Promise.resolve({ id }) });
      return { status: response.status, body: await response.json() };
    }
    const approve = (id = SAM) => review({ status: "APPROVED", notifyMember: false }, id);

    async function park(when = FIRST_AFTERNOON, hand = false) {
      at(when);
      await childRate();
      const guests = [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })];
      if (when === SECOND_MORNING) guests.push(guestRow("2026-09-01", "2026-09-02"));
      await booking(SAM, { guests });
      if (hand) expect((await byHand()).httpStatus).toBe(200);
      else {
        await pass();
        expect(await accept(when === SECOND_MORNING ? "2026-09-02" : "2026-09-01")).toMatchObject({ success: true });
      }
      expect((await row(SAM)).status).toBe("AWAITING_REVIEW");
    }

    it.each([
      [SECOND_MORNING, THIRD_MORNING, false, 5000],
      [FIRST_AFTERNOON, THIRD_MORNING, true, 5000],
      [FIRST_AFTERNOON, SECOND_MORNING, false, 10000],
    ] as const)("reprices from %s at %s (hand: %s)", async (start, end, hand, priceCents) => {
      await park(start, hand);
      at(end);
      const checkIn = end === THIRD_MORNING ? "2026-09-03" : "2026-09-02";
      expect(await approve()).toMatchObject({ status: 200, body: { checkIn, checkOut: "2026-09-04", priceCents } });
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", stay: `${checkIn} to 2026-09-04`, finalPriceCents: priceCents, nightCents: priceCents });
    });

    it("tells the officer and the member what an approval took off", async () => {
      const notice = await import("@/lib/booking-review-approved-notice");
      const told = vi.spyOn(notice, "sendReviewApprovedNotice").mockResolvedValue("sent");
      at(FIRST_AFTERNOON);
      await childRate();
      await setCapacity(LODGE_A, 2);
      await booking(SAM, {
        guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), guestRow("2026-09-01", "2026-09-02", { ageTier: "CHILD" })],
      });
      await pass();
      expect(await accept("2026-09-01")).toMatchObject({ success: true });
      at(SECOND_MORNING);
      const answer = await review({ status: "APPROVED", notifyMember: true });
      expect(answer).toMatchObject({ status: 200, body: { checkIn: "2026-09-02", removedGuestCount: 1 } });
      expect(JSON.stringify(answer.body)).not.toContain("Guest Test");
      expect(told).toHaveBeenCalledWith(SAM, "", CLUB_FORMAT_TEST, undefined,
        expect.stringMatching(/^The night of 1 September has passed, so your booking is now for 2 to 4 September, for .* 1 guest whose nights have passed is no longer on this booking\.$/));
      told.mockRestore();
    });

    it("rolls back a finished release", async () => {
      await park();
      at(FOURTH_MORNING);
      const before = await stored(SAM);
      expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/decline/i) } });
      expect(await stored(SAM)).toEqual(before);
      expect((await row(SAM)).adminReviewStatus).toBe("PENDING");
    });

    it.each([true, false])("keeps a finished hand confirmation or ordinary review whole (hand: %s)", async (hand) => {
      await park(hand ? FOURTH_MORNING : FIRST_AFTERNOON, hand);
      if (!hand) await prisma.booking.update({ where: { id: SAM }, data: { waitlistRequestedCheckIn: null } });
      at(FOURTH_MORNING);
      expect((await approve()).status).toBe(200);
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", ...WHOLE });
    });

    it("keeps the review, the beds left and what changed on the record", async () => {
      await park();
      await giveBeds();
      at(SECOND_MORNING);
      expect((await approve()).status).toBe(200);
      expect(await row(SAM)).toMatchObject({ adminReviewStatus: "APPROVED", adminReviewedById: "alp1269adminm" });
      expect(await bedNights()).toEqual(["02", "03"]);
      const { metadata } = await vi.waitFor(() =>
        prisma.auditLog.findFirstOrThrow({ where: { targetId: SAM, action: "booking.review.approve" } }));
      expect(metadata).toMatchObject({
        before: { checkIn: "2026-09-01", checkOut: "2026-09-04", priceCents: 15000 },
        after: { checkIn: "2026-09-02", checkOut: "2026-09-04", priceCents: 10000 },
      });
    });

    it("keeps the accepted price when no night has passed since, whatever the rates do", async () => {
      await park();
      await childRate(9900);
      expect(await approve()).toMatchObject({ status: 200, body: { checkIn: "2026-09-01", priceCents: 15000 } });
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", ...WHOLE, askedFrom: "2026-09-01" });
    });

    it.each([["a higher rate", 9000], ["no rate at all", null]] as const)("keeps the accepted night prices, with %s today", async (_, rate) => {
      await park();
      if (rate) await childRate(rate);
      else await prisma.season.updateMany({ where: { lodgeId: LODGE_A }, data: { active: false } });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });

    it("values a night left with no stored price as an edit does, from what the guest was charged", async () => {
      await park();
      await prisma.bookingGuestNight.updateMany({
        where: { bookingGuest: { bookingId: SAM }, stayDate: day("2026-09-03") }, data: { priceCents: null, priceSource: "UNKNOWN" },
      });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 10000, nightCents: 5000 });
    });

    const PROMO = { code: "ALP1269" };
    const redeemed = async () => {
      const [redemption] = await prisma.promoRedemption.findMany({ where: { bookingId: SAM } });
      return redemption?.priceAdjustmentCents;
    };

    it.each([
      ["whose dates have ended", { percentOff: 80, validUntil: day("2026-09-01") }, {}],
      ["that was switched off", { percentOff: 80 }, { active: false }],
      ["now for members only", { percentOff: 80 }, { membersOnly: true }],
    ])("keeps an accepted code %s", async (_, promo, change) => {
      await park();
      await givePromo(SAM, promo, -12000);
      await prisma.promoCode.update({ where: PROMO, data: change });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 2000 } });
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 2000, nightCents: 10000 });
      expect(await redeemed()).toBe(-8000);
    });

    /** The code as the club has it now: given to these members. */
    const assignTo = (memberId: string) => prisma.promoCodeAssignment.create({ data: { promoCodeId: `${PREFIX}promo`, memberId } });

    it("gives the booker nothing from a code that was only another child's", async () => {
      await park();
      // Pat stays too, on the same nights, and only Pat was given the code.
      await booking(PAT, { status: "PAID", lodgeId: LODGE_B });
      const guest = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: SAM } });
      await prisma.bookingGuest.update({ where: { id: guest.id }, data: { memberId: `${SAM}m` } });
      await prisma.bookingGuest.create({
        data: { ...guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), bookingId: SAM, memberId: `${PAT}m` },
      });
      await prisma.booking.update({ where: { id: SAM }, data: { totalPriceCents: 30000, finalPriceCents: 30000 } });
      await givePromo(SAM, { percentOff: 100 }, -15000);
      await assignTo(`${PAT}m`);
      await prisma.promoRedemptionAllocation.updateMany({ where: { bookingId: SAM }, data: { memberId: `${PAT}m` } });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 10000 });
      expect(await prisma.promoRedemptionAllocation.findMany({ where: { bookingId: SAM } })).toMatchObject([{ memberId: `${PAT}m` }]);
    });

    it("keeps an open code the club has since given to someone else, when the booker is not staying", async () => {
      await park();
      await givePromo(SAM, { percentOff: 80 }, -12000);
      await booking(PAT, { status: "PAID", lodgeId: LODGE_B });
      await assignTo(`${PAT}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 2000 } });
      expect(await redeemed()).toBe(-8000);
    });

    /**
     * Sam staying beside others for three nights, at one price or one for each night,
     * on a code that took `off` cents a night from each guest it reached. One who
     * `agreed` was still to be asked when the stay was accepted, and has said yes since.
     */
    async function stayWith(party: Array<{ memberId?: string; cents: number | number[]; off?: number | number[]; agreed?: boolean }>, promo: object) {
      const each = (cents: number | number[] = 0) => (Array.isArray(cents) ? cents : [cents, cents, cents]);
      const sum = (cents: number[]) => cents.reduce((total, one) => total + one, 0);
      await park();
      await booking(PAT, { status: "PAID", lodgeId: LODGE_B });
      await prisma.bookingGuest.deleteMany({ where: { bookingId: SAM } });
      const total = sum(party.flatMap(({ cents }) => each(cents)));
      const off = sum(party.flatMap((guest) => each(guest.off)));
      const guests: Array<Prisma.BookingGuestGetPayload<{ include: { nights: true } }>> = [];
      for (const { memberId, cents, agreed } of party) {
        const row = guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" });
        guests.push(await prisma.bookingGuest.create({
          include: { nights: true },
          data: {
            ...row, bookingId: SAM, memberId,
            ...(agreed && {
              consentStatus: "CONFIRMED", consentRequestedAt: new Date(FIRST_AFTERNOON),
              consentRespondedAt: new Date("2026-09-01T06:00:00Z"), consentRespondedByMemberId: memberId,
            }),
            priceCents: sum(each(cents)),
            nights: { create: row.nights.create.map((night, index) => ({ ...night, priceCents: each(cents)[index]! })) },
          },
        }));
      }
      await prisma.booking.update({ where: { id: SAM }, data: { totalPriceCents: total, finalPriceCents: total } });
      await givePromo(SAM, { percentOff: 100, ...promo }, -off);
      const { id: promoRedemptionId, promoCodeId } = await prisma.promoRedemption.update({
        where: { bookingId_promoCodeId: { bookingId: SAM, promoCodeId: `${PREFIX}promo` } },
        data: { eligibleGuestCount: party.filter((guest) => guest.off !== undefined).length },
      });
      return {
        /** Each guest's rows, in the name of whoever benefited. */
        spent: (beneficiary: (memberId: string | null) => string) => prisma.bookingGuestNightAdjustment.createMany({
          data: guests.flatMap((guest, index) => (party[index]!.off === undefined ? [] : guest.nights.map((night, at) => ({
            kind: "PROMO" as const, amountCents: -each(party[index]!.off)[at]!, bookingGuestNightId: night.id, bookingId: SAM,
            promoRedemptionId, promoCodeId, beneficiaryMemberId: beneficiary(guest.memberId),
          })))),
        }),
        pick: (index: number) => prisma.promoRedemptionGuestTarget.create({ data: { promoRedemptionId, bookingId: SAM, bookingGuestId: guests[index]!.id } }),
      };
    }

    it("gives a friend nothing from a code only the booker and their free child were given", async () => {
      const { spent } = await stayWith([
        { memberId: `${SAM}m`, cents: 5000, off: 5000 }, { memberId: `${PAT}m`, cents: 0, off: 0 }, { cents: 5000 },
      ], {});
      await spent((memberId) => memberId!);
      await assignTo(`${SAM}m`);
      await assignTo(`${PAT}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect((await stored(SAM)).status).toBe("PAYMENT_PENDING");
    });

    it("keeps to the guest the booker picked when the code is since kept to its members' own nights", async () => {
      const { spent, pick } = await stayWith([{ memberId: `${SAM}m`, cents: 5000 }, { cents: 8000, off: 8000 }], { assignedMembersOnlyOwnNights: true });
      await spent(() => `${SAM}m`);
      await pick(1);
      await assignTo(`${SAM}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect(await redeemed()).toBe(-16000);
    });

    it("leaves a code for one guest with the friend it was spent on, whoever the club has since given it to", async () => {
      const { spent } = await stayWith([{ memberId: `${SAM}m`, cents: 5000 }, { cents: 8000, off: 4000 }], { percentOff: 50, maxGuestsPerBooking: 1 });
      await spent(() => `${SAM}m`);
      await assignTo(`${PAT}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 18000 } });
      expect(await redeemed()).toBe(-8000);
    });

    it("keeps a code to the booker's own nights when the club has since opened it to anyone", async () => {
      const { spent } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 5000 }, { cents: 5000 }], {});
      await spent(() => `${SAM}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
      expect((await stored(SAM)).status).toBe("PAYMENT_PENDING");
    });

    it("does not go back to guests picked before the code was kept to its members' own nights", async () => {
      const { spent, pick } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 5000 }, { cents: 5000 }, { cents: 5000 }], { assignedMembersOnlyOwnNights: true });
      await spent(() => `${SAM}m`);
      await pick(0);
      await pick(1);
      await assignTo(`${SAM}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 20000 } });
    });

    it("does not go back to guests picked before the code was opened to anyone", async () => {
      const { spent, pick } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 2500 }, { cents: 5000, off: 2500 }, { cents: 5000, off: 2500 }], { percentOff: 50 });
      await spent(() => `${SAM}m`);
      await pick(0);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 15000 } });
    });

    it("shares a pool of free nights with the friend again, whoever the club has since given the code to", async () => {
      const { spent } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 5000 }, { cents: 5000 }], {
        type: "FREE_NIGHTS", percentOff: null, freeNightsPerIndividual: 3, lifetimeFreeNightsCap: 3,
      });
      await prisma.promoRedemption.updateMany({ where: { bookingId: SAM }, data: { eligibleGuestCount: 2 } });
      await spent(() => `${SAM}m`);
      await assignTo(`${PAT}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 5000 } });
    });

    it.each([
      ["open to anyone", { percentOff: 50 }, 2500, [], []],
      ["for its members' own nights", { assignedMembersOnlyOwnNights: true }, 5000, [`${SAM}m`, `${PAT}m`], []],
      ["with guests picked", { assignedMembersOnlyOwnNights: false }, 5000, [`${SAM}m`], [0, 1]],
    ])("gives a guest who agreed while it waited a code %s", async (_, promo, off, members, picked) => {
      const party = [{ memberId: `${SAM}m`, cents: 5000, off }, { memberId: `${PAT}m`, cents: 5000, agreed: true }];
      const { spent, pick } = await stayWith(off === 5000 ? [...party, { cents: 5000 }] : party, promo);
      await spent(() => `${SAM}m`);
      for (const memberId of members) await assignTo(memberId);
      for (const index of picked) await pick(index);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000 } });
    });

    it("moves a code for one guest to whoever is dearest now, and the next code to the other", async () => {
      const { spent } = await stayWith([
        { memberId: `${SAM}m`, cents: 5000 }, { cents: [10000, 4000, 4000], off: [10000, 4000, 4000] },
      ], { maxGuestsPerBooking: 1 });
      await spent(() => `${SAM}m`);
      // The second code, open to anyone, took half of what the first had left.
      const { id: promoCodeId } = await prisma.promoCode.create({ data: { id: `${PREFIX}promo2`, code: "ALP1269B", type: "PERCENTAGE", percentOff: 50 } });
      const { id: promoRedemptionId } = await prisma.promoRedemption.create({ data: {
        promoCodeId, bookingId: SAM, memberId: `${SAM}m`, applicationOrder: 1, eligibleGuestCount: 1, discountCents: 7500, priceAdjustmentCents: -7500,
      } });
      await prisma.promoRedemptionAllocation.updateMany({ where: { promoRedemptionId }, data: { priceAdjustmentCents: -7500 } });
      const nights = await prisma.bookingGuestNight.findMany({ where: { bookingGuest: { bookingId: SAM, memberId: `${SAM}m` } } });
      await prisma.bookingGuestNightAdjustment.createMany({ data: nights.map((night) => ({
        kind: "PROMO" as const, amountCents: -2500, bookingGuestNightId: night.id, bookingId: SAM, promoRedemptionId, promoCodeId, beneficiaryMemberId: `${SAM}m`,
      })) });
      await prisma.booking.update({ where: { id: SAM }, data: { discountCents: 25500, promoAdjustmentCents: -25500, finalPriceCents: 7500 } });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 4000 } });
    });

    it("keeps a code for one guest with the booker it was given to, not a dearer friend, once it is open", async () => {
      const { spent } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 5000 }, { cents: 8000 }], { maxGuestsPerBooking: 1 });
      await spent(() => `${SAM}m`);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 16000 } });
    });

    const cutCode = (data: object) => prisma.promoCode.update({ where: PROMO, data });

    it.each([
      ["cut to 10%", 10, 2000, -8000],
      ["cut to 70%", 70, 2000, -8000],
      ["raised to 90%", 90, 1000, -9000],
    ])("never charges for a passed night with a code since %s", async (_, percentOff, priceCents, promoAdjustmentCents) => {
      const { spent } = await stayWith([{ memberId: `${SAM}m`, cents: 5000, off: 4000 }], { percentOff: 80 });
      await spent(() => `${SAM}m`);
      await cutCode({ percentOff });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents } });
      expect(await row(SAM)).toMatchObject({ totalPriceCents: 10000, promoAdjustmentCents, finalPriceCents: priceCents });
      expect(await redeemed()).toBe(promoAdjustmentCents);
      const rows = await prisma.bookingGuestNightAdjustment.findMany({ where: { bookingId: SAM } });
      expect(rows.map(({ amountCents }) => amountCents)).toEqual([promoAdjustmentCents / 2, promoAdjustmentCents / 2]);
    });

    it("cuts the whole discount to fit when no row says which night it came off", async () => {
      await park();
      await givePromo(SAM, { percentOff: 80 }, -12000);
      await cutCode({ percentOff: 10 });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 3000 } });
      expect(await row(SAM)).toMatchObject({ totalPriceCents: 10000, promoAdjustmentCents: -7000, finalPriceCents: 3000 });
      expect(await redeemed()).toBe(-7000);
    });

    it("gives a member who has left their use of a cut code back", async () => {
      const { spent } = await stayWith([
        { memberId: `${SAM}m`, cents: 5000, off: 4000 }, { memberId: `${PAT}m`, cents: 5000, off: 4000 },
      ], { percentOff: 80, maxUsesPerMember: 1 });
      await spent((memberId) => memberId!);
      await assignTo(`${SAM}m`);
      await assignTo(`${PAT}m`);
      // Pat stays the first night only: $40 was accepted, $30 of it Sam's.
      const pat = { memberId: `${PAT}m`, bookingId: SAM };
      await prisma.bookingGuestNight.deleteMany({ where: { bookingGuest: pat, stayDate: { gt: day("2026-09-01") } } });
      await prisma.bookingGuest.updateMany({ where: pat, data: { stayEnd: day("2026-09-02"), priceCents: 5000 } });
      const cents = { discountCents: 16000, priceAdjustmentCents: -16000 };
      const redemption = await prisma.promoRedemption.update({ where: { bookingId_promoCodeId: { bookingId: SAM, promoCodeId: `${PREFIX}promo` } }, data: cents });
      await prisma.promoRedemptionAllocation.deleteMany({ where: { bookingId: SAM } });
      await prisma.promoRedemptionAllocation.createMany({ data: [[SAM, 12000], [PAT, 4000]].map(([who, off]) => ({
        promoRedemptionId: redemption.id, promoCodeId: redemption.promoCodeId, bookingId: SAM, memberId: `${who}m`,
        discountCents: Number(off), priceAdjustmentCents: -Number(off),
      })) });
      await prisma.booking.update({ where: { id: SAM }, data: { totalPriceCents: 20000, discountCents: 16000, promoAdjustmentCents: -16000, finalPriceCents: 4000 } });
      await cutCode({ percentOff: 10, currentRedemptions: 2 });
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 2000, removedGuestCount: 1 } });
      expect(await prisma.promoRedemptionAllocation.findMany({ where: { bookingId: SAM } }))
        .toMatchObject([{ memberId: `${SAM}m`, priceAdjustmentCents: -8000 }]);
      expect(await prisma.promoCode.findUniqueOrThrow({ where: PROMO })).toMatchObject({ currentRedemptions: 1 });
    });

    const twoFreeNights = () => givePromo(SAM, { type: "FREE_NIGHTS", percentOff: null, freeNightsPerIndividual: 2 }, -10000);
    const ledger = async (id = SAM) => (await prisma.bookingLedgerLine.findMany({ where: { bookingId: id } })).length;

    // An invited adult agreed after joining the waitlist, which leaves the review open (ALP-1276, `INV-MOD-013`).
    it.each([
      ["accepted before the hold days", "2026-08-20T00:00:00Z", false],
      ["accepted inside them", "2026-08-30T00:00:00Z", false],
      ["confirmed by hand", "2026-08-30T00:00:00Z", true],
    ] as const)("parks a party with an adult while its review is open, with its beds: %s", async (_name, when, hand) => {
      at(when);
      await childRate();
      await setCapacity(LODGE_A, 2);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), guestRow("2026-09-01", "2026-09-04")] });
      await prisma.booking.update({ where: { id: SAM }, data: {
        requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: "no adult", memberReviewJustification: "Pat has been asked",
      } });
      if (hand) expect((await byHand()).httpStatus).toBe(200);
      else {
        await pass();
        expect(await accept("2026-09-01")).toMatchObject({ success: true });
      }
      expect(await row(SAM)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING", adminReviewReason: "no adult", nonMemberHoldUntil: null });
      const { checkCapacityForGuestRanges } = await import("@/lib/capacity");
      const stay = { memberId: null, stayStart: day("2026-09-01"), stayEnd: day("2026-09-04") };
      expect((await checkCapacityForGuestRanges(LODGE_A, stay.stayStart, stay.stayEnd, [stay])).available).toBe(false);
      at(SECOND_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { checkIn: "2026-09-02", priceCents: 20000 } });
      expect(await row(SAM)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 20000 });
    });

    /** Pat, a guest on Sam's booking, takes themselves off. */
    async function takeSelfOff(guestId: string) {
      const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");
      const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
      const journal = await resolveBookingMoneyPostingContext();
      await prisma.$transaction((tx) => removeBookingGuestInTransaction({
        tx, bookingId: SAM, guestId, actorMemberId: `${PAT}m`, actorRole: "USER",
        subscriptionLockoutMode: "NO_BLOCK", yearEndMonth: 3, today: day("2026-08-30"), format: CLUB_FORMAT_TEST, journal,
      }), { timeout: 20_000 });
    }

    // An invited adult has agreed, so nobody left trips the no-adult rule. The review must stay, or nobody can decide it.
    it("still lets an officer decide a parked party once its only child has left", async () => {
      at("2026-08-30T00:00:00Z");
      await childRate();
      await setCapacity(LODGE_A, 2);
      await booking(PAT, { status: "PAID", checkIn: "2026-10-01", checkOut: "2026-10-02" }); // makes the child's member exist
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), guestRow("2026-09-01", "2026-09-04")] });
      await prisma.booking.update({ where: { id: SAM }, data: { requiresAdminReview: true, adminReviewStatus: "PENDING", memberReviewJustification: "Pat has been asked" } });
      const child = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: SAM, ageTier: "CHILD" } });
      await prisma.bookingGuest.update({ where: { id: child.id }, data: { memberId: `${PAT}m` } });
      await pass();
      expect(await accept("2026-09-01")).toMatchObject({ success: true });
      await takeSelfOff(child.id);
      expect(await row(SAM)).toMatchObject({ status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING", finalPriceCents: 15000 });
      expect((await approve()).status).toBe(200);
      expect(await row(SAM)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED", finalPriceCents: 15000 });
    });

    it("books a stay that comes to nothing, as an accept does", async () => {
      const notice = await import("@/lib/booking-review-approved-notice");
      const told = vi.spyOn(notice, "sendReviewApprovedNotice").mockResolvedValue("sent");
      await park();
      await giveBeds();
      await twoFreeNights();
      at(SECOND_MORNING);
      expect(await review({ status: "APPROVED" })).toMatchObject({ status: 200, body: { priceCents: 0, booked: true, creditReturnedCents: 0 } });
      expect(await stored(SAM)).toMatchObject({ status: "PAID", ...SHORTENED, finalPriceCents: 0 });
      expect(await prisma.payment.findUnique({ where: { bookingId: SAM } })).toMatchObject({ amountCents: 0, status: "SUCCEEDED" });
      expect(await ledger()).toBeGreaterThan(0);
      expect(await bedNights()).toEqual(["02", "03"]);
      expect(email.sendBookingConfirmedEmail).toHaveBeenCalledTimes(1);
      expect(told).toHaveBeenCalledTimes(1);
      told.mockRestore();
      // The next pass has no bed to offer.
      await booking(PAT, { checkIn: "2026-09-02" });
      expect(await pass(LODGE_A, "2026-09-02")).toEqual({ offeredBookingId: null });
    });

    it("refuses to book a free stay the lodge has no bed for, and changes nothing", async () => {
      await park();
      await twoFreeNights();
      await setCapacity(LODGE_A, 0);
      at(SECOND_MORNING);
      const before = await stored(SAM);
      expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no bed.*nothing was changed/i) } });
      expect(await stored(SAM)).toEqual(before);
      expect(await row(SAM)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING" });
      expect(await redeemed()).toBe(-10000);
      expect(await prisma.payment.count({ where: { bookingId: SAM } })).toBe(0);
      expect(await ledger()).toBe(0);
    });

    it("books a stay an officer let in over capacity", async () => {
      await park();
      await twoFreeNights();
      await setCapacity(LODGE_A, 0);
      await prisma.booking.update({ where: { id: SAM }, data: { capacityOverriddenAt: new Date() } });
      at(SECOND_MORNING);
      expect((await approve()).status).toBe(200);
      expect((await row(SAM)).status).toBe("PAID");
    });

    const applyCredit = async (cents: number) => {
      await prisma.memberCredit.createMany({ data: [
        { memberId: `${SAM}m`, amountCents: cents, type: "ADMIN_ADJUSTMENT", description: "Goodwill" },
        { memberId: `${SAM}m`, amountCents: -cents, type: "BOOKING_APPLIED", description: "Applied to the booking", appliedToBookingId: SAM },
      ] });
    };
    const balance = async () =>
      (await prisma.memberCredit.aggregate({ where: { memberId: `${SAM}m` }, _sum: { amountCents: true } }))._sum.amountCents;

    it("gives back the credit above the new price, and books the stay it covers", async () => {
      await park();
      await applyCredit(12000);
      at(THIRD_MORNING);
      expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 5000, booked: true, creditReturnedCents: 7000 } });
      expect(await balance()).toBe(7000);
      expect(await stored(SAM)).toMatchObject({ status: "PAID", finalPriceCents: 5000 });
      expect(await prisma.payment.findUnique({ where: { bookingId: SAM } })).toMatchObject({ amountCents: 0, creditAppliedCents: 5000 });
      const { metadata } = await vi.waitFor(() =>
        prisma.auditLog.findFirstOrThrow({ where: { targetId: SAM, action: "booking.review.approve" } }));
      expect(metadata).toMatchObject({ refundedExcessCreditCents: 7000 });
    });

    it("leaves credit below the new price alone", async () => {
      await park();
      await applyCredit(3000);
      at(SECOND_MORNING);
      expect((await approve()).status).toBe(200);
      expect(await balance()).toBe(0);
      expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 10000 });
    });

    it.each([
      ["a bank transfer", { source: "INTERNET_BANKING" as const }],
      ["an invoice", { xeroInvoiceId: "alp1269invoice" }],
      ["a payment", { status: "SUCCEEDED" as const }],
    ])("refuses to lower a price already on %s", async (_, over) => {
      await park();
      await prisma.payment.create({ data: { bookingId: SAM, amountCents: 15000, status: "PENDING", ...over } });
      at(SECOND_MORNING);
      const before = await stored(SAM);
      expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/nothing was changed. decline this booking, then make a new one/i) } });
      expect(await stored(SAM)).toEqual(before);
      expect((await row(SAM)).adminReviewStatus).toBe("PENDING");
    });

    // ALP-1362 (`INV-MOD-013`): a full lodge never keeps someone who is leaving, so the review opens with the status as it was and no beds.
    describe("a stay whose review opened again in a full lodge, so it was not parked", () => {
      const OTHERS = `${PREFIX}others`;
      const LEFT_OPEN = { status: "PAYMENT_PENDING", adminReviewStatus: "PENDING" };

      /** Approved and waiting for payment, an adult joins, the lodge fills, and the adult takes themselves off. */
      async function reopenUnparked() {
        await park("2026-08-30T00:00:00Z"); // a member cannot edit a stay that has begun
        expect((await approve()).status).toBe(200);
        await setCapacity(LODGE_A, 2);
        const { modifyBookingBatch } = await import("@/lib/booking-batch-modification-service");
        const { requireCalendarDate } = await import("@/lib/club-time");
        await modifyBookingBatch({
          bookingId: SAM, actor: { id: `${SAM}m`, role: "USER" }, ipAddress: "127.0.0.1",
          input: { addGuests: [{ firstName: "Pat", lastName: "Test", ageTier: "ADULT", isMember: false }] },
          todayAtClub: requireCalendarDate("2026-08-30"), format: CLUB_FORMAT_TEST,
        });
        expect(await row(SAM)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false, finalPriceCents: 30000 });
        await booking(OTHERS, { status: "PAID", guests: [guestRow("2026-09-01", "2026-09-04"), guestRow("2026-09-01", "2026-09-04")] });
        await booking(PAT, { status: "PAID", checkIn: "2026-10-01", checkOut: "2026-10-02" }); // makes Pat's member exist
        const adult = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: SAM, ageTier: "ADULT" } });
        await prisma.bookingGuest.update({ where: { id: adult.id }, data: { memberId: `${PAT}m` } });
        await takeSelfOff(adult.id);
        expect(await row(SAM)).toMatchObject({ ...LEFT_OPEN, requiresAdminReview: true });
        expect(await stored(SAM)).toMatchObject({ ...WHOLE, askedFrom: "2026-09-01" });
      }
      const freeTheLodge = () => prisma.booking.update({ where: { id: OTHERS }, data: { status: "CANCELLED" } });

      it("is approved for the nights left, at $100.00", async () => {
        await reopenUnparked();
        at(SECOND_MORNING);
        expect(await approve()).toMatchObject({ status: 200, body: { checkIn: "2026-09-02", priceCents: 10000, booked: false } });
        expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
      });

      it("keeps the accepted price when no night has passed", async () => {
        await reopenUnparked();
        expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 15000, booked: false } });
        expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...WHOLE, askedFrom: "2026-09-01" });
      });

      const holdNonMembers = () => prisma.booking.update({ where: { id: SAM }, data: { status: "PENDING", nonMemberHoldUntil: day("2026-08-31") } });

      it("is booked, with no hold left, when it was on hold for its non-members and owes nothing", async () => {
        await reopenUnparked();
        await holdNonMembers();
        await applyCredit(10000);
        await freeTheLodge();
        at(SECOND_MORNING);
        expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000, booked: true } });
        expect(await row(SAM)).toMatchObject({ status: "PAID", nonMemberHoldUntil: null });
      });

      it("keeps a hold on its non-members while it is cut", async () => {
        await reopenUnparked();
        await holdNonMembers();
        at(SECOND_MORNING);
        expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 10000, booked: false } });
        expect(await stored(SAM)).toEqual({ status: "PENDING", ...SHORTENED });
      });

      it("cancels a card payment still open at the old price", async () => {
        const settlement = await import("@/lib/booking-modification-settlement");
        // The queued cancellation is what is proved; running it would call Stripe.
        const drained = vi.spyOn(settlement, "drainSupersededPrimaryIntents").mockResolvedValue(undefined);
        await reopenUnparked();
        await prisma.payment.create({ data: { bookingId: SAM, amountCents: 15000, status: "PENDING", stripePaymentIntentId: "pi_alp1362", transactions: {
          create: { kind: "PRIMARY", source: "STRIPE", status: "PENDING", amountCents: 15000, stripePaymentIntentId: "pi_alp1362" },
        } } });
        at(SECOND_MORNING);
        expect((await approve()).status).toBe(200);
        expect(await prisma.paymentRecoveryOperation.findMany({ where: { bookingId: SAM } })).toMatchObject([{ type: "CANCEL_PAYMENT_INTENT", paymentIntentId: "pi_alp1362" }]);
        expect(drained).toHaveBeenLastCalledWith({ bookingId: SAM, supersededPrimaryPaymentIntents: [expect.anything()] });
        expect((await row(SAM)).finalPriceCents).toBe(10000);
        drained.mockRestore();
      });

      it.each([
        ["credit covers it", () => applyCredit(12000), { priceCents: 5000, creditReturnedCents: 7000 }],
        ["its nights left are free", twoFreeNights, { priceCents: 0, creditReturnedCents: 0 }],
      ] as const)("is booked only once the lodge has a bed, when %s", async (_, pay, expected) => {
        await reopenUnparked();
        await pay();
        at(THIRD_MORNING);
        const [before, credit] = [await stored(SAM), await balance()];
        expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no bed.*nothing was changed/i) } });
        expect(await stored(SAM)).toEqual(before);
        expect(await row(SAM)).toMatchObject(LEFT_OPEN);
        expect(await balance()).toBe(credit);
        expect(await prisma.payment.count({ where: { bookingId: SAM } })).toBe(0);
        await freeTheLodge();
        expect(await approve()).toMatchObject({ status: 200, body: { ...expected, booked: true } });
        expect(await stored(SAM)).toMatchObject({ status: "PAID", stay: "2026-09-03 to 2026-09-04", finalPriceCents: expected.priceCents });
        expect(await balance()).toBe(expected.creditReturnedCents || null);
        expect(await ledger()).toBeGreaterThan(0);
      });

      it("cannot be approved once every night has passed", async () => {
        await reopenUnparked();
        at(FOURTH_MORNING);
        expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/decline/i) } });
        expect(await row(SAM)).toMatchObject(LEFT_OPEN);
      });
    });

    // ALP-1324 (`INV-MOD-065`): held for review with no mark from the waitlist, so nothing is repriced.
    describe("a stay not held from the waitlist", () => {
      /** Parked with no mark, as a direct booking is; `free` sells its nights at $0. */
      async function parkUnmarked({ free = true } = {}) {
        at(FIRST_AFTERNOON);
        await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
        if (free) {
          await prisma.bookingGuestNight.updateMany({ where: { bookingGuest: { bookingId: SAM } }, data: { priceCents: 0 } });
          await prisma.bookingGuest.updateMany({ where: { bookingId: SAM }, data: { priceCents: 0 } });
        }
        await prisma.booking.update({ where: { id: SAM }, data: {
          status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING",
          ...(free && { totalPriceCents: 0, finalPriceCents: 0 }),
        } });
      }
      const FREE = { ...WHOLE, finalPriceCents: 0, nightCents: 0 };
      const payment = () => prisma.payment.findUnique({ where: { bookingId: SAM } });

      it("books a finished free stay confirmed by hand while its review was open, with no bed asked for", async () => {
        at(FOURTH_MORNING);
        await setCapacity(LODGE_A, 2);
        await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" }), guestRow("2026-09-01", "2026-09-04")] });
        await givePromo(SAM, { percentOff: 100 }, -30000);
        await prisma.booking.update({ where: { id: SAM }, data: { requiresAdminReview: true, adminReviewStatus: "PENDING" } });
        expect((await byHand()).httpStatus).toBe(200);
        expect(await row(SAM)).toMatchObject({ status: "AWAITING_REVIEW", waitlistRequestedCheckIn: null, finalPriceCents: 0 });
        await setCapacity(LODGE_A, 0);
        expect(await approve()).toMatchObject({ status: 200, body: { checkIn: "2026-09-01", booked: true } });
        expect(await stored(SAM)).toMatchObject({ status: "PAID", stay: WHOLE.stay, finalPriceCents: 0 });
        expect(await payment()).toMatchObject({ amountCents: 0, status: "SUCCEEDED" });
        expect(await ledger()).toBeGreaterThan(0);
      });

      it("books one part way through whole, asking for beds only on the nights left", async () => {
        await parkUnmarked();
        // Somebody else had the only bed on the night that has passed.
        await booking(PAT, { status: "PAID", checkOut: "2026-09-02" });
        at(SECOND_MORNING);
        expect(await review({ status: "APPROVED" })).toMatchObject({ status: 200, body: { checkIn: "2026-09-01", removedGuestCount: 0, booked: true } });
        expect(await stored(SAM)).toEqual({ status: "PAID", ...FREE });
        expect(email.sendBookingConfirmedEmail).toHaveBeenCalledTimes(1);
      });

      it("refuses one the lodge has no bed for, and changes nothing", async () => {
        await parkUnmarked();
        await setCapacity(LODGE_A, 0);
        expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/no bed.*nothing was changed/i) } });
        expect(await stored(SAM)).toEqual({ status: "AWAITING_REVIEW", ...FREE });
        expect((await row(SAM)).adminReviewStatus).toBe("PENDING");
        expect(await payment()).toBeNull();
        expect(await ledger()).toBe(0);
      });

      it("refuses one while another booking holds the whole lodge, and says that is why", async () => {
        await parkUnmarked();
        await setCapacity(LODGE_A, 5);
        await booking(PAT, { status: "PAID", checkIn: "2026-09-03" });
        await prisma.booking.update({ where: { id: PAT }, data: { wholeLodgeHold: true } });
        expect(await approve()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/another booking holds the whole lodge.*nothing was changed\. clear that hold/i) } });
        expect(await stored(SAM)).toEqual({ status: "AWAITING_REVIEW", ...FREE });
        await prisma.booking.update({ where: { id: PAT }, data: { wholeLodgeHold: false } });
        expect(await approve()).toMatchObject({ status: 200, body: { booked: true } });
      });

      it("books one its credit covers, and gives the rest back", async () => {
        await parkUnmarked({ free: false });
        await applyCredit(18000);
        expect(await approve()).toMatchObject({ status: 200, body: { priceCents: 15000, booked: true, creditReturnedCents: 3000 } });
        expect(await balance()).toBe(3000);
        expect(await payment()).toMatchObject({ amountCents: 0, creditAppliedCents: 15000, status: "SUCCEEDED" });
        expect((await row(SAM)).status).toBe("PAID");
      });

      it("leaves one with something to pay waiting for its payment", async () => {
        await parkUnmarked({ free: false });
        await applyCredit(14999);
        const answer = await approve();
        expect(answer.status).toBe(200);
        expect(answer.body).not.toHaveProperty("booked");
        expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...WHOLE });
        expect(await payment()).toBeNull();
      });

      it.each(["convertedBookingId", "heldBookingId"] as const)("leaves a booking request's own booking to the request (%s)", async (link) => {
        await parkUnmarked();
        await prisma.bookingRequest.create({ data: {
          id: `${PREFIX}request`, [link]: SAM, lodgeId: LODGE_A, contactFirstName: "Rae", contactLastName: "Test", contactEmail: "alp1269rae@example.invalid",
          checkIn: day("2026-09-01"), checkOut: day("2026-09-04"), guests: [],
        } });
        const answer = await approve();
        expect(answer.status).toBe(200);
        expect(answer.body).not.toHaveProperty("booked");
        expect((await row(SAM)).status).toBe("PAYMENT_PENDING");
        expect(await payment()).toBeNull();
      });

      it("books once when two officers approve at the same moment", async () => {
        await parkUnmarked();
        const answers = await Promise.all([approve(), approve()]);
        expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect((await row(SAM)).status).toBe("PAID");
        expect(await prisma.payment.count({ where: { bookingId: SAM } })).toBe(1);
      });
    });

    it("books a free stay accepted at another lodge once it is approved", async () => {
      await setCapacity(LODGE_A, 0);
      await setCapacity(LODGE_B, 1);
      await childRate(0, LODGE_B);
      await childRate();
      at(FIRST_AFTERNOON);
      await booking(SAM, { alternate: LODGE_B, guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({ where: { id: SAM }, data: { memberReviewJustification: "Their parents are next door" } });
      await pass(LODGE_B);
      const { newBookingId } = await accept("2026-09-01");
      expect(await stored(newBookingId!)).toMatchObject({ status: "AWAITING_REVIEW", finalPriceCents: 0 });
      expect((await approve(newBookingId!)).status).toBe(200);
      expect(await stored(newBookingId!)).toMatchObject({ status: "PAID", finalPriceCents: 0 });
      expect(await ledger(newBookingId!)).toBeGreaterThan(0);
    });

    it("books a party an officer approved without a written reason, for the club to review there", async () => {
      await setCapacity(LODGE_A, 0);
      await setCapacity(LODGE_B, 1);
      await childRate(NIGHT_CENTS, LODGE_B);
      await childRate();
      at(FIRST_AFTERNOON);
      await booking(SAM, { alternate: LODGE_B, guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({
        where: { id: SAM }, data: { requiresAdminReview: true, adminReviewStatus: "APPROVED", memberReviewJustification: null },
      });
      await pass(LODGE_B);
      const accepted = await accept("2026-09-01");
      expect(accepted).toMatchObject({ success: true });
      expect(await row(accepted.newBookingId!)).toMatchObject({
        status: "AWAITING_REVIEW", adminReviewStatus: "PENDING",
        memberReviewJustification: "Automatic: no adult has agreed to stay at this lodge, and the waitlist entry had no written reason.",
      });
    });

    it("lets the officer decline a stay that finished while it waited", async () => {
      await park();
      at(FOURTH_MORNING);
      expect((await approve()).status).toBe(409);
      expect((await review({ status: "REJECTED", adminNotes: "Finished", notifyMember: false })).status).toBe(200);
      expect((await row(SAM)).status).toBe("CANCELLED");
    });

    it("reprices a party that parked at another lodge", async () => {
      await setCapacity(LODGE_A, 0);
      await setCapacity(LODGE_B, 1);
      await childRate(NIGHT_CENTS, LODGE_B);
      await childRate();
      at(FIRST_AFTERNOON);
      await booking(SAM, { alternate: LODGE_B, guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({ where: { id: SAM }, data: { memberReviewJustification: "Their parents are next door" } });
      await pass(LODGE_B);
      const { newBookingId } = await accept("2026-09-01");
      expect(await stored(newBookingId!)).toMatchObject({ status: "AWAITING_REVIEW", ...WHOLE, askedFrom: "2026-09-01" });
      at(SECOND_MORNING);
      expect(await approve(newBookingId!)).toMatchObject({ status: 200, body: { checkIn: "2026-09-02", priceCents: 10000 } });
      expect(await stored(newBookingId!)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });

    // ALP-1356 (`INV-MOD-057`): a cancelled booking has no review left to decide.
    it("refuses to approve a booking already cancelled, and changes nothing", async () => {
      await park();
      at(SECOND_MORNING);
      expect((await cancelBooking(SAM, `${SAM}m`, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST)).status).toBe(200);
      const before = await stored(SAM);
      expect((await approve()).status).toBe(409);
      expect(await stored(SAM)).toEqual(before);
      expect(await row(SAM)).toMatchObject({ status: "CANCELLED", adminReviewStatus: "PENDING" });
    });

    it("does not revive a cancelled booking", async () => {
      await park();
      at(SECOND_MORNING);
      const [approval, cancellation] = await Promise.all([approve(), cancelBooking(SAM, `${SAM}m`, "MEMBER", "127.0.0.1", CLUB_FORMAT_TEST)]);
      expect([200, 409]).toContain(approval.status);
      if (cancellation.status === 200) expect((await row(SAM)).status).toBe("CANCELLED");
      else {
        expect(cancellation.status).toBe(409);
        expect(approval.status).toBe(200);
        expect(await stored(SAM)).toMatchObject({ status: "PAYMENT_PENDING", ...SHORTENED });
      }
    });
  });

  describe("confirmed by hand", () => {
    it("clears the previous decision when asking again", async () => {
      at(FIRST_AFTERNOON);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { ageTier: "CHILD" })] });
      await prisma.booking.update({ where: { id: SAM }, data: {
        adminReviewStatus: "REJECTED", adminReviewNotes: "Declined", adminReviewedById: "alp1269adminm", adminReviewedAt: new Date(),
      } });
      expect((await byHand()).httpStatus).toBe(200);
      expect(await row(SAM)).toMatchObject({ adminReviewStatus: "PENDING", adminReviewNotes: null, adminReviewedById: null, adminReviewedAt: null });
    });

    it("books only the nights left, at $100.00", async () => {
      at(SECOND_MORNING);
      await booking(SAM);
      await booking(`${PREFIX}full`, { checkOut: "2026-09-02", status: "PAID" });
      expect(await byHand()).toMatchObject({ httpStatus: 200, body: { status: "PAYMENT_PENDING", overbooked: false } });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...SHORTENED });
    });

    it("says how many guests came off", async () => {
      at(SECOND_MORNING);
      await setCapacity(LODGE_A, 2);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04"), guestRow("2026-09-01", "2026-09-02")] });
      expect(await byHand()).toMatchObject({ httpStatus: 200, body: { removedGuestCount: 1 } });
    });

    it("still confirms a stay that has finished, whole", async () => {
      at(FOURTH_MORNING);
      await booking(SAM);
      expect(await byHand()).toMatchObject({ httpStatus: 200, body: { unpaidFinishedStay: true } });
      expect(await stored(SAM)).toEqual({ status: "PAYMENT_PENDING", ...WHOLE });
    });

    it("changes nothing when the nights left have no price, and says so", async () => {
      at(SECOND_MORNING);
      await booking(SAM, { guests: [guestRow("2026-09-01", "2026-09-04", { unpriced: true })] });
      expect(await byHand()).toMatchObject({ httpStatus: 409, body: { code: "NIGHTS_LEFT_UNPRICED", error: expect.stringContaining("stored price") } });
      expect(await stored(SAM)).toMatchObject({ status: "WAITLISTED", stay: WHOLE.stay, nights: WHOLE.nights });
    });
  });
});
