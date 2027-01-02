/**
 * ALP-1255 (`INV-MOD-018`, `INV-MOD-013`): an edit, a review release and
 * "Confirm pending guests now" never take the beds of an approved booking
 * request nobody has paid for yet, against real PostgreSQL.
 *
 * Which bookings hold a bed is a database filter, and a bed is only kept if the
 * next party is refused it, so every case asks both, and then asks the payment
 * link for something the requester can pay with. The doors are real: request
 * approval, the batch edit, the two admin routes and the payment link.
 *
 * ALP-1282 (`INV-LOCKOUT-042`) adds the same promise for the overbooking approval
 * of an ordinary booking, on the same two beds, and ALP-1384 that a guest added
 * within capacity ends it.
 *
 * The lodge has two beds and one approved request for two guests fills them.
 * The nights belong to this suite's own lodge, whose own booking period sets the
 * non-member hold. Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BatchModifyInput } from "@/lib/booking-modify";
import { NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { reviewCardKey } from "./support/review-card-key";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { previewAndAddGuests } from "@/lib/__tests__/support/edit-booking-add-guests";
import { raceSession } from "./support/race-session-double";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/email", async (importOriginal) => {
  // No mail leaves a test; every sender resolves as if sent.
  const actual = (await importOriginal()) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      name.startsWith("send") && typeof value === "function" ? vi.fn().mockResolvedValue({ sent: true }) : value,
    ]),
  );
});
// The family notice (`INV-LIFE-074`) imports its sender from its own module.
const familyNotice = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/email/family-booking", () => ({ sendFamilyMemberBookingAddedEmail: familyNotice.send }));
// No Stripe call leaves a test; an intent made here is the one read back.
vi.mock("@/lib/stripe", async (importOriginal) => {
  const made = new Map<string, unknown>();
  return {
    ...((await importOriginal()) as object),
    findOrCreateCustomer: vi.fn(async () => ({ id: ["cus", "alp1255"].join("_") })),
    createPaymentIntent: vi.fn(async (args: { amountCents: number; metadata?: Record<string, string> }) => {
      const id = ["pi", crypto.randomUUID().replaceAll("-", "")].join("_");
      const intent = {
        id, client_secret: [id, "client"].join("-"), status: "requires_payment_method",
        amount: args.amountCents, currency: "nzd", metadata: args.metadata ?? {},
      };
      made.set(id, intent);
      return intent;
    }),
    getPaymentIntent: vi.fn(async (id: string) => made.get(id)),
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "rb1255";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const PERIOD = `${PREFIX}period`;
const OTHER_LODGE = `${PREFIX}otherlodge`;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
type Stay = readonly [checkIn: string, checkOut: string];
/** The nights of 1, 2 and 3 September, further out than any hold used here. */
const SEPTEMBER: Stay = ["2026-09-01", "2026-09-04"];
/** Three nights that start inside the seven hold days of the frozen 1 July. */
const THIS_WEEK: Stay = ["2026-07-04", "2026-07-07"];

let prisma: PrismaClient;
let requests: typeof import("@/lib/booking-request");
let batches: typeof import("@/lib/booking-batch-modification-service");
let paymentLinks: typeof import("@/lib/payment-link-intent");
let status: typeof import("@/lib/booking-status");
let tokens: typeof import("@/lib/action-tokens");
let clubTime: typeof import("@/lib/club-time");
let reviewRoute: (typeof import("@/app/api/admin/bookings/[id]/review/route"))["PATCH"];
let confirmRoute: (typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route"))["POST"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

async function clean(): Promise<void> {
  const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } });
  const ids = bookings.map((row) => row.id);
  const bookingId = { in: ids };
  const people = await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const memberId = { in: people.map((row) => row.id) };
  const payments = await prisma.payment.findMany({ where: { bookingId }, select: { id: true } });
  const modifications = await prisma.bookingModification.findMany({ where: { bookingId }, select: { id: true } });
  const localId = { in: [...ids, ...payments.map((row) => row.id), ...modifications.map((row) => row.id)] };
  await prisma.xeroSyncOperation.deleteMany({ where: { localId } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { bookingId } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.paymentTransaction.deleteMany({ where: { payment: { bookingId } } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

/** This lodge's non-member hold: off, or so many days before check-in. */
async function setHold(hold: { enabled: boolean; days?: number }): Promise<void> {
  const data = { nonMemberHoldEnabled: hold.enabled, nonMemberHoldDays: hold.days ?? 7 };
  await prisma.bookingPeriod.upsert({
    where: { id: PERIOD },
    create: { id: PERIOD, name: "Request booking proof", startDate: day("2026-06-01"), endDate: day("2026-10-31"), cancellationRules: [], lodgeId: LODGE, ...data },
    update: data,
  });
}

/** A priced request for non-members: two, who want both beds, unless a case asks for fewer. */
async function pricedRequest([checkIn, checkOut]: Stay, ageTier = "ADULT", party = 2): Promise<string> {
  const id = `${PREFIX}${randomUUID()}`;
  await prisma.bookingRequest.create({ data: {
    id, type: "GENERAL", status: "PRICED", lodgeId: LODGE, version: 1, contactFirstName: "Request", contactLastName: "Proof",
    contactEmail: `${id}@example.invalid`, checkIn: day(checkIn), checkOut: day(checkOut), priceCents: 30_000, pricedByMemberId: OFFICER,
    guests: [{ firstName: "Jon", lastName: "One", ageTier }, { firstName: "Ann", lastName: "Two", ageTier }].slice(0, party),
  } });
  return id;
}

const approve = (requestId: string) => requests.approveBookingRequest({ requestId, adminMemberId: OFFICER });
const read = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id }, include: { guests: { orderBy: { firstName: "desc" } } } });

/** The approved, unpaid booking under test, and the deadline approval gave it. */
async function approvedBooking(stay: Stay, ageTier?: string) {
  const requestId = await pricedRequest(stay, ageTier);
  // A party with no adult is approved while the lodge allows it: the question an
  // approval asks since ALP-1436 (`INV-HOST-061`) has its own suite.
  await prisma.adultMemberHostingPolicy.create({ data: { scopeKey: LODGE, lodgeId: LODGE, mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode: "DISABLED" } });
  await approve(requestId);
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { lodgeId: LODGE } });
  const { convertedBookingId } = await prisma.bookingRequest.findUniqueOrThrow({ where: { id: requestId } });
  const booking = await read(convertedBookingId!);
  expect(booking).toMatchObject({ status: "PENDING", nonMemberHoldUntil: expect.any(Date) });
  return { ...booking, requestId, stay };
}
type Approved = Awaited<ReturnType<typeof approvedBooking>>;

/** What an edit needs to know of a booking, whichever door made it. */
type Editable = Awaited<ReturnType<typeof read>>;

const correctedName = (booking: Editable): BatchModifyInput => ({
  guestUpdates: [{ guestId: booking.guests[0]!.id, firstName: "John", lastName: "One" }],
});
const edit = (booking: Editable, input: BatchModifyInput, actor = { id: OFFICER, role: Role.ADMIN as Role }) =>
  batches.modifyBookingBatch({
    bookingId: booking.id, actor, input, ipAddress: "127.0.0.1",
    todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  });

const post = (method: string, body: unknown) =>
  new NextRequest("http://localhost/api/admin/bookings", {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
const params = (booking: Approved) => ({ params: Promise.resolve({ id: booking.id }) });

const holdsBeds = async (id: string) =>
  (await prisma.booking.count({ where: { AND: [{ id }, status.capacityHoldingBookingFilter()] } })) === 1;

/** What the requester gets when they open their payment link to pay by card. */
async function payByLink(bookingId: string) {
  const { token, tokenHash } = tokens.issueActionToken();
  await prisma.paymentLink.create({ data: { bookingId, tokenHash, expiresAt: day("2027-01-01") } });
  return paymentLinks.createPaymentIntentForPaymentLink(token);
}

/** The whole promise: status, deadline, beds, the next party refused, and a way to pay. */
async function expectBedsKept(booking: Approved): Promise<void> {
  expect(await read(booking.id)).toMatchObject({ status: "PENDING", nonMemberHoldUntil: booking.nonMemberHoldUntil });
  expect(await holdsBeds(booking.id)).toBe(true);
  const next = await pricedRequest(booking.stay);
  expect(await approve(next)).toMatchObject({ type: "capacityExceeded" });
  expect(await prisma.bookingRequest.findUniqueOrThrow({ where: { id: next } })).toMatchObject({ convertedBookingId: null });
  expect(await payByLink(booking.id)).toMatchObject({ clientSecret: expect.stringMatching(/-client$/) });
}

(RUN ? describe : describe.skip)("ALP-1255 an approved, unpaid request booking keeps its beds, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1255 request booking edit");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    requests = await import("@/lib/booking-request");
    batches = await import("@/lib/booking-batch-modification-service");
    paymentLinks = await import("@/lib/payment-link-intent");
    status = await import("@/lib/booking-status");
    tokens = await import("@/lib/action-tokens");
    clubTime = await import("@/lib/club-time");
    ({ PATCH: reviewRoute } = await import("@/app/api/admin/bookings/[id]/review/route"));
    ({ POST: confirmRoute } = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route"));
    await import("@/app/api/bookings/[id]/modify/route");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Request", lastName: "Officer",
      ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Request booking proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 2 }, update: { capacity: 2 } });
    await prisma.otherLodge.upsert({ where: { id: OTHER_LODGE }, create: { id: OTHER_LODGE, name: "Request booking proof club" }, update: {} });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Request booking proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: 5_000 })) },
    } });
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
    await clean();
    await setHold({ enabled: false });
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.bookingPeriod.deleteMany({ where: { id: PERIOD } });
      await prisma.otherLodge.deleteMany({ where: { id: OTHER_LODGE } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
    } finally {
      raceSession.current = null;
      role?.restore();
    }
  });

  it("a corrected name with the non-member hold off", async () => {
    const booking = await approvedBooking(SEPTEMBER);
    await edit(booking, correctedName(booking));
    expect((await read(booking.id)).guests.map((guest) => guest.firstName)).toEqual(["John", "Ann"]);
    await expectBedsKept(booking);
  });

  it("a corrected name when check-in is already inside the hold days", async () => {
    await setHold({ enabled: true });
    const booking = await approvedBooking(THIS_WEEK);
    await edit(booking, correctedName(booking));
    await expectBedsKept(booking);
  });

  it("a corrected name keeps the deadline approval gave, not one from today's setting", async () => {
    await setHold({ enabled: true, days: 7 });
    const booking = await approvedBooking(SEPTEMBER);
    await setHold({ enabled: true, days: 30 });
    await edit(booking, correctedName(booking));
    await expectBedsKept(booking);
  });

  it("the other-lodge rate", async () => {
    const booking = await approvedBooking(SEPTEMBER);
    await edit(booking, { otherLodgeId: OTHER_LODGE, otherLodgeMemberGuestIds: booking.guests.map((guest) => guest.id) });
    expect((await read(booking.id)).guests.every((guest) => guest.otherLodgeMember)).toBe(true);
    await expectBedsKept(booking);
  });

  // Set up by hand: a member's whole-lodge request is approved as CONFIRMED, so
  // no door reaches this today. It proves an all-member party keeps its beds.
  it("every placeholder of a member's whole-lodge request linked to a member", async () => {
    await setHold({ enabled: true });
    const booking = await approvedBooking(SEPTEMBER);
    const person = (id: string) => prisma.member.create({ data: {
      email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Linked", lastName: id,
      ageTier: "ADULT", role: Role.USER, canLogin: true,
    } });
    const owner = await person("Owner");
    await prisma.bookingRequest.update({ where: { id: booking.requestId }, data: { requestedByMemberId: owner.id, exclusivityRequested: true } });
    await prisma.booking.update({ where: { id: booking.id }, data: { memberId: owner.id, wholeLodgeHold: true } });
    const links = [];
    for (const [index, guest] of booking.guests.entries()) {
      await prisma.bookingGuest.update({ where: { id: guest.id }, data: { firstName: "Guest", lastName: `${index + 1}` } });
      links.push({ guestId: guest.id, memberId: (await person(`Guest ${index + 1}`)).id });
    }
    // One of them is in the owner's family, so naming them owes the family notice.
    const family = await prisma.familyGroup.create({ data: { memberships: { create: [{ memberId: owner.id }, { memberId: links[0]!.memberId }] } } });
    try {
      await edit(booking, { linkGuestToMember: links });
      expect((await read(booking.id)).guests.every((guest) => guest.isMember)).toBe(true);
      expect(familyNotice.send).toHaveBeenCalledTimes(1);
      expect(familyNotice.send).toHaveBeenCalledWith(expect.objectContaining({ bookingId: booking.id, bookerName: "Linked Owner", audience: { kind: "TARGET" } }));
      await expectBedsKept(booking);
    } finally {
      await prisma.familyGroup.delete({ where: { id: family.id } });
    }
  });

  it("an officer's confirmed overbooking stays confirmed when a name is corrected", async () => {
    const booking = await approvedBooking(SEPTEMBER);
    const marker = { capacityOverriddenAt: day("2026-06-30"), capacityOverriddenByMemberId: OFFICER };
    await prisma.booking.update({ where: { id: booking.id }, data: marker });
    await edit(booking, correctedName(booking));
    expect(await read(booking.id)).toMatchObject(marker);
    await expectBedsKept(booking);
  });

  // ALP-1282 (`INV-LOCKOUT-042`): the same on a booking that came from no request.
  describe("an ordinary booking an officer let in over capacity", () => {
    const marker = { capacityOverriddenAt: day("2026-06-30"), capacityOverriddenByMemberId: OFFICER };
    const OCTOBER: Stay = ["2026-10-01", "2026-10-04"];

    /** One unpaid guest on September's nights, with both the lodge's beds free. */
    async function stamped(stamp: Partial<typeof marker> = marker): Promise<Editable> {
      const nights = ["2026-09-01", "2026-09-02", "2026-09-03"];
      const owner = await prisma.member.create({ data: {
        email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Ordinary", lastName: "Owner",
        ageTier: "ADULT", role: Role.USER, canLogin: true,
      } });
      const { id } = await prisma.booking.create({ data: {
        memberId: owner.id, lodgeId: LODGE, checkIn: day(SEPTEMBER[0]), checkOut: day(SEPTEMBER[1]), status: "PAYMENT_PENDING",
        totalPriceCents: 15_000, finalPriceCents: 15_000, hasNonMembers: true, ...stamp,
        guests: { create: {
          firstName: "Jon", lastName: "One", ageTier: "ADULT", isMember: false, stayStart: day(SEPTEMBER[0]), stayEnd: day(SEPTEMBER[1]),
          priceCents: 15_000, nights: { create: nights.map((night) => ({ stayDate: day(night), priceCents: 5_000, priceSource: "SOLD" })) },
        } },
      } });
      return read(id);
    }
    /** The same booking, where another party has both beds. */
    async function overbooked(stamp?: Partial<typeof marker>): Promise<Editable> {
      const booking = await stamped(stamp);
      await approvedBooking(SEPTEMBER);
      return booking;
    }
    const addGuest = (booking: Editable) =>
      previewAndAddGuests(booking.id, [{ firstName: "Ann", lastName: "Two", ageTier: "ADULT", isMember: false }], { notifyMember: false });
    const officerMove = ([checkIn, checkOut]: Stay): BatchModifyInput => ({ checkIn, checkOut, adminOverride: true, pricingMode: "recalculate" });

    it.each([
      ["a corrected name", correctedName],
      ["a saved credit choice", (): BatchModifyInput => ({ applyCreditCents: 0 })],
    ])("keeps the approval through %s, so the payment link still takes payment", async (_what, input) => {
      const booking = await overbooked();
      await edit(booking, input(booking));
      expect(await read(booking.id)).toMatchObject(marker);
      expect(await payByLink(booking.id)).toMatchObject({ clientSecret: expect.stringMatching(/-client$/) });
    });

    it("is refused payment without the approval, which is what losing it cost", async () => {
      const booking = await overbooked({});
      await expect(payByLink(booking.id)).rejects.toMatchObject({ status: 409 });
    });

    it("loses the approval when it moves to nights with room, and gains a new one when let in on full nights", async () => {
      const booking = await overbooked();
      await edit(booking, officerMove(OCTOBER));
      expect(await read(booking.id)).toMatchObject({ checkIn: day(OCTOBER[0]), capacityOverriddenAt: null, capacityOverriddenByMemberId: null });

      await expect(edit(booking, officerMove(SEPTEMBER))).rejects.toMatchObject({ code: "OVER_CAPACITY_CONFIRM_REQUIRED" });
      await edit(booking, { ...officerMove(SEPTEMBER), confirmOverCapacity: true });
      const letIn = await read(booking.id);
      expect(letIn).toMatchObject({ checkIn: day(SEPTEMBER[0]), capacityOverriddenAt: expect.any(Date), capacityOverriddenByMemberId: OFFICER });
      expect(letIn.capacityOverriddenAt).not.toEqual(marker.capacityOverriddenAt);
    });

    // ALP-1384: a guest added in Edit Booking, through the route itself.
    it("loses the approval when a guest is added and the party fits, so it cannot pay once its beds have gone", async () => {
      const booking = await stamped();
      const added = await addGuest(booking);
      expect(added.status, await added.clone().text()).toBe(200);
      await approvedBooking(SEPTEMBER);
      await expect(payByLink(booking.id)).rejects.toMatchObject({ status: 409 });
      const after = await read(booking.id);
      expect(after).toMatchObject({ status: "PAYMENT_PENDING", capacityOverriddenAt: null, capacityOverriddenByMemberId: null });
      expect(after.guests).toHaveLength(2);
    });

    it("keeps the approval when a guest is refused because the lodge is full", async () => {
      const booking = await overbooked();
      expect((await addGuest(booking)).status).toBe(400);
      const after = await read(booking.id);
      expect(after).toMatchObject(marker);
      expect(after.guests).toHaveLength(1);
    });
  });

  /**
   * The requester, who has a login by now, edits a party with no adult that an older
   * edit marked as needing a review nobody was asked for, so it parks for one.
   */
  async function requesterEdit(booking: Approved, extra: BatchModifyInput = {}) {
    await prisma.member.update({ where: { id: booking.memberId! }, data: { canLogin: true } });
    await prisma.booking.update({ where: { id: booking.id }, data: { requiresAdminReview: true } });
    return edit(
      booking,
      { ...correctedName(booking), memberReviewJustification: "Their parents are next door.", ...extra },
      { id: booking.memberId!, role: Role.USER },
    );
  }

  it.each([
    ["off", false],
    ["on, with check-in outside the hold days", true],
  ])("a booking an older edit left without beds goes back to PAYMENT_PENDING from review, with the hold %s", async (_when, enabled) => {
    await setHold({ enabled });
    const booking = await approvedBooking(SEPTEMBER, "YOUTH");
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "PAYMENT_PENDING", nonMemberHoldUntil: null } });
    await requesterEdit(booking);
    expect(await read(booking.id)).toMatchObject({ status: "AWAITING_REVIEW", nonMemberHoldUntil: null });

    expect((await reviewRoute(post("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: await reviewCardKey(booking.id) }), params(booking))).status).toBe(200);
    expect(await read(booking.id)).toMatchObject({ status: "PAYMENT_PENDING", nonMemberHoldUntil: null });
    expect(await holdsBeds(booking.id)).toBe(false);
  });

  it("an edit that parks it cannot also save account credit, which PENDING never spends", async () => {
    const booking = await approvedBooking(SEPTEMBER, "YOUTH");
    await expect(requesterEdit(booking, { applyCreditCents: 1_000 })).rejects.toMatchObject({ status: 400 });
    expect(await read(booking.id)).toMatchObject({ creditElectionCents: null, adminReviewStatus: null });
    // The mark this suite made is taken off again, or it would block the payment link.
    await prisma.booking.update({ where: { id: booking.id }, data: { requiresAdminReview: false } });
    await expectBedsKept(booking);
  });

  it("a requester's edit that parks it for review, and the officer's release", async () => {
    const booking = await approvedBooking(SEPTEMBER, "YOUTH");
    await requesterEdit(booking);
    expect(await read(booking.id)).toMatchObject({ status: "AWAITING_REVIEW", nonMemberHoldUntil: booking.nonMemberHoldUntil });
    expect(await holdsBeds(booking.id)).toBe(true);

    const released = await reviewRoute(post("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: await reviewCardKey(booking.id) }), params(booking));
    expect(released.status).toBe(200);
    await expectBedsKept(booking);
  });

  /** An approved request booking whose edit, before ALP-1255, moved it to PAYMENT_PENDING, which holds no beds. */
  async function movedToPaymentPendingBeforeTheDeploy() {
    await setHold({ enabled: true });
    const booking = await approvedBooking(SEPTEMBER, "YOUTH");
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "PAYMENT_PENDING", nonMemberHoldUntil: null } });
    return booking;
  }

  /**
   * What main left behind: that booking, then parked with a deadline by a second
   * edit, with the hold on. `whileUnheld` runs between the two. The edit here
   * writes no such deadline, and is refused once the beds are sold (ALP-1276), so
   * it parks the booking first, and the unheld gap and the deadline are written
   * by hand.
   */
  async function parkedBeforeTheDeploy<T>(whileUnheld: () => Promise<T>) {
    const booking = await movedToPaymentPendingBeforeTheDeploy();
    await requesterEdit(booking);
    expect((await read(booking.id)).status).toBe("AWAITING_REVIEW");
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "PAYMENT_PENDING" } });
    const between = await whileUnheld();
    const nonMemberHoldUntil = day("2026-08-25");
    await prisma.booking.update({ where: { id: booking.id }, data: { status: "AWAITING_REVIEW", nonMemberHoldUntil } });
    return { booking: { ...booking, nonMemberHoldUntil }, between };
  }

  it("ALP-1276: an edit cannot park one that lost its beds into beds another party now has", async () => {
    const first = await movedToPaymentPendingBeforeTheDeploy();
    const second = await approvedBooking(SEPTEMBER);
    await expect(requesterEdit(first)).rejects.toMatchObject({ status: 400, message: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE });
    expect(await read(first.id)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: null });
    expect(await holdsBeds(first.id)).toBe(false);
    await expectBedsKept(second);
  });

  it("a release never takes back beds that were sold before the deploy", async () => {
    const { booking: first, between: second } = await parkedBeforeTheDeploy(() => approvedBooking(SEPTEMBER));
    const released = await reviewRoute(post("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: await reviewCardKey(first.id) }), params(first));
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ success: true, decision: "APPROVED", bedsNotGivenBack: true });
    expect(await read(first.id)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
    expect(await holdsBeds(first.id)).toBe(false);
    await expectBedsKept(second);
  });

  it("a release gives back beds that nobody took before the deploy", async () => {
    const { booking } = await parkedBeforeTheDeploy(async () => undefined);
    expect((await reviewRoute(post("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: await reviewCardKey(booking.id) }), params(booking))).status).toBe(200);
    await expectBedsKept(booking);
  });

  // Ann's nights are set by hand: a quoted booking refuses night edits. Counting
  // the party for the whole stay fails both rows. Counting Ann from her first
  // night to her last fails the second, where only her night rows show the gap.
  it.each<[string, string[], Stay]>([
    ["stays one night of three", ["2026-09-01"], ["2026-09-02", "2026-09-04"]],
    ["is away for the middle night", ["2026-09-01", "2026-09-03"], ["2026-09-02", "2026-09-03"]],
  ])("a release counts each guest's own nights when one %s and another party has her bed", async (_what, nights, away) => {
    const booking = await approvedBooking(SEPTEMBER, "YOUTH");
    await requesterEdit(booking);
    const ann = booking.guests.find((guest) => guest.firstName === "Ann")!;
    await prisma.bookingGuestNight.deleteMany({ where: { bookingGuestId: ann.id, stayDate: { notIn: nights.map(day) } } });
    const stayEnd = new Date(day(nights.at(-1)!).getTime() + 86_400_000);
    const trimmed = await prisma.bookingGuest.update({ where: { id: ann.id }, data: { stayEnd }, include: { nights: true } });
    expect(trimmed.nights).toHaveLength(nights.length);
    expect(await approve(await pricedRequest(away, "ADULT", 1))).toMatchObject({ type: "approved" });

    const released = await reviewRoute(post("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: await reviewCardKey(booking.id) }), params(booking));
    expect(await released.json()).toEqual({ success: true, decision: "APPROVED" });
    await expectBedsKept(booking);
  });

  it("\"Confirm pending guests now\" with money owing and no saved card is refused and writes nothing", async () => {
    const booking = await approvedBooking(SEPTEMBER);
    const response = await confirmRoute(post("POST", {}), params(booking));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This booking's beds are already held until it is paid, expires or is cancelled." });
    expect(await prisma.auditLog.count({ where: { targetId: booking.id, action: "booking.confirm_pending_guests" } })).toBe(0);
    await expectBedsKept(booking);
  });

  it("a corrected name racing the next party's approval", async () => {
    const booking = await approvedBooking(SEPTEMBER);
    const next = await pricedRequest(SEPTEMBER);
    const [, approved] = await Promise.all([edit(booking, correctedName(booking)), approve(next)]);
    expect(approved).toMatchObject({ type: "capacityExceeded" });
    await expectBedsKept(booking);
  });
});
