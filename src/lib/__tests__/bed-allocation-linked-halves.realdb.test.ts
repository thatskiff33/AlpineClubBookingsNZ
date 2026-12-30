/**
 * Real-PostgreSQL proofs that the two halves of one split booking share an
 * adult for automatic beds (ALP-1354, `INV-CAP-009`).
 *
 * A mixed party booked beyond the hold window is stored as two linked bookings
 * (#738): the members' half, and a provisional half for the non-members. The
 * first case makes that pair through the real `POST /api/bookings`; the others
 * write the shapes directly and run the real lifecycle.
 *
 * Why a real database: which bookings are loaded, locked and written is a
 * property of the queries, and the pair is made inside one transaction where the
 * member's half is placed before the non-member's half exists.
 *
 * Ordinary Vitest runs skip the file. CI runs it in `realdb-all`.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

/** The one shared doubles: the LAST file to register a factory wins, so every realdb file registers these same ones. */
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-1354-";
const OWNER = `${PREFIX}owner`;
const OTHER_OWNER = `${PREFIX}other`;
const MEMBERS = [OWNER, OTHER_OWNER];
const LODGE = `${PREFIX}lodge`;
/** Two rooms, so "the same room" is a choice the planner makes. */
const ROOMS = [`${PREFIX}room-a`, `${PREFIX}room-b`];

/** Beyond the seven-day hold window; today is frozen at 1 July 2026. */
const NIGHTS = ["2026-08-07", "2026-08-08", "2026-08-09"];
const CHECK_OUT = "2026-08-10";
const day = (value: string) => new Date(`${value}T00:00:00.000Z`);
const nightAfter = (value: string) => new Date(day(value).getTime() + 86_400_000);

const COMPLETE_PROFILE = {
  phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100", dateOfBirth: day("1980-01-01"),
  streetAddressLine1: "1 Test Road", streetCity: "Ohakune", streetRegion: "Manawatu-Whanganui", streetPostalCode: "4625", streetCountry: "New Zealand",
  postalAddressLine1: "1 Test Road", postalCity: "Ohakune", postalRegion: "Manawatu-Whanganui", postalPostalCode: "4625", postalCountry: "New Zealand",
  onboardingConfirmedAt: day("2026-06-01"), profileCompletedAt: day("2026-06-01"), detailsConfirmedAt: day("2026-06-01"),
};

let prisma: PrismaClient;
let bookingsRoute: typeof import("@/app/api/bookings/route");
let lifecycle: typeof import("@/lib/bed-allocation-lifecycle");
let board: typeof import("@/lib/bed-allocation-board");
let autoAllocate: typeof import("@/lib/bed-allocation-auto-allocate");
let move: typeof import("@/lib/bed-allocation-move");
let savedModules: { bedAllocation: boolean } | null = null;

const RANGE = { from: day(NIGHTS[0]!), to: day(CHECK_OUT), fromDate: NIGHTS[0]!, toDate: CHECK_OUT };

type Tier = "ADULT" | "CHILD";

/** Writes one booking and its guests, without placing anybody. */
async function seed(
  name: string,
  guests: Array<{ name: string; tier: Tier; nights?: string[] }>,
  fields: Partial<Prisma.BookingUncheckedCreateInput> = {},
) {
  const id = `${PREFIX}${name}`;
  await prisma.booking.create({
    data: {
      id, memberId: OWNER, lodgeId: LODGE, checkIn: day(NIGHTS[0]!), checkOut: day(CHECK_OUT),
      status: "PAID", totalPriceCents: 0, finalPriceCents: 0, ...fields,
      guests: {
        create: guests.map(({ name: guest, tier, nights = NIGHTS }) => ({
          id: `${PREFIX}${guest}`, firstName: guest, lastName: "Guest", ageTier: tier, isMember: false, priceCents: 0,
          stayStart: day(nights[0]!), stayEnd: nightAfter(nights.at(-1)!),
          nights: { create: nights.map((night) => ({ stayDate: day(night), priceCents: 0, priceSource: "SOLD" as const })) },
        })),
      },
    },
  });
  return id;
}

const place = (bookingId: string) => lifecycle.reconcileBedAllocationsForBooking({ bookingId });

/** The provisional non-member half of `parentBookingId`. */
const nonMemberHalfOf = (parentBookingId: string) =>
  ({ parentBookingId, status: "PENDING", hasNonMembers: true }) as const;

/** Each night a guest has a bed, with the room. */
async function bedsOf(guest: string): Promise<Array<[string, string]>> {
  const rows = await prisma.bedAllocation.findMany({ where: { bookingGuestId: guest }, orderBy: { stayDate: "asc" } });
  return rows.map((row) => [row.stayDate.toISOString().slice(0, 10), row.roomId]);
}
const nightsOf = async (guest: string) => (await bedsOf(`${PREFIX}${guest}`)).map(([night]) => night);

/** What the officer's reviewed move of `guest`'s whole stay to a bed in `roomId` is refused for. */
async function reviewMove(guest: string, roomId: string) {
  const anchor = await prisma.bedAllocation.findFirstOrThrow({ where: { bookingGuestId: `${PREFIX}${guest}` }, orderBy: { stayDate: "asc" } });
  const request = { anchorAllocationId: anchor.id, destinationBedId: `${roomId}-bed-1`, scope: "BOOKING_GUEST" } as const;
  const preview = await move.previewBedAllocationMove(request);
  return { request: { ...request, previewDigest: preview.digest }, refusals: preview.conflicts.map((conflict) => [conflict.stayDate, conflict.code]) };
}

const dashboard = () => board.getBedAllocationDashboard({ range: RANGE, lodgeId: LODGE });

/** Why the board says each of a guest's nights has no automatic bed. */
async function reasonsFor(guest: string) {
  const { suggestedUnallocatedGuestNights } = await dashboard();
  return suggestedUnallocatedGuestNights
    .filter((row) => row.bookingGuestId === `${PREFIX}${guest}`)
    .map((row) => [row.stayDate, row.reason]);
}

/** A third bed in each room, for one case; `cleanCase` takes it away again. */
const addThirdBeds = () =>
  prisma.lodgeBed.createMany({ data: ROOMS.map((roomId) => ({ id: `${roomId}-bed-2`, roomId, name: "Bed 2", sortOrder: 2 })) });

/** Puts `guest` in one bed for every night, as the planner would or by an officer's hand. */
async function putInBed(bookingId: string, guest: string, roomId: string, bed: number, source: "AUTO" | "MANUAL" = "AUTO") {
  await prisma.bedAllocation.createMany({
    data: NIGHTS.map((night) => ({ bookingId, bookingGuestId: `${PREFIX}${guest}`, roomId, bedId: `${roomId}-bed-${bed}`, stayDate: day(night), source })),
  });
}

/** Every night a child is in a room with an adult from another party. */
async function childrenWithStrangers() {
  const rows = await prisma.bedAllocation.findMany({
    where: { booking: { lodgeId: LODGE } },
    include: { bookingGuest: { select: { ageTier: true } }, booking: { select: { id: true, parentBookingId: true } } },
    orderBy: [{ stayDate: "asc" }, { bookingGuestId: "asc" }],
  });
  const partyOf = (row: (typeof rows)[number]) => row.booking.parentBookingId ?? row.booking.id;
  return rows.flatMap((child) =>
    child.bookingGuest.ageTier === "ADULT" ? [] : rows
      .filter((adult) => adult.bookingGuest.ageTier === "ADULT" && adult.roomId === child.roomId && +adult.stayDate === +child.stayDate && partyOf(adult) !== partyOf(child))
      .map((adult) => [child.stayDate.toISOString().slice(0, 10), child.bookingGuestId, adult.bookingGuestId]));
}

async function cleanCase() {
  const rows = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } });
  const ids = rows.map((row) => row.id);
  const ofBooking = { bookingId: { in: ids } };
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.bedAllocation.deleteMany({ where: ofBooking });
  await prisma.lodgeBed.deleteMany({ where: { id: { in: ROOMS.map((roomId) => `${roomId}-bed-2`) } } });
  await prisma.bookingEvent.deleteMany({ where: ofBooking });
  await prisma.auditLog.deleteMany({ where: { targetId: { in: ids } } });
  await prisma.payment.deleteMany({ where: ofBooking });
  await prisma.booking.deleteMany({ where: { id: { in: ids }, parentBookingId: { not: null } } });
  await prisma.booking.deleteMany({ where: { id: { in: ids } } });
  await prisma.bookingCreateRequest.deleteMany({ where: { requestedById: { in: MEMBERS } } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: { in: MEMBERS } } });
  // This address's allowance, or the twentieth run in an hour on one database is refused.
  await prisma.rateLimitCounter.deleteMany({ where: { id: "booking-create:198.51.100.54" } });
}

async function cleanFixtures() {
  await cleanCase();
  await prisma.bedAllocationSettings.deleteMany({ where: { id: LODGE } });
  await prisma.lodgeBed.deleteMany({ where: { roomId: { in: ROOMS } } });
  await prisma.lodgeRoom.deleteMany({ where: { id: { in: ROOMS } } });
  await prisma.season.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.lodgeSettings.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.seasonalMembershipAssignment.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: { in: MEMBERS } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: { in: MEMBERS } }, { subjectMemberId: { in: MEMBERS } }] } });
  await prisma.member.deleteMany({ where: { id: { in: MEMBERS } } });
  await prisma.lodge.deleteMany({ where: { id: LODGE } });
}

async function seedFixtures() {
  const typeId = async (key: string) => (await prisma.membershipType.findUniqueOrThrow({ where: { key } })).id;
  const [full, nonMember] = [await typeId("FULL"), await typeId("NON_MEMBER")];
  for (const id of MEMBERS) {
    await prisma.member.create({
      data: {
        id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Race", lastName: "Member",
        ageTier: "ADULT", emailVerified: true, canLogin: true, xeroContactId: `${id}-contact`, ...COMPLETE_PROFILE, detailsConfirmedByMemberId: id,
      },
    });
    await prisma.seasonalMembershipAssignment.create({ data: { memberId: id, seasonYear: 2026, membershipTypeId: full } });
    await prisma.memberSubscription.create({ data: { memberId: id, seasonYear: 2026, status: "PAID", paidAt: day("2026-06-01") } });
  }
  await prisma.lodge.create({ data: { id: LODGE, name: "Linked Halves Lodge", slug: LODGE } });
  await prisma.lodgeSettings.create({ data: { id: LODGE, lodgeId: LODGE, capacity: 4 } });
  await prisma.season.create({
    data: {
      id: `${LODGE}-season`, name: "Race 1354 season", lodgeId: LODGE, type: "WINTER", active: true,
      startDate: day("2026-06-01"), endDate: day("2026-09-30"),
      membershipTypeRates: {
        create: [[full, 4_000] as const, [nonMember, 6_000] as const].flatMap(([membershipTypeId, pricePerNightCents]) =>
          (["ADULT", "CHILD", null] as const).map((ageTier) => ({ membershipTypeId, ageTier, pricePerNightCents }))),
      },
    },
  });
  for (const [index, id] of ROOMS.entries()) {
    await prisma.lodgeRoom.create({
      data: {
        id, lodgeId: LODGE, name: id, sortOrder: index,
        beds: { create: [0, 1].map((sortOrder) => ({ id: `${id}-bed-${sortOrder}`, name: `Bed ${sortOrder}`, sortOrder })) },
      },
    });
  }
  await prisma.bedAllocationSettings.create({
    data: {
      id: LODGE, lodgeId: LODGE, autoAllocationEnabled: true, updatedByMemberId: OWNER,
      allocationPriorityOrder: ["BOOKING_COHESION", "STAY_CONTINUITY", "REQUESTED_ROOM", "FAMILY_COHESION"],
    },
  });
}

(RUN ? describe : describe.skip)("automatic beds for the two halves of a split booking — real PostgreSQL (ALP-1354)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "bed-allocation linked halves");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    bookingsRoute = await import("@/app/api/bookings/route");
    lifecycle = await import("@/lib/bed-allocation-lifecycle");
    board = await import("@/lib/bed-allocation-board");
    autoAllocate = await import("@/lib/bed-allocation-auto-allocate");
    move = await import("@/lib/bed-allocation-move");
    const email = await import("@/lib/email");
    vi.spyOn(email, "sendAdminNewBookingAlert").mockResolvedValue(undefined as never);
    vi.spyOn(email, "sendBookingConfirmedEmail").mockResolvedValue(undefined as never);
    vi.spyOn(email, "sendBookingPendingEmail").mockResolvedValue(undefined as never);
    savedModules = await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { bedAllocation: true } });
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { id: "default", bedAllocation: true }, update: { bedAllocation: true }, select: { id: true } });
    await cleanFixtures();
    await seedFixtures();
  }, 120_000);

  afterEach(async () => {
    raceSession.current = null;
    if (prisma) await cleanCase();
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!prisma) return;
    await cleanFixtures();
    if (savedModules) await prisma.clubModuleSettings.update({ where: { id: "default" }, data: savedModules, select: { id: true } });
    else await prisma.clubModuleSettings.deleteMany({ where: { id: "default" } });
  }, 60_000);

  it("a member books themselves and a non-member child: the child has a bed every night, in the member's room", async () => {
    raceSession.current = { user: { id: OWNER, role: "MEMBER", accessRoles: [{ role: "USER" }], canLogin: true } };
    const response = await bookingsRoute.POST(
      new NextRequest("http://localhost/api/bookings", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.54" },
        body: JSON.stringify({
          checkIn: NIGHTS[0], checkOut: CHECK_OUT, lodgeId: LODGE,
          guests: [
            { firstName: "Race", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: OWNER },
            { firstName: "Kid", lastName: "Visitor", ageTier: "CHILD", isMember: false },
          ],
        }),
      }),
    );
    expect(response.status, await response.clone().text()).toBe(201);

    const halves = await prisma.booking.findMany({ where: { lodgeId: LODGE }, include: { guests: true }, orderBy: { parentBookingId: { sort: "asc", nulls: "first" } } });
    expect(halves.map((half) => [half.parentBookingId, half.guests.map((guest) => guest.ageTier)])).toEqual([[null, ["ADULT"]], [halves[0]!.id, ["CHILD"]]]);

    const adultBeds = await bedsOf(halves[0]!.guests[0]!.id);
    expect(adultBeds.map(([night]) => night)).toEqual(NIGHTS);
    expect(await bedsOf(halves[1]!.guests[0]!.id)).toEqual(adultBeds);
    const { suggestedUnallocatedGuestNights, warnings } = await dashboard();
    expect({ suggestedUnallocatedGuestNights, warnings }).toEqual({ suggestedUnallocatedGuestNights: [], warnings: [] });
  });

  it.each([
    ["another member's booking", { memberId: OTHER_OWNER }],
    ["the same member's other, unlinked booking", {}],
  ])("an adult on %s does not count, and the board says why", async (_name, owner) => {
    await place(await seed("adults", [{ name: "adult", tier: "ADULT" }], owner));
    await place(await seed("children", [{ name: "kid", tier: "CHILD" }]));
    expect(await nightsOf("adult")).toEqual(NIGHTS);
    expect(await nightsOf("kid")).toEqual([]);
    expect(await reasonsFor("kid")).toEqual(NIGHTS.map((night) => [night, "NO_BOOKING_ADULT"]));
  });

  it("a Group Trip organiser's adult does not count for a joiner's child, although the bookings are linked", async () => {
    const organiser = await seed("organiser", [{ name: "adult", tier: "ADULT" }], { memberId: OTHER_OWNER });
    await place(organiser);
    const joiner = await seed("joiner", [{ name: "kid", tier: "CHILD" }], { parentBookingId: organiser });
    await place(joiner);
    await place(organiser);
    expect(await nightsOf("kid")).toEqual([]);
    expect(await reasonsFor("kid")).toEqual(NIGHTS.map((night) => [night, "NO_BOOKING_ADULT"]));
  });

  it("an adult on some nights only covers those nights, and extending their half later places the rest", async () => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT", nights: NIGHTS.slice(0, 1) }], { checkOut: day(NIGHTS[1]!) });
    await place(parent);
    await place(await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent)));
    expect(await nightsOf("kid")).toEqual(NIGHTS.slice(0, 1));
    expect(await reasonsFor("kid")).toEqual(NIGHTS.slice(1).map((night) => [night, "NO_BOOKING_ADULT"]));

    await prisma.booking.update({ where: { id: parent }, data: { checkOut: day(CHECK_OUT) } });
    await prisma.bookingGuest.update({
      where: { id: `${PREFIX}adult` },
      data: { stayEnd: day(CHECK_OUT), nights: { create: NIGHTS.slice(1).map((night) => ({ stayDate: day(night), priceCents: 0, priceSource: "SOLD" as const })) } },
    });
    expect(await place(parent)).toMatchObject({ createdCount: 4 });
    expect(await bedsOf(`${PREFIX}kid`)).toEqual(await bedsOf(`${PREFIX}adult`));
    expect(await nightsOf("kid")).toEqual(NIGHTS);
  });

  it("a cancelled half's adult does not count", async () => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }], { status: "CANCELLED" });
    const child = await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent));
    await place(parent);
    await place(child);
    expect(await nightsOf("kid")).toEqual([]);
    expect(await reasonsFor("kid")).toEqual(NIGHTS.map((night) => [night, "NO_BOOKING_ADULT"]));
  });

  it("a member's child whose only adult is in the non-member half is placed when that half arrives", async () => {
    const parent = await seed("parent", [{ name: "kid", tier: "CHILD" }]);
    await place(parent);
    expect(await nightsOf("kid")).toEqual([]);
    await place(await seed("child", [{ name: "adult", tier: "ADULT" }], nonMemberHalfOf(parent)));
    expect(await nightsOf("adult")).toEqual(NIGHTS);
    expect(await nightsOf("kid")).toEqual(NIGHTS);
  });

  it.each([
    ["cancelled", { status: "CANCELLED" }, []],
    ["deleted", { deletedAt: day("2026-06-30") }, []],
    ["taking the whole lodge", { wholeLodgeHold: true }, []],
    ["parked for an officer", { status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING" }, NIGHTS],
  ] as const)("placing one half, when the other half is %s", async (_name, fields, expected) => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }]);
    await seed("child", [{ name: "kid", tier: "CHILD" }], { ...nonMemberHalfOf(parent), ...fields });
    await place(parent);
    expect(await nightsOf("kid")).toEqual(expected);
  });

  it.each([
    ["placing the other half", (parent: string) => place(parent)],
    ["placing it", (_parent: string, child: string) => place(child)],
    ["Run Auto Allocation", () => autoAllocate.runAutoBedAllocation({ range: RANGE, lodgeId: LODGE })],
  ])("an unpaid half waiting for an officer gets the same provisional beds from every path: %s", async (_name, run) => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }]);
    const child = await seed("child", [{ name: "kid", tier: "CHILD" }], { ...nonMemberHalfOf(parent), requiresAdminReview: true, adminReviewStatus: "PENDING" });
    await run(parent, child);
    expect(await nightsOf("kid")).toEqual(NIGHTS);
  });

  it("on the all-lodges board, an adult at another lodge does not count, and the board says why", async () => {
    const elsewhere = `${PREFIX}lodge-2`;
    await prisma.lodge.create({ data: { id: elsewhere, name: "Linked Halves Lodge 2", slug: elsewhere } });
    try {
      const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }], { lodgeId: elsewhere });
      await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent));
      const { suggestedAllocations, suggestedUnallocatedGuestNights } = await board.getBedAllocationDashboard({ range: RANGE });
      const kids = (rows: Array<{ bookingGuestId: string }>) => rows.filter((row) => row.bookingGuestId === `${PREFIX}kid`);
      expect(kids(suggestedAllocations)).toEqual([]);
      expect(kids(suggestedUnallocatedGuestNights)).toEqual(NIGHTS.map((stayDate) => expect.objectContaining({ stayDate, reason: "NO_BOOKING_ADULT" })));
    } finally {
      await cleanCase();
      await prisma.booking.deleteMany({ where: { lodgeId: elsewhere } });
      await prisma.lodge.delete({ where: { id: elsewhere } });
    }
  });

  it("placing one half leaves the other half's adults to their own booking", async () => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }]);
    await seed("child", [{ name: "friend", tier: "ADULT" }], nonMemberHalfOf(parent));
    await place(parent);
    expect(await nightsOf("friend")).toEqual([]);
  });

  it("a displaced child can move in with their linked adult, even one staying only after the nights being placed", async () => {
    const [roomA, roomB] = ROOMS as [string, string];
    const [first, second, last] = NIGHTS as [string, string, string];
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT", nights: [last] }], { checkIn: day(last) });
    const child = await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent));
    // Another family's child keeps the paid adult below out of room B, but not the kid.
    const family = await seed("family", [{ name: "other-kid", tier: "CHILD", nights: [first, second] }], { memberId: OTHER_OWNER, checkOut: day(last) });
    const inBed = (bookingId: string, guest: string, roomId: string, nights: string[]) =>
      nights.map((night) => ({ bookingId, bookingGuestId: `${PREFIX}${guest}`, roomId, bedId: `${roomId}-bed-0`, stayDate: day(night), source: "AUTO" as const }));
    await prisma.bedAllocation.createMany({
      data: [...inBed(child, "kid", roomA, NIGHTS), ...inBed(family, "other-kid", roomB, [first, second]), ...inBed(parent, "adult", roomB, [last])],
    });

    await place(await seed("paid", [{ name: "man", tier: "ADULT", nights: [first, second] }], { memberId: OTHER_OWNER, checkOut: day(last) }));
    expect(await bedsOf(`${PREFIX}man`)).toEqual([[first, roomA], [second, roomA]]);
    expect(await bedsOf(`${PREFIX}kid`)).toEqual(NIGHTS.map((night) => [night, roomB]));
  });

  /** Mum is in room A bed 1 and Kid in bed 2; bed 0 is free, so nobody needs Kid's own bed. */
  const mumAndKid = {
    "in the two halves of one split booking": async () => {
      const parent = await seed("parent", [{ name: "mum", tier: "ADULT" }]);
      await putInBed(parent, "mum", ROOMS[0]!, 1);
      await putInBed(await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent)), "kid", ROOMS[0]!, 2);
    },
    "in the two halves of one split booking, with another family's child in room B": async () => {
      await mumAndKid["in the two halves of one split booking"]();
      await putInBed(await seed("family", [{ name: "other-kid", tier: "CHILD" }], { memberId: OTHER_OWNER }), "other-kid", ROOMS[1]!, 0);
    },
    "on one unpaid booking": async () => {
      const family = await seed("unpaid", [{ name: "mum", tier: "ADULT" }, { name: "kid", tier: "CHILD" }], { status: "PAYMENT_PENDING" });
      await putInBed(family, "mum", ROOMS[0]!, 1);
      await putInBed(family, "kid", ROOMS[0]!, 2);
    },
    "on two unlinked bookings, the child's bed chosen by an officer": async () => {
      await putInBed(await seed("mums", [{ name: "mum", tier: "ADULT" }]), "mum", ROOMS[0]!, 1);
      await putInBed(await seed("kids", [{ name: "kid", tier: "CHILD" }], { status: "PAYMENT_PENDING" }), "kid", ROOMS[0]!, 2, "MANUAL");
    },
  };
  it.each(Object.entries(mumAndKid))("a stranger placed in a child's room never shares it with them: %s", async (name, arrange) => {
    await addThirdBeds();
    await arrange();
    const before = await childrenWithStrangers();
    await place(await seed("paid", [{ name: "man", tier: "ADULT" }], { memberId: OTHER_OWNER }));
    // An officer chose the last arrangement, so Kid already sleeps beside an unlinked Mum.
    expect(before).toHaveLength(name.includes("unlinked") ? NIGHTS.length : 0);
    expect((await childrenWithStrangers()).filter(([, , adult]) => adult === `${PREFIX}man`)).toEqual([]);
    expect([await nightsOf("man"), await nightsOf("kid"), await nightsOf("mum")]).toEqual([NIGHTS, NIGHTS, NIGHTS]);
  });

  it("a paid child's half never takes its own parents' beds", async () => {
    const [roomA, roomB] = ROOMS as [string, string];
    const unpaid = { status: "PAYMENT_PENDING" } as const;
    const parent = await seed("parent", [{ name: "mum", tier: "ADULT" }, { name: "dad", tier: "ADULT" }], unpaid);
    const strangers = await seed("strangers", [{ name: "bob", tier: "ADULT" }, { name: "bill", tier: "ADULT" }], { ...unpaid, memberId: OTHER_OWNER });
    for (const [booking, guest, roomId, bed] of [[parent, "mum", roomA, 0], [parent, "dad", roomA, 1], [strangers, "bob", roomB, 0], [strangers, "bill", roomB, 1]] as const) {
      await putInBed(booking, guest, roomId, bed);
    }
    await place(await seed("child", [{ name: "baby", tier: "CHILD" }], { ...nonMemberHalfOf(parent), status: "PAID" }));
    expect([await nightsOf("mum"), await nightsOf("dad"), await nightsOf("baby")]).toEqual([NIGHTS, NIGHTS, NIGHTS]);
    expect(await childrenWithStrangers()).toEqual([]);
  });

  it("a stranger takes the empty room and leaves a child with their linked adult", async () => {
    const [roomA, roomB] = ROOMS as [string, string];
    const parent = await seed("parent", [{ name: "mum", tier: "ADULT" }]);
    await putInBed(parent, "mum", roomA, 0);
    await putInBed(await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent)), "kid", roomA, 1);
    await place(await seed("paid", [{ name: "man", tier: "ADULT" }], { memberId: OTHER_OWNER }));
    expect(await bedsOf(`${PREFIX}kid`)).toEqual(NIGHTS.map((night) => [night, roomA]));
    expect(await bedsOf(`${PREFIX}man`)).toEqual(NIGHTS.map((night) => [night, roomB]));
  });

  it("Run Auto Allocation writes what the lifecycle would for a pair left without beds", async () => {
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }]);
    await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent));
    expect(await autoAllocate.runAutoBedAllocation({ range: RANGE, lodgeId: LODGE })).toEqual({ count: 6 });
    expect(await nightsOf("kid")).toEqual(NIGHTS);
    expect(await bedsOf(`${PREFIX}kid`)).toEqual(await bedsOf(`${PREFIX}adult`));
    expect((await dashboard()).warnings).toEqual([]);
  });

  it.each([
    ["the child into the linked adult's room", "kid", "adult"],
    ["the adult into the linked child's room", "adult", "kid"],
  ])("an officer can move %s", async (_name, moving, staying) => {
    const [roomA, roomB] = ROOMS as [string, string];
    const parent = await seed("parent", [{ name: "adult", tier: "ADULT" }]);
    const child = await seed("child", [{ name: "kid", tier: "CHILD" }], nonMemberHalfOf(parent));
    const bookingOf = { adult: parent, kid: child } as Record<string, string>;
    await putInBed(bookingOf[staying]!, staying, roomA, 0);
    await putInBed(bookingOf[moving]!, moving, roomB, 0);

    const { request, refusals } = await reviewMove(moving, roomA);
    expect(refusals).toEqual([]);
    expect(await move.applyBedAllocationMove({ request, actorMemberId: OWNER })).toMatchObject({ movedRowCount: 3 });
    expect(await bedsOf(`${PREFIX}${moving}`)).toEqual(NIGHTS.map((night) => [night, roomA]));
    expect((await dashboard()).warnings).toEqual([]);
  });

  it.each([
    ["another member's booking", { memberId: OTHER_OWNER }, () => ({})],
    ["the same member's other, unlinked booking", {}, () => ({})],
    ["the organiser of the group trip the child's booking joined", { memberId: OTHER_OWNER }, (adults: string) => ({ parentBookingId: adults })],
    ["a cancelled linked half", { status: "CANCELLED" }, nonMemberHalfOf],
    ["a deleted linked half", { deletedAt: day("2026-06-30") }, nonMemberHalfOf],
  ] as const)("an officer still cannot move a child in with an adult from %s", async (_name, adultFields, childFields) => {
    const [roomA, roomB] = ROOMS as [string, string];
    const adults = await seed("adults", [{ name: "adult", tier: "ADULT" }], adultFields);
    await putInBed(adults, "adult", roomA, 0);
    await putInBed(await seed("child", [{ name: "kid", tier: "CHILD" }], childFields(adults)), "kid", roomB, 0);

    const { request, refusals } = await reviewMove("kid", roomA);
    expect(refusals).toEqual(NIGHTS.map((night) => [night, "ADULT_MINOR_MIX"]));
    await expect(move.applyBedAllocationMove({ request, actorMemberId: OWNER })).rejects.toMatchObject({ code: "MOVE_CONFLICT" });
    expect(await bedsOf(`${PREFIX}kid`)).toEqual(NIGHTS.map((night) => [night, roomB]));
  });

  it("an officer still cannot move a joiner's child in with the organiser once both accounts are one member", async () => {
    const [roomA, roomB] = ROOMS as [string, string];
    const organiser = await seed("organiser", [{ name: "adult", tier: "ADULT" }]);
    await putInBed(organiser, "adult", roomA, 0);
    const joiner = await seed("joiner", [{ name: "kid", tier: "CHILD" }], { parentBookingId: organiser });
    await putInBed(joiner, "kid", roomB, 0);
    // `cleanCase` deletes the organiser's booking, which takes the trip with it.
    await prisma.groupBooking.create({
      data: {
        organiserBookingId: organiser, organiserMemberId: OWNER, joinCode: `${PREFIX}trip`, paymentMode: "EACH_PAYS_OWN",
        joins: { create: { bookingId: joiner, joinerMemberId: OWNER } },
      },
    });
    expect((await reviewMove("kid", roomA)).refusals).toEqual(NIGHTS.map((night) => [night, "ADULT_MINOR_MIX"]));
  });
});
