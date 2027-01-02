/**
 * ALP-1363 (`INV-GUEST-021`, `INV-CAP-044`): accepting a waitlist offer at another
 * lodge books the party afresh, and an invited member's consent must not turn into
 * "nobody had to be asked" on the way. Against real PostgreSQL, because what
 * matters is the columns, status and review the accept COMMITS.
 *
 * Sam waits at one lodge for 1 to 4 September 2026 with a child and Anna, an adult
 * member Sam invited, and is offered the other lodge on 28 August.
 */
import type { MemberGuestConsentStatus, Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { releaseBookingFinancialHistoryForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const h = vi.hoisted(() => ({
  guestMail: [] as Array<{ name: string; args: Record<string, unknown> }>,
  /** What the club does about unpaid subscriptions; null leaves the real answer. */
  lockoutMode: null as string | null,
  beforeCreate: null as (() => Promise<unknown>) | null,
  /** Runs inside the create's transaction, once it has seen member guests still on. */
  afterStillOn: null as (() => Promise<unknown>) | null,
}));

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
vi.mock("@/lib/email/member-guest", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      name.startsWith("send") ? async (args: Record<string, unknown>) => { h.guestMail.push({ name, args }); } : value,
    ]),
  );
});
vi.mock("@/lib/member-subscription-eligibility", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-subscription-eligibility");
  return { ...actual, resolveSubscriptionLockoutMode: async () => h.lockoutMode ?? actual.resolveSubscriptionLockoutMode() };
});
vi.mock("@/lib/booking-create", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/booking-create");
  return {
    ...actual,
    createConfirmedBooking: async (...args: Parameters<typeof actual.createConfirmedBooking>) => {
      await h.beforeCreate?.();
      return actual.createConfirmedBooking(...args);
    },
  };
});

vi.mock("@/lib/member-guest-add-policy", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-guest-add-policy");
  return {
    ...actual,
    assertMemberGuestsCanStillAnswer: async (...args: Parameters<typeof actual.assertMemberGuestsCanStillAnswer>) => {
      await actual.assertMemberGuestsCanStillAnswer(...args);
      await h.afterStillOn?.();
    },
  };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "alp1363";
const LODGE_A = `${PREFIX}lodgea`;
const LODGE_B = `${PREFIX}lodgeb`;
const SAM = `${PREFIX}sam`;
const ANNA = `${PREFIX}anna`;
const ENTRY = `${PREFIX}entry`;
const NIGHT_CENTS = 5000;

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const NOW = new Date("2026-08-28T02:00:00.000Z");
/** The start of 1 September at the club, when the stored request lapses. */
const DEADLINE = new Date("2026-08-31T12:00:00.000Z");
const NIGHTS = ["2026-09-01", "2026-09-02", "2026-09-03"].map(day);

const NOT_ANSWERED = {
  consentStatus: "PENDING", consentRequestedAt: day("2026-08-25"), consentRespondedAt: null,
  consentRespondedByMemberId: null, consentExpiresAt: DEADLINE,
} as const;
const AGREED = { ...NOT_ANSWERED, consentStatus: "CONFIRMED", consentRespondedAt: day("2026-08-26"), consentRespondedByMemberId: ANNA } as const;
const DECLINED = { ...AGREED, consentStatus: "DECLINED" } as const;
/** Asked now, by the club's 7 days cut to the start of the day before check-in. */
const ASKED_AGAIN = { ...NOT_ANSWERED, consentRequestedAt: NOW, consentExpiresAt: new Date("2026-08-30T12:00:00.000Z") } as const;

let prisma: PrismaClient;
let waitlist: typeof import("@/lib/waitlist");
let email: typeof import("@/lib/email");
let consentService: typeof import("@/lib/member-guest-consent-service");
let runExpiry: (typeof import("@/lib/cron-member-guest-consent-expiry"))["runMemberGuestConsentExpiryCron"];
let clubMemberGuests = false;
let clubSettings: Prisma.MemberGuestSettingsUncheckedCreateInput | null = null;

type Consent = {
  consentStatus: MemberGuestConsentStatus;
  consentRequestedAt: Date | null;
  consentRespondedAt: Date | null;
  consentRespondedByMemberId: string | null;
  consentExpiresAt: Date | null;
};

const guest = (over: Partial<Prisma.BookingGuestUncheckedCreateWithoutBookingInput>) => ({
  firstName: "Kid", lastName: "Test", ageTier: "CHILD" as const, isMember: false,
  stayStart: day("2026-09-01"), stayEnd: day("2026-09-04"), priceCents: NIGHT_CENTS * NIGHTS.length,
  nights: { create: NIGHTS.map((stayDate) => ({ stayDate, priceCents: NIGHT_CENTS, priceSource: "SOLD" as const })) },
  ...over,
});

/** Sam's waitlist entry: Anna with the consent given, and a child unless another party is named. */
async function waiting(anna: Consent, others = [guest({})], ageTier: "ADULT" | "YOUTH" = "ADULT") {
  const guests = [guest({ firstName: "Anna", ageTier, isMember: true, memberId: ANNA, ...anna }), ...others];
  const total = guests.length * NIGHTS.length * NIGHT_CENTS;
  await prisma.booking.create({
    data: {
      id: ENTRY, memberId: SAM, lodgeId: LODGE_A, checkIn: day("2026-09-01"), checkOut: day("2026-09-04"),
      status: "WAITLISTED", totalPriceCents: total, finalPriceCents: total,
      guests: { create: guests },
      waitlistAlternateLodges: { create: [{ lodgeId: LODGE_B }] },
    },
  });
}

const setCapacity = (lodgeId: string, capacity: number) =>
  prisma.lodgeSettings.upsert({ where: { id: lodgeId }, create: { id: lodgeId, lodgeId, capacity }, update: { capacity } });
const setRates = (pricePerNightCents: number, lodgeId = LODGE_B) =>
  prisma.membershipTypeSeasonRate.updateMany({ where: { seasonId: `${lodgeId}season` }, data: { pricePerNightCents } });
async function clubSets(over: { approvalRequired?: boolean; memberGuests?: boolean }) {
  const memberGuests = over.memberGuests ?? true;
  const approvalRequired = over.approvalRequired ?? true;
  await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { memberGuests }, update: { memberGuests }, select: { id: true } });
  await prisma.memberGuestSettings.upsert({
    where: { id: "default" }, create: { id: "default", approvalRequired, pendingHoldExpiryDays: 7 }, update: { approvalRequired, pendingHoldExpiryDays: 7 },
  });
}

const pass = (lodgeId = LODGE_B) =>
  waitlist.processWaitlistForDates({ checkIn: day("2026-09-01"), checkOut: day("2026-09-04"), lodgeId }, CLUB_FORMAT_TEST);
const accept = (shownCheckIn = "2026-09-01") =>
  waitlist.confirmWaitlistOffer(ENTRY, SAM, CLUB_FORMAT_TEST, { shownCheckIn: day(shownCheckIn) });
const booking = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id } });
const annaOn = (bookingId: string) =>
  prisma.bookingGuest.findFirstOrThrow({
    where: { bookingId, memberId: ANNA },
    select: { consentStatus: true, consentRequestedAt: true, consentRespondedAt: true, consentRespondedByMemberId: true, consentExpiresAt: true },
  });
const annaRowId = async (bookingId: string) =>
  (await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId, memberId: ANNA }, select: { id: true } })).id;
/** What the offer email was told to say. */
const offerSaid = () => vi.mocked(email.sendWaitlistOfferEmail).mock.calls.at(-1)?.at(-1);

/** Offered the other lodge, and accepted; the new booking's id. */
async function offeredAndAccepted(): Promise<string> {
  await pass();
  expect((await booking(ENTRY)).waitlistOfferedLodgeId).toBe(LODGE_B);
  const answer = await accept();
  expect(answer).toMatchObject({ success: true, newBookingId: expect.any(String) });
  expect((await booking(ENTRY)).status).toBe("CANCELLED");
  return answer.newBookingId!;
}

async function clean() {
  const mine = { startsWith: PREFIX };
  const ids = { in: (await prisma.booking.findMany({ where: { memberId: mine }, select: { id: true } })).map((b) => b.id) };
  const guestIds = { in: (await prisma.bookingGuest.findMany({ where: { bookingId: ids }, select: { id: true } })).map((g) => g.id) };
  await releaseBookingFinancialHistoryForTeardown(prisma, ids.in);
  await releaseMemberJournalsForTeardown(prisma, [SAM, ANNA]);
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: ids }, { entityId: guestIds }, { memberId: mine }, { subjectMemberId: mine }] } });
  await prisma.bookingModification.deleteMany({ where: { bookingId: ids } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: ids } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingWaitlistAlternateLodge.deleteMany({ where: { bookingId: ids } });
  await prisma.payment.deleteMany({ where: { bookingId: ids } });
  await prisma.booking.deleteMany({ where: { id: ids } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: mine } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { lodgeId: { in: [LODGE_A, LODGE_B] } } });
}

(RUN ? describe : describe.skip)("an invited member when a waitlist offer moves the party to another lodge (real PostgreSQL)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "waitlist-cross-lodge-consent.realdb.test.ts");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("@/lib/prisma"));
    waitlist = await import("@/lib/waitlist");
    email = await import("@/lib/email");
    consentService = await import("@/lib/member-guest-consent-service");
    ({ runMemberGuestConsentExpiryCron: runExpiry } = await import("@/lib/cron-member-guest-consent-expiry"));
    clubMemberGuests = (await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { memberGuests: true } }))?.memberGuests ?? false;
    clubSettings = await prisma.memberGuestSettings.findUnique({ where: { id: "default" } });
    await clean();
    const types = await prisma.membershipType.findMany({ where: { key: { in: ["NON_MEMBER", "FULL"] } }, select: { id: true } });
    for (const id of [LODGE_A, LODGE_B]) {
      await prisma.lodge.upsert({ where: { id }, create: { id, name: id, slug: id, active: true }, update: { active: true } });
      await prisma.season.deleteMany({ where: { lodgeId: id } });
      await prisma.season.create({
        data: {
          id: `${id}season`, name: "Winter", type: "WINTER", active: true, lodgeId: id,
          startDate: day("2026-08-01"), endDate: day("2026-09-30"),
          membershipTypeRates: {
            create: types.flatMap(({ id: membershipTypeId }) =>
              (["ADULT", "CHILD", null] as const).map((ageTier) => ({ membershipTypeId, ageTier, pricePerNightCents: NIGHT_CENTS }))),
          },
        },
      });
    }
    for (const [id, firstName] of [[SAM, "Sam"], [ANNA, "Anna"]] as const) {
      await prisma.member.upsert({
        where: { id },
        create: { id, email: `${id}@example.invalid`, passwordHash: "x", firstName, lastName: "Test", ageTier: "ADULT", canLogin: true },
        update: {},
      });
    }
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.setSystemTime(NOW);
    h.guestMail.length = 0;
    h.lockoutMode = null;
    h.beforeCreate = null;
    h.afterStillOn = null;
    await clean();
    await prisma.member.update({ where: { id: ANNA }, data: { ageTier: "ADULT" } });
    await clubSets({});
    await setRates(NIGHT_CENTS);
    await setCapacity(LODGE_A, 0);
    await setCapacity(LODGE_B, 3);
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    const mine = { startsWith: PREFIX };
    await prisma.clubModuleSettings.updateMany({ data: { memberGuests: clubMemberGuests } });
    await prisma.memberGuestSettings.deleteMany({ where: { id: "default" } });
    if (clubSettings) await prisma.memberGuestSettings.create({ data: clubSettings });
    await prisma.season.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    await prisma.$disconnect();
  });

  it.each<[string, Consent, { now: Consent; before: Consent["consentStatus"]; membersAskedAgain: boolean; asked: number }]>([
    ["has not answered: still waiting, on the same deadline", NOT_ANSWERED, { now: NOT_ANSWERED, before: "EXPIRED", membersAskedAgain: true, asked: 1 }],
    ["agreed: asked again for this lodge", AGREED, { now: ASKED_AGAIN, before: "CONFIRMED", membersAskedAgain: true, asked: 1 }],
    ["declined: still declined, and not asked", DECLINED, { now: DECLINED, before: "DECLINED", membersAskedAgain: false, asked: 0 }],
  ])("sends a child to the officer when the only adult %s", async (_, stored, expected) => {
    await waiting(stored);
    const newId = await offeredAndAccepted();

    expect(offerSaid()).toMatchObject({ reviewBeforePayment: true, membersAskedAgain: expected.membersAskedAgain });
    expect(await booking(newId)).toMatchObject({
      lodgeId: LODGE_B, status: "AWAITING_REVIEW", requiresAdminReview: true, adminReviewStatus: "PENDING",
      memberReviewJustification: "Automatic: no adult has agreed to stay at this lodge, and the waitlist entry had no written reason.",
    });
    expect(await annaOn(newId)).toEqual(expected.now);
    expect((await annaOn(ENTRY)).consentStatus).toBe(expected.before);
    expect(h.guestMail).toHaveLength(expected.asked);
    if (expected.asked) {
      expect(h.guestMail[0]).toMatchObject({
        name: "sendMemberGuestConsentRequestEmail",
        args: {
          bookingId: newId, email: `${ANNA}@example.invalid`, lodgeId: LODGE_B, consentExpiresAt: expected.now.consentExpiresAt,
          consentUrl: expect.stringContaining(`/bookings/${newId}#consent`),
        },
      });
    }
  });

  // `INV-HOST-055`: night by night, at the lodge making the offer.
  describe("a child with an adult on the first night only", () => {
    const firstNightOnly = () => waiting(AGREED, [
      guest({ firstName: "Dad", ageTier: "ADULT", stayEnd: day("2026-09-02"), nights: { create: [{ stayDate: NIGHTS[0]!, priceCents: NIGHT_CENTS, priceSource: "SOLD" as const }] } }),
      guest({}),
    ]);

    it("goes to the officer for the other two nights", async () => {
      await firstNightOnly();
      const newId = await offeredAndAccepted();
      expect(offerSaid()).toMatchObject({ reviewBeforePayment: true });
      const child = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: newId, ageTier: "CHILD" } });
      expect(await booking(newId)).toMatchObject({
        status: "AWAITING_REVIEW", adminReviewStatus: "PENDING",
        adultSupervisionEvidence: { uncovered: [{ guestId: child.id, nights: ["2026-09-02", "2026-09-03"] }] },
      });
    });

    it("may pay at once where the offering lodge allows it, whatever the member's own lodge says", async () => {
      await prisma.adultMemberHostingPolicy.create({ data: { lodgeId: LODGE_B, scopeKey: LODGE_B, mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode: "DISABLED" } });
      await firstNightOnly();
      const newId = await offeredAndAccepted();
      expect(offerSaid()).toMatchObject({ reviewBeforePayment: false });
      expect(await booking(newId)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false });
    });
  });

  // `INV-HOST-062`: the offer and the booking it becomes go by Anna's record, not the age on the entry.
  describe.each([NIGHT_CENTS, 0])("Anna's age on her record has changed since she joined the queue, at %i cents a night", (cents) => {
    it.each([
      { row: "YOUTH", record: "ADULT", review: false },
      { row: "ADULT", record: "YOUTH", review: true },
    ] as const)("$row on the entry, $record now: an officer looks is $review, in the offer and in the booking", async ({ row, record, review }) => {
      await clubSets({ approvalRequired: false });
      await setRates(cents);
      await prisma.member.update({ where: { id: ANNA }, data: { ageTier: record } });
      await waiting(AGREED, [guest({})], row);
      const newId = await offeredAndAccepted();

      expect(offerSaid()).toMatchObject({ reviewBeforePayment: review });
      expect(await booking(newId)).toMatchObject({
        status: review ? "AWAITING_REVIEW" : cents ? "PAYMENT_PENDING" : "PAID",
        requiresAdminReview: review, adminReviewStatus: review ? "PENDING" : null, finalPriceCents: cents * NIGHTS.length * 2,
      });
      // The age the price was quoted on stays on the row.
      expect(await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: newId, memberId: ANNA } })).toMatchObject({ ageTier: row, priceCents: cents * NIGHTS.length });
    });
  });

  it("sends a stay with nothing to pay to the officer too", async () => {
    await setRates(0);
    await waiting(AGREED);
    expect(await booking(await offeredAndAccepted())).toMatchObject({ status: "AWAITING_REVIEW", finalPriceCents: 0 });
  });

  it("asks again but holds nothing up when no child is staying", async () => {
    await waiting(AGREED, []);
    const newId = await offeredAndAccepted();
    expect(offerSaid()).toMatchObject({ reviewBeforePayment: false, membersAskedAgain: true });
    expect(await booking(newId)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false });
    expect(await annaOn(newId)).toEqual(ASKED_AGAIN);
    expect(h.guestMail).toHaveLength(1);
  });

  it("keeps an agreed adult, and tells them, at a club that only notifies", async () => {
    await clubSets({ approvalRequired: false });
    await waiting(AGREED);
    const newId = await offeredAndAccepted();
    expect(offerSaid()).toMatchObject({ reviewBeforePayment: false, membersAskedAgain: false });
    expect(await booking(newId)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false });
    expect(await annaOn(newId)).toEqual({
      consentStatus: "CONFIRMED", consentRequestedAt: null, consentRespondedAt: null, consentRespondedByMemberId: null, consentExpiresAt: null,
    });
    expect(h.guestMail.map(({ name, args }) => [name, args.bookingId])).toEqual([["sendMemberGuestAddedEmail", newId]]);
  });

  it("still reads no answer as no answer once the club has switched member guests off, and emails nobody", async () => {
    await clubSets({ memberGuests: false });
    await waiting(NOT_ANSWERED);
    const newId = await offeredAndAccepted();
    expect(offerSaid()).toMatchObject({ reviewBeforePayment: true, membersAskedAgain: false });
    expect((await booking(newId)).status).toBe("AWAITING_REVIEW");
    expect((await annaOn(newId)).consentStatus).toBe("PENDING");
    expect(h.guestMail).toEqual([]);
  });

  it("does not offer the other lodge when an agreed member would have to be asked and member guests are off", async () => {
    await clubSets({ memberGuests: false });
    await waiting(AGREED);
    await pass();
    expect((await booking(ENTRY)).status).toBe("WAITLISTED");
    await setCapacity(LODGE_A, 3);
    await pass(LODGE_A);
    expect(await booking(ENTRY)).toMatchObject({ status: "WAITLIST_OFFERED", waitlistOfferedLodgeId: null });
  });

  it.each(["before acceptance", "between validation and creation"])("keeps Anna on the original waitlist when member guests switch off %s", async (when) => {
    await waiting(AGREED);
    await pass();
    expect((await booking(ENTRY)).status).toBe("WAITLIST_OFFERED");
    const switchOff = () => clubSets({ memberGuests: false });
    if (when === "before acceptance") await switchOff();
    const beforeCreate = vi.fn(switchOff);
    h.beforeCreate = beforeCreate;

    expect(await accept()).toMatchObject({ success: false, error: expect.stringContaining("returned to the waitlist") });
    expect(beforeCreate).toHaveBeenCalledTimes(when === "before acceptance" ? 0 : 1);
    expect(await booking(ENTRY)).toMatchObject({ status: "WAITLISTED", waitlistOfferedLodgeId: null });
    expect(await annaOn(ENTRY)).toEqual(AGREED);
    expect(await prisma.booking.count({ where: { memberId: SAM, lodgeId: LODGE_B } })).toBe(0);
    expect(h.guestMail).toEqual([]);
  });

  it.each([
    ["only its deadline moved: still that offer, and returned", { waitlistOfferExpiresAt: day("2026-08-30") }, "returned to the waitlist", "WAITLISTED"],
    ["the offer changed: left alone, and the member is told so", { waitlistOfferedPriceCents: 1 }, "offer changed", "WAITLIST_OFFERED"],
  ])("switched off while the accept runs, %s", async (_case, change, told, status) => {
    await waiting(AGREED);
    await pass();
    h.beforeCreate = async () => {
      await clubSets({ memberGuests: false });
      await prisma.booking.update({ where: { id: ENTRY }, data: change });
    };
    expect(await accept()).toMatchObject({ success: false, error: expect.stringContaining(told) });
    expect((await booking(ENTRY)).status).toBe(status);
    expect(await prisma.booking.count({ where: { memberId: SAM, lodgeId: LODGE_B } })).toBe(0);
  });

  it("makes a switch-off wait for a booking that has already seen member guests on", async () => {
    await waiting(AGREED);
    let switching: Promise<unknown> | undefined;
    let first: unknown;
    h.afterStillOn = async () => {
      switching = clubSets({ memberGuests: false }).then(() => "switched off");
      first = await Promise.race([switching, new Promise((resolve) => setTimeout(resolve, 500, "still waiting"))]);
    };
    const newId = await offeredAndAccepted();
    expect(first).toBe("still waiting");
    expect(await switching).toBe("switched off");
    expect(await annaOn(newId)).toEqual(ASKED_AGAIN);
    expect(h.guestMail.map(({ args }) => args.bookingId)).toEqual([newId]);
  });

  it("gives at least two hours to answer when the old deadline is nearly up or past", async () => {
    await waiting({ ...NOT_ANSWERED, consentExpiresAt: day("2026-08-28") });
    expect(await annaOn(await offeredAndAccepted())).toEqual({
      ...NOT_ANSWERED, consentExpiresAt: new Date("2026-08-28T04:00:00.000Z"),
    });
  });

  it("closes the old link, takes the new one, and leaves the review with the officer", async () => {
    await waiting(NOT_ANSWERED);
    const newId = await offeredAndAccepted();
    const say = async (bookingId: string, action: "APPROVE" | "DECLINE") =>
      consentService.respondToMemberGuestConsent({ bookingId, guestId: await annaRowId(bookingId), actorMemberId: ANNA, action, format: CLUB_FORMAT_TEST });

    for (const action of ["APPROVE", "DECLINE"] as const) await expect(say(ENTRY, action)).rejects.toThrow("Forbidden");
    expect((await annaOn(ENTRY)).consentStatus).toBe("EXPIRED");

    expect(await say(newId, "APPROVE")).toMatchObject({ outcome: "APPROVED" });
    expect((await annaOn(newId)).consentStatus).toBe("CONFIRMED");
    expect(await booking(newId)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING" });
  });

  it("lapses only on the new booking, so nobody hears about the closed entry", async () => {
    await waiting(NOT_ANSWERED);
    const newId = await offeredAndAccepted();
    const [oldRow, newRow] = [await annaRowId(ENTRY), await annaRowId(newId)];
    const swept = await runExpiry({ now: () => new Date("2026-09-01T00:00:00.000Z") });
    expect(swept).toMatchObject({ cronStatus: "SUCCESS", expiredGuestIds: expect.arrayContaining([newRow]) });
    expect(JSON.stringify(swept)).not.toContain(oldRow);
  });

  it("closes the request on a booking undone because its price moved, and asks nobody", async () => {
    await waiting(AGREED);
    await pass();
    h.beforeCreate = () => setRates(NIGHT_CENTS + 1000);
    expect(await accept()).toMatchObject({ success: false, updatedPriceCents: 6 * (NIGHT_CENTS + 1000) });

    const undone = await prisma.booking.findFirstOrThrow({ where: { memberId: SAM, lodgeId: LODGE_B } });
    expect(undone.status).toBe("CANCELLED");
    expect((await annaOn(undone.id)).consentStatus).toBe("EXPIRED");
    // The entry is untouched, so the member can confirm at the new price.
    expect((await booking(ENTRY)).status).toBe("WAITLIST_OFFERED");
    expect(await annaOn(ENTRY)).toEqual(AGREED);
    expect(h.guestMail).toEqual([]);
  });

  it("says the same when a night has passed and the member is asked to confirm again", async () => {
    await waiting(AGREED);
    await pass();
    vi.setSystemTime(new Date("2026-08-29T02:00:00.000Z"));
    await prisma.booking.update({ where: { id: ENTRY }, data: { waitlistOfferExpiresAt: day("2026-09-03") } });
    vi.setSystemTime(new Date("2026-09-01T22:00:00.000Z"));
    expect(await accept()).toMatchObject({
      code: "OFFER_NIGHTS_CHANGED", nightsChanged: { checkIn: day("2026-09-02"), reviewBeforePayment: true, membersAskedAgain: true },
    });
  });

  /*
    The paid-up adult rule (#2543): Sam's own subscription is unpaid, and Anna is
    the paid-up adult who makes the booking possible. Asked again, Anna is not one yet.
  */
  describe("where the party needs a paid-up adult", () => {
    beforeEach(async () => {
      const { seasonYearOfStoredDate } = await import("@/lib/financial-year");
      const { refreshFinancialYearConfig } = await import("@/lib/financial-year-server");
      const seasonYear = seasonYearOfStoredDate(day("2026-09-01"), await refreshFinancialYearConfig());
      await prisma.memberSubscription.create({ data: { memberId: ANNA, seasonYear, status: "PAID" } });
      await waiting(AGREED);
    });

    it("makes no offer the accept would refuse, and keeps the place for the member's own lodge", async () => {
      h.lockoutMode = "NON_MEMBER_PRICING";
      await pass();
      expect((await booking(ENTRY)).status).toBe("WAITLISTED");
      expect(email.sendWaitlistOfferEmail).not.toHaveBeenCalled();

      await setCapacity(LODGE_A, 3);
      await pass(LODGE_A);
      expect(await booking(ENTRY)).toMatchObject({ status: "WAITLIST_OFFERED", waitlistOfferedLodgeId: null });
    });

    it("offers the other lodge where the club only notifies, because Anna still counts", async () => {
      h.lockoutMode = "NON_MEMBER_PRICING";
      await clubSets({ approvalRequired: false });
      await pass();
      expect(await booking(ENTRY)).toMatchObject({ status: "WAITLIST_OFFERED", waitlistOfferedLodgeId: LODGE_B });
    });

    it("refuses once when the rule was switched on after the offer, and does not offer it again", async () => {
      await pass();
      h.lockoutMode = "NON_MEMBER_PRICING";
      expect(await accept()).toMatchObject({ success: false, code: "PAID_UP_ADULT_MEMBER_REQUIRED" });
      expect((await booking(ENTRY)).status).toBe("WAITLISTED");
      expect(await prisma.booking.count({ where: { memberId: SAM, lodgeId: LODGE_B } })).toBe(0);

      vi.mocked(email.sendWaitlistOfferEmail).mockClear();
      await pass();
      expect((await booking(ENTRY)).status).toBe("WAITLISTED");
      expect(email.sendWaitlistOfferEmail).not.toHaveBeenCalled();
    });
  });
});
