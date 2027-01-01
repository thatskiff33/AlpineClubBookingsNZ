/**
 * ALP-1350 (`INV-PAY-033`): the unpaid-group clean-up never cancels a joiner while
 * their own review waits for an officer, until their check-in day has passed (in a
 * refunded group, or the group's if that is sooner).
 * Against real PostgreSQL, because the wait is kept by a database trigger and the
 * cancel is a guarded write.
 *
 * The doors are real: the settle, the clean-up, Edit Booking, the guest-removal and
 * review routes, an invited adult's answer and the sweep of lapsed invitations, and
 * the group join route. Only Stripe, the session, the delivery policy and the mail
 * transport are doubles. The joiners are seeded, except in the join route's case.
 *
 * Every clean-up here first asks what Stuck States counts, and requires the two to
 * agree. Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BatchModifyInput } from "@/lib/booking-modify";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "@/lib/__tests__/helpers/clock";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { reviewCardKey } from "./support/review-card-key";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks, stripeRaceHooks } from "./support/stripe-race-double";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1350 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "alp1350";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const GUEST_CENTS = 15_000;
const HOUR = 3_600_000;
const START = Date.parse(FROZEN_TEST_CLOCK_BASE_ISO);
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
type Stay = readonly [checkIn: string, checkOut: string];
const SEPTEMBER: Stay = ["2026-09-01", "2026-09-04"];
/** Check-in is on day four of these cases: 4 July ends at the club 84 hours in. */
const THIS_WEEK: Stay = ["2026-07-04", "2026-07-07"];
/** Starts the day a THIS_WEEK group goes home, when the clean-up stops looking at a refunded one. */
const AFTER_THE_GROUP: Stay = ["2026-07-07", "2026-07-10"];

let prisma: PrismaClient;
let batches: typeof import("@/lib/booking-batch-modification-service");
let status: typeof import("@/lib/booking-status");
let clubTime: typeof import("@/lib/club-time");
let consent: typeof import("@/lib/member-guest-consent-service");
let consentSweep: typeof import("@/lib/cron-member-guest-consent-expiry");
let settlement: typeof import("@/lib/group-settlement");
let reaper: typeof import("@/lib/cron-group-settlement-reaper");
let stuckGroups: typeof import("@/lib/stuck-state-group-settlements");
let startedStay: typeof import("@/lib/club-today-for-started-stay");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let joinRoute: typeof import("@/app/api/group-bookings/[code]/join/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
let restoreBudget: (() => void) | undefined;

/** The organiser's card payment, in memory: started, never paid. */
function installStripe(): void {
  const intents = new Map<string, Record<string, unknown>>();
  stripeRaceHooks.customer = async () => ({ id: `cus_${PREFIX}`, object: "customer", metadata: {} });
  stripeRaceHooks.create = async (args) => {
    const id = `pi_${PREFIX}_${randomUUID().replaceAll("-", "")}`;
    intents.set(id, {
      id, object: "payment_intent", amount: args.amountCents, currency: "nzd", status: "requires_payment_method",
      client_secret: `${id}_secret`, payment_method: null, metadata: args.metadata ?? {}, latest_charge: null,
    });
    return { ...intents.get(id)! } as never;
  };
  stripeRaceHooks.get = async (id) => ({ ...intents.get(id)! }) as never;
  stripeRaceHooks.cancel = async (id) => {
    intents.get(id)!.status = "canceled";
    return { paymentIntent: { ...intents.get(id)! }, canceled: true } as never;
  };
}

async function clean(): Promise<void> {
  await prisma.groupBookingSettlement.deleteMany({ where: { groupBooking: { organiserBooking: { lodgeId: LODGE } } } });
  await prisma.groupBooking.deleteMany({ where: { organiserBooking: { lodgeId: LODGE } } });
  await prisma.booking.updateMany({ where: { lodgeId: LODGE }, data: { parentBookingId: null } });
  const ids = (await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map((row) => row.id);
  const bookingId = { in: ids };
  const memberId = { in: (await prisma.member.findMany({ where: { email: { startsWith: PREFIX }, id: { not: OFFICER } }, select: { id: true } })).map((row) => row.id) };
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.alertCooldown.deleteMany({ where: { OR: ids.map((id) => ({ key: { contains: id } })) } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.familyGroup.deleteMany({ where: { name: PREFIX } });
  await prisma.member.deleteMany({ where: { id: memberId } });
}

const ADDRESS = "1 Test Street";
/** A member the join page will book: profile complete, and confirmed by themselves. */
const COMPLETE_PROFILE = {
  phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100",
  streetAddressLine1: ADDRESS, streetCity: "Testville", streetRegion: "Test", streetPostalCode: "0000", streetCountry: "NZ",
  postalAddressLine1: ADDRESS, postalCity: "Testville", postalRegion: "Test", postalPostalCode: "0000", postalCountry: "NZ",
};

async function addMember(ageTier: "ADULT" | "YOUTH" = "ADULT") {
  const member = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Joining", lastName: ageTier === "ADULT" ? "Grown" : "Young", ageTier, role: Role.USER, canLogin: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: member.id, role: "USER" } });
  await prisma.member.update({ where: { id: member.id }, data: {
    ...COMPLETE_PROFILE, dateOfBirth: day(ageTier === "ADULT" ? "1980-01-01" : "2012-01-01"), detailsConfirmedAt: day("2026-06-01"), detailsConfirmedByMemberId: member.id,
  } });
  return member.id;
}

type Party = Array<"ADULT" | "YOUTH">;
/** A member's booking for non-members, $150 each for the three nights. */
async function seed([checkIn, checkOut]: Stay, at: BookingStatus, party: Party, data: Partial<Prisma.BookingUncheckedCreateInput> = {}) {
  const ownerId = await addMember();
  const booking = await prisma.booking.create({
    data: {
      memberId: ownerId, lodgeId: LODGE, checkIn: day(checkIn), checkOut: day(checkOut), status: at, hasNonMembers: true,
      totalPriceCents: GUEST_CENTS * party.length, finalPriceCents: GUEST_CENTS * party.length, ...data,
      guests: { create: party.map((ageTier, index) => ({
        firstName: ageTier === "ADULT" ? "Grown" : "Young", lastName: `Guest${index}`, ageTier, isMember: false,
        stayStart: day(checkIn), stayEnd: day(checkOut), priceCents: GUEST_CENTS,
        nights: { create: [0, 1, 2].map((night) => ({ stayDate: new Date(day(checkIn).getTime() + night * 24 * HOUR), priceCents: GUEST_CENTS / 3, priceSource: "SOLD" as const })) },
      })) },
    },
    include: { guests: true },
  });
  return { id: booking.id, guests: booking.guests, ownerId };
}
type Seeded = Awaited<ReturnType<typeof seed>>;
const adultOf = (booking: Seeded) => booking.guests.find((guest) => guest.ageTier === "ADULT")!;

/** The party's only adult is a member of another family, asked to come and answering, or already agreed. */
async function invitedAdult(booking: Seeded, consentStatus: "PENDING" | "CONFIRMED"): Promise<{ guestId: string; memberId: string }> {
  const memberId = await addMember();
  const guestId = adultOf(booking).id;
  await prisma.bookingGuest.update({ where: { id: guestId }, data: {
    memberId, isMember: true, consentStatus, consentRequestedAt: day("2026-06-30"),
    consentExpiresAt: consentStatus === "PENDING" ? day("2026-08-01") : null,
  } });
  return { guestId, memberId };
}

const signIn = (id: string) => { raceSession.current = { user: { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
/** An address of its own per request: the rate limiter counts across runs on one database. */
const send = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api", { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, unknown> });

const edit = (booking: Seeded, input: BatchModifyInput) =>
  batches.modifyBookingBatch({
    bookingId: booking.id, actor: { id: booking.ownerId, role: Role.USER }, ipAddress: "127.0.0.1",
    input: { memberReviewJustification: "Their parents are next door.", ...input },
    todayAtClub: clubTime.requireCalendarDate(new Date().toISOString().slice(0, 10)), format: CLUB_FORMAT_TEST,
  });
const removeAdult = (booking: Seeded) => edit(booking, { removeGuestIds: [adultOf(booking).id] });
const addAdult = (booking: Seeded) => edit(booking, { addGuests: [{ firstName: "New", lastName: "Grown", ageTier: "ADULT", isMember: false }] });
async function takeOff(booking: Seeded, guestId: string, asMember: string): Promise<void> {
  signIn(asMember);
  const removed = await answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: booking.id, guestId }) }));
  expect(removed.http, JSON.stringify(removed.body)).toBe(200);
}
async function decide(booking: Seeded, decision: "APPROVED" | "REJECTED"): Promise<void> {
  raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
  const decided = await answer(await reviewRoute.PATCH(send("PATCH", { status: decision, adminNotes: "Looked at it.", notifyMember: false, reviewKey: await reviewCardKey(booking.id) }), { params: Promise.resolve({ id: booking.id }) }));
  expect(decided.http, JSON.stringify(decided.body)).toBe(200);
}

/** Every door that leaves a review open on a joiner, by losing the party its only adult. */
type Door = (booking: Seeded) => Promise<unknown>;
const takesSelfOff: Door = async (booking) => {
  const adult = await invitedAdult(booking, "CONFIRMED");
  await takeOff(booking, adult.guestId, adult.memberId);
};
const declines: Door = async (booking) => {
  const adult = await invitedAdult(booking, "PENDING");
  const outcome = await consent.respondToMemberGuestConsent({
    bookingId: booking.id, guestId: adult.guestId, actorMemberId: adult.memberId, action: "DECLINE", format: CLUB_FORMAT_TEST,
  });
  expect(outcome).toMatchObject({ outcome: "DECLINED" });
};
const neverAnswers: Door = async (booking) => {
  const { guestId } = await invitedAdult(booking, "PENDING");
  await prisma.bookingGuest.update({ where: { id: guestId }, data: { consentExpiresAt: new Date(Date.now() - HOUR) } });
  expect(await consentSweep.runMemberGuestConsentExpiryCron()).toMatchObject({ expiredGuestIds: [guestId] });
};

(RUN ? describe : describe.skip)("ALP-1350 the group clean-up leaves a joiner whose review is open, real PostgreSQL", { timeout: 60_000 }, () => {
  let organiser: Seeded;
  let code: string;
  let groupId: string;

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1350 group clean-up open review");
    process.env.DATABASE_URL = RACE_DB_URL;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    batches = await import("@/lib/booking-batch-modification-service");
    status = await import("@/lib/booking-status");
    clubTime = await import("@/lib/club-time");
    consent = await import("@/lib/member-guest-consent-service");
    consentSweep = await import("@/lib/cron-member-guest-consent-expiry");
    settlement = await import("@/lib/group-settlement");
    reaper = await import("@/lib/cron-group-settlement-reaper");
    stuckGroups = await import("@/lib/stuck-state-group-settlements");
    startedStay = await import("@/lib/club-today-for-started-stay");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    joinRoute = await import("@/app/api/group-bookings/[code]/join/route");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Review", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Open review proof", slug: LODGE }, update: { active: true } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Open review proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: GUEST_CENTS / 3 })) },
    } });
  }, 120_000);

  const bedsInTheLodge = (capacity: number) =>
    prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity }, update: { capacity } });

  beforeEach(async () => {
    sendMail.mockReset();
    sendMail.mockResolvedValue({ messageId: `${PREFIX}-message` });
    installStripe();
    await clean();
    await bedsInTheLodge(12);
  });

  afterEach(() => {
    vi.setSystemTime(new Date(START));
    restoreBudget?.();
    restoreBudget = undefined;
    resetStripeRaceHooks();
    raceSession.current = null;
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
    } finally {
      role?.restore();
    }
  });

  const hoursIn = (hours: number) => { vi.setSystemTime(new Date(START + hours * HOUR)); };

  async function group(stay: Stay = SEPTEMBER): Promise<void> {
    organiser = await seed(stay, "PAID", ["ADULT"]);
    code = `R${randomUUID().slice(0, 7).toUpperCase()}`;
    groupId = (await prisma.groupBooking.create({ data: { organiserBookingId: organiser.id, organiserMemberId: organiser.ownerId, joinCode: code, paymentMode: "ORGANISER_PAYS" } })).id;
  }
  const joiner = (stay: Stay = SEPTEMBER, party: Party = ["ADULT", "YOUTH"]) =>
    seed(stay, "PAYMENT_PENDING", party, { parentBookingId: organiser.id, organiserSettled: true });
  const settle = async () => {
    expect(await settlement.createGroupSettlementIntent(code, organiser.ownerId, "stripe")).toMatchObject({ outcome: "ready" });
  };

  /** The clean-up, having asked Stuck States what is overdue: it counts the group exactly when the run then acts on it. */
  async function cleanUp() {
    const counted = await stuckGroups.loadOverdueGroups(
      { db: prisma as never, loadClubToday: startedStay.clubTodayForStartedStay }, new Date(), {},
    );
    const run = await reaper.reapStaleGroupSettlements(new Date());
    const hasSettlement = await prisma.groupBookingSettlement.findUnique({ where: { groupBookingId: groupId }, select: { id: true } });
    expect(counted.some((overdue) => overdue.id === hasSettlement?.id)).toBe(run.reaped + run.expiredSettlements > 0);
    return run;
  }

  /** Where the joiner stands: status, review, and whether beds are held for them. */
  async function stands(booking: Seeded) {
    const row = await prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, select: { status: true, adminReviewStatus: true } });
    const held = await prisma.booking.count({ where: { AND: [{ id: booking.id }, status.capacityHoldingBookingFilter()] } });
    return [row.status, row.adminReviewStatus, held === 1 ? "beds held" : "no beds"];
  }
  const CONFIRMED_UNDER_REVIEW = ["CONFIRMED", "PENDING", "beds held"];
  const WAITING_UNDER_REVIEW = ["PAYMENT_PENDING", "PENDING", "no beds"];

  /** Claimed by the organiser's press, sent to an officer, and the bed given back at 49 hours. */
  async function underReviewWithTheBedGivenBack(stay: Stay = SEPTEMBER, ownStay: Stay = stay): Promise<Seeded> {
    await group(stay);
    const booking = await joiner(ownStay);
    await settle();
    await removeAdult(booking);
    hoursIn(49);
    await cleanUp();
    expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
    return booking;
  }
  const cancelledReasons = async (booking: Seeded) =>
    (await prisma.bookingEvent.findMany({ where: { bookingId: booking.id, type: "CANCELLED" }, select: { reason: true } })).map((event) => event.reason);

  describe("while the review waits", () => {
    it.each<[string, Door]>([
      ["the owner takes the only adult off in Edit Booking", removeAdult],
      ["the owner takes them off on the booking page", (booking) => takeOff(booking, adultOf(booking).id, booking.ownerId)],
      ["the only adult takes themselves off", takesSelfOff],
      ["the invited adult says no", declines],
      ["the invited adult never answers", neverAnswers],
    ])("a confirmed joiner gives their bed back and keeps their place: %s", async (_what, door) => {
      await group();
      const booking = await joiner();
      const other = await joiner(SEPTEMBER, ["ADULT"]);
      await settle();
      await door(booking);
      expect(await stands(booking)).toEqual(CONFIRMED_UNDER_REVIEW);

      hoursIn(49);
      expect(await cleanUp()).toMatchObject({ reaped: 1, releasedChildBookings: 2 });
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);

      hoursIn(98);
      expect(await cleanUp()).toMatchObject({ expiredSettlements: 1, cancelledChildBookings: 1 });
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
      expect(await stands(other)).toEqual(["CANCELLED", null, "no beds"]);
      expect(await cancelledReasons(booking)).toEqual([]);

      // With nobody but them left there is nothing to do, run after run.
      hoursIn(500);
      expect(await cleanUp()).toMatchObject({ expiredSettlements: 0, cancelledChildBookings: 0 });
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
    });

    it.each<[string, Door]>([
      ["the only adult takes themselves off", takesSelfOff],
      ["the invited adult says no", declines],
      ["the invited adult never answers", neverAnswers],
    ])("a joiner already waiting for payment keeps their place in a full lodge, and is parked with beds where there is room: %s", async (_what, door) => {
      await group();
      const booking = await joiner();
      await settle();
      hoursIn(49);
      await cleanUp();
      expect(await stands(booking)).toEqual(["PAYMENT_PENDING", null, "no beds"]);

      await bedsInTheLodge(1);
      hoursIn(60);
      await door(booking);
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
      hoursIn(98);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);

      await bedsInTheLodge(12);
      const withRoom = await joiner();
      await door(withRoom);
      expect(await stands(withRoom)).toEqual(["AWAITING_REVIEW", "PENDING", "beds held"]);
    });

    it("a joiner with no review open is cancelled as before", async () => {
      await group();
      const booking = await joiner();
      await settle();
      hoursIn(49);
      await cleanUp();
      hoursIn(96.5);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
      hoursIn(98);
      expect(await cleanUp()).toMatchObject({ expiredSettlements: 1, cancelledChildBookings: 1 });
      expect(await stands(booking)).toEqual(["CANCELLED", null, "no beds"]);
      expect(await cancelledReasons(booking)).toEqual([expect.stringMatching(/^No completed payment from the group organiser/)]);
    });
  });

  it("someone who joined by the group's own page is kept the same way, and a party with no adult is asked about before anything is booked", async () => {
    await group();
    const [ownerId, childId] = [await addMember(), await addMember("YOUTH")];
    await prisma.familyGroup.create({ data: { name: PREFIX, memberships: { create: [{ memberId: ownerId }, { memberId: childId }] } } });
    signIn(ownerId);
    const adult = { firstName: "Joining", lastName: "Grown", ageTier: "ADULT", isMember: true, memberId: ownerId };
    const child = { firstName: "Joining", lastName: "Young", ageTier: "YOUTH", isMember: true, memberId: childId };
    const join = async (guests: unknown[]) => answer(await joinRoute.POST(send("POST", { guests }), { params: Promise.resolve({ code }) }));

    // `INV-HOST-060`: the nights and a reason first; this suite's joiner adds the adult instead.
    expect(await join([child])).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED" } });
    expect(await prisma.booking.count({ where: { parentBookingId: organiser.id } })).toBe(0);
    const joined = await join([adult, child]);
    expect(joined.http, JSON.stringify(joined.body)).toBe(201);

    const row = await prisma.booking.findFirstOrThrow({ where: { parentBookingId: organiser.id }, include: { guests: true } });
    const booking = { id: row.id, guests: row.guests, ownerId };
    expect(await stands(booking)).toEqual(["PAYMENT_PENDING", null, "no beds"]);
    await settle();
    await removeAdult(booking);
    expect(await stands(booking)).toEqual(CONFIRMED_UNDER_REVIEW);
    for (const hours of [49, 98]) {
      hoursIn(hours);
      await cleanUp();
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
    }
  });

  describe("what ends the wait", () => {
    it("an approval gives them 48 hours from then, and the clean-up cancels them after it", async () => {
      const booking = await underReviewWithTheBedGivenBack();
      hoursIn(200);
      await decide(booking, "APPROVED");
      hoursIn(247);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
      expect(await stands(booking)).toEqual(["PAYMENT_PENDING", "APPROVED", "no beds"]);
      hoursIn(248);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 1 });
      expect(await cancelledReasons(booking)).toEqual([expect.stringMatching(/^No completed payment from the group organiser/)]);
    });

    it("a rejection cancels the booking there and then", async () => {
      const booking = await underReviewWithTheBedGivenBack();
      hoursIn(200);
      await decide(booking, "REJECTED");
      expect(await stands(booking)).toEqual(["CANCELLED", "REJECTED", "no beds"]);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
    });

    it("no answer by the end of check-in day: the next run cancels them, and their history says why", async () => {
      const booking = await underReviewWithTheBedGivenBack(THIS_WEEK);
      // 11.30 pm on 4 July at the club, check-in day, and then 12.30 am on the 5th.
      hoursIn(83.5);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
      expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);

      hoursIn(84.5);
      expect(await cleanUp()).toMatchObject({ expiredSettlements: 1, cancelledChildBookings: 1 });
      expect(await stands(booking)).toEqual(["CANCELLED", "PENDING", "no beds"]);
      expect(await cancelledReasons(booking)).toEqual([expect.stringMatching(/^No officer answered this booking's review before the stay began/)]);
    });

    it.each([
      ["on the group's own nights", THIS_WEEK],
      ["on nights that start as the group goes home", AFTER_THE_GROUP],
    ])("the same in a refunded group, by the group's check-in day: a joiner %s is kept, and the treasurer is told once (INV-PAY-016)", async (_where, ownStay) => {
      const booking = await underReviewWithTheBedGivenBack(THIS_WEEK, ownStay);
      // The organiser's payment had been handed back, after this joiner came.
      await prisma.booking.update({ where: { id: booking.id }, data: { createdAt: new Date(START - 99 * HOUR) } });
      await prisma.groupBookingSettlement.updateMany({ where: { groupBookingId: groupId }, data: { status: "REFUNDED" } });

      hoursIn(83.5);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0, heldForStartedStay: 0 });
      const alerts = () => prisma.alertCooldown.count({ where: { key: { contains: groupId } } });
      hoursIn(98);
      for (let run = 0; run < 2; run += 1) {
        expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0, heldForStartedStay: 1 });
        expect(await stands(booking)).toEqual(WAITING_UNDER_REVIEW);
      }
      expect(await alerts()).toBe(1);
    });
  });

  describe("the trigger: an edit that closes the review starts a full wait", () => {
    const placeSince = async (booking: Seeded) =>
      (await prisma.booking.findUniqueOrThrow({ where: { id: booking.id }, select: { groupPlaceSince: true } })).groupPlaceSince;

    it("a member who adds an adult has 48 hours from then", async () => {
      const booking = await underReviewWithTheBedGivenBack();
      hoursIn(200);
      await addAdult(booking);
      expect(await stands(booking)).toEqual(["PAYMENT_PENDING", null, "no beds"]);
      hoursIn(247);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 0 });
      hoursIn(248.5);
      expect(await cleanUp()).toMatchObject({ cancelledChildBookings: 1 });
      expect(await stands(booking)).toEqual(["CANCELLED", null, "no beds"]);
    });

    it.each([
      ["leaves the review open", "PENDING", "PENDING"],
      ["is made with no review", null, null],
      ["leaves the review approved", "APPROVED", "APPROVED"],
      ["clears an approval already given", "APPROVED", null],
      ["records a rejection", "PENDING", "REJECTED"],
      ["opens a review", null, "PENDING"],
    ] as const)("a save that %s restarts nothing", async (_what, from, to) => {
      await group();
      const booking = await joiner();
      await prisma.booking.update({ where: { id: booking.id }, data: { adminReviewStatus: from } });
      const before = await placeSince(booking);
      hoursIn(10);
      await prisma.booking.update({ where: { id: booking.id }, data: { adminReviewStatus: to, expectedArrivalTime: "18:30" } });
      expect(await placeSince(booking)).toEqual(before);
    });
  });

  it.each([
    ["a review opened between them keeps the joiner", { requiresAdminReview: true, adminReviewStatus: "PENDING" }, WAITING_UNDER_REVIEW, 0],
    ["an arrival time saved between them does not", { expectedArrivalTime: "18:30" }, ["CANCELLED", null, "no beds"], 1],
  ] as const)("between the clean-up's read and its write: %s", async (_what, save, after, cancelledChildBookings) => {
    await group();
    const booking = await joiner();
    await settle();
    hoursIn(49);
    await cleanUp();
    hoursIn(98);

    restoreBudget = raiseRaceTransactionBudget(prisma);
    let letGo!: () => void;
    const released = new Promise<void>((resolve) => { letGo = resolve; });
    let holding!: (pid: number) => void;
    const held = new Promise<number>((resolve) => { holding = resolve; });
    // Holds the joiner's row, which stops no read, and saves only once the clean-up is queued to write.
    const saving = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Booking" WHERE "id" = ${booking.id} FOR UPDATE`;
      holding(await backendPid(tx));
      await released;
      await tx.booking.update({ where: { id: booking.id }, data: save });
    });
    const holder = await held;
    const cleaning = reaper.reapStaleGroupSettlements(new Date());
    try {
      await untilBlockedBy(prisma, [holder]);
    } finally {
      letGo();
      await saving;
    }

    expect(await cleaning).toMatchObject({ cancelledChildBookings });
    expect(await stands(booking)).toEqual(after);
  });
});
