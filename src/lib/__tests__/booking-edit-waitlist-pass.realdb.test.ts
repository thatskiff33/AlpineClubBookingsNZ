/**
 * ALP-1219 (`INV-CAP-041`): an edit that frees a bed offers it to the waitlist,
 * against real PostgreSQL.
 *
 * Which nights an edit freed is read from the rows the edit wrote, so only a
 * database can prove it. The doors are real (the guest DELETE route, the batch
 * edit, the date change, the officer shift and the consent expiry), and so is
 * the offer pass: each case waits for the pass its edit started and looks at the
 * waitlisted bookings.
 *
 * The lodge has two beds and one paid booking of two guests fills them for three
 * nights. `EARLY` waits for the first night, `MIDDLE` for the second, `LATE` for the
 * last, `WHOLE` for all three. A case adds the ones it needs. The nights sit in a window no other suite
 * uses. Runs only against the guarded, disposable realdb database.
 */
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BatchModifyInput } from "@/lib/booking-modify";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { frozenTestNow } from "./helpers/clock";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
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
// The real pass, watched: a case awaits what its edit started.
vi.mock("@/lib/waitlist", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/waitlist");
  return { ...actual, processWaitlistForDates: vi.fn(actual.processWaitlistForDates) };
});
// Real too, held so one case can make an after-commit payment step throw.
vi.mock("@/lib/booking-modification-settlement", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/booking-modification-settlement");
  return { ...actual, createModificationAdditionalPaymentIntent: vi.fn(actual.createModificationAdditionalPaymentIntent) };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "ew1219";
const OWNER = `${PREFIX}owner`;
const OFFICER = `${PREFIX}officer`;
const GUEST_MEMBER = `${PREFIX}guestmember`;
const LODGE = `${PREFIX}lodge`;
const REQUEST = `${PREFIX}request`;
const PERIOD = `${PREFIX}period`;
const SEASON = `${PREFIX}season`;
const BOOKING = `${PREFIX}booking`;
const PAYMENT = `${PREFIX}payment`;
const STAYING = `${PREFIX}staying`;
const LEAVING = `${PREFIX}leaving`;
const EARLY = `${PREFIX}early`;
const MIDDLE = `${PREFIX}middle`;
const LATE = `${PREFIX}late`;
const WHOLE = `${PREFIX}whole`;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const N1 = day("2033-09-01");
const N2 = day("2033-09-02");
const N3 = day("2033-09-03");
const END = day("2033-09-04");
const WAITING = { [EARLY]: [N1, N2], [MIDDLE]: [N2, N3], [LATE]: [N3, END], [WHOLE]: [N1, END] } as const;

let prisma: PrismaClient;
let batches: typeof import("@/lib/booking-batch-modification-service");
let dates: typeof import("@/lib/booking-date-modification-service");
let consent: typeof import("@/lib/member-guest-consent-service");
let waitlist: typeof import("@/lib/waitlist");
let clubTime: typeof import("@/lib/club-time");
let removeGuestRoute: (typeof import("@/app/api/bookings/[id]/guests/[guestId]/route"))["DELETE"];
let role: SuiteEnvironmentRoleDeclaration | undefined;

async function clean(): Promise<void> {
  const ids = [BOOKING, EARLY, MIDDLE, LATE, WHOLE];
  const bookingId = { in: ids };
  const members = { startsWith: PREFIX };
  const modifications = await prisma.bookingModification.findMany({ where: { bookingId }, select: { id: true } });
  const localId = { in: [...ids, PAYMENT, ...modifications.map((row) => row.id)] };
  await prisma.xeroSyncOperation.deleteMany({ where: { localId } });
  await prisma.xeroObjectLink.deleteMany({ where: { localId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId: members }, { actorMemberId: members }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: members } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.memberCredit.deleteMany({ where: { memberId: members } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { id: REQUEST } });
  await prisma.bookingPeriod.deleteMany({ where: { id: PERIOD } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
}

/** The full lodge: one paid booking, two guests, three nights at $50 each. */
async function seedFullLodge(): Promise<void> {
  await prisma.booking.create({ data: {
    id: BOOKING, memberId: OWNER, lodgeId: LODGE, checkIn: N1, checkOut: END,
    status: "PAID", totalPriceCents: 30_000, finalPriceCents: 30_000, hasNonMembers: true,
  } });
  for (const id of [STAYING, LEAVING]) {
    await prisma.bookingGuest.create({ data: {
      id, bookingId: BOOKING, firstName: id === STAYING ? "Staying" : "Leaving", lastName: "Proof",
      ageTier: "ADULT", isMember: false, stayStart: N1, stayEnd: END, priceCents: 15_000,
      nights: { create: [N1, N2, N3].map((stayDate) => ({ stayDate, priceCents: 5_000, priceSource: "SOLD" as const })) },
    } });
  }
  const intent = ["pi", PREFIX, "primary"].join("_");
  await prisma.payment.create({ data: {
    id: PAYMENT, bookingId: BOOKING, amountCents: 30_000, source: "STRIPE", status: "SUCCEEDED", stripePaymentIntentId: intent,
    transactions: { create: { kind: "PRIMARY", source: "STRIPE", amountCents: 30_000, status: "SUCCEEDED", stripePaymentIntentId: intent } },
  } });
}

async function seedWaiting(...ids: Array<keyof typeof WAITING>): Promise<void> {
  for (const [index, id] of ids.entries()) {
    const [checkIn, checkOut] = WAITING[id]!;
    await prisma.booking.create({ data: {
      id, memberId: OWNER, lodgeId: LODGE, checkIn, checkOut, status: "WAITLISTED",
      createdAt: new Date(Date.UTC(2026, 4, 1, 9, index)), totalPriceCents: 0, finalPriceCents: 0,
      guests: { create: { firstName: "Waiting", lastName: id, ageTier: "ADULT", isMember: false, stayStart: checkIn, stayEnd: checkOut, priceCents: 0 } },
    } });
  }
}

/** Make it an approved, unpaid booking request: `PENDING`, holding its beds, with the non-member hold off for these nights. */
async function makeUnpaidRequestBooking(): Promise<void> {
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT } });
  await prisma.payment.deleteMany({ where: { id: PAYMENT } });
  await prisma.booking.update({ where: { id: BOOKING }, data: { status: "PENDING" } });
  await prisma.bookingPeriod.create({ data: {
    id: PERIOD, name: "Hold off", startDate: N1, endDate: END, nonMemberHoldEnabled: false, cancellationRules: [], lodgeId: LODGE,
  } });
  await prisma.bookingRequest.create({ data: {
    id: REQUEST, status: "CONVERTED", contactFirstName: "Request", contactLastName: "Proof", contactEmail: `${REQUEST}@example.invalid`,
    checkIn: N1, checkOut: END, guests: [], lodgeId: LODGE, convertedBookingId: BOOKING,
  } });
}

const passes = () => vi.mocked(waitlist.processWaitlistForDates).mock;
/** The nights each pass was started for, once every pass has finished. */
async function startedPasses() {
  await Promise.all(passes().results.map((result) => result.value));
  return passes().calls.map(([freed]) => freed);
}
async function statusOf(id: string) {
  return (await prisma.booking.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
}

function edit(input: BatchModifyInput) {
  return {
    bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN }, input,
    ipAddress: "127.0.0.1", todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  };
}

async function deleteGuest() {
  return removeGuestRoute(
    new NextRequest(`http://localhost/api/bookings/${BOOKING}/guests/${LEAVING}`, {
      method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ settlementMethod: "credit" }),
    }),
    { params: Promise.resolve({ id: BOOKING, guestId: LEAVING }) },
  );
}

(RUN ? describe : describe.skip)("ALP-1219 an edit that frees a bed offers it to the waitlist, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1219 edit waitlist pass");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    batches = await import("@/lib/booking-batch-modification-service");
    dates = await import("@/lib/booking-date-modification-service");
    consent = await import("@/lib/member-guest-consent-service");
    waitlist = await import("@/lib/waitlist");
    clubTime = await import("@/lib/club-time");
    ({ DELETE: removeGuestRoute } = await import("@/app/api/bookings/[id]/guests/[guestId]/route"));
    await clean();
    for (const [id, memberRole] of [[OWNER, Role.USER], [OFFICER, Role.ADMIN], [GUEST_MEMBER, Role.USER]] as const) {
      await prisma.member.upsert({ where: { id }, create: {
        id, email: `${id}@example.invalid`, passwordHash: "not-a-password", firstName: "Waitlist", lastName: "Proof",
        ageTier: "ADULT", role: memberRole, canLogin: true,
      }, update: {} });
    }
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Edit waitlist proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 2 }, update: { capacity: 2 } });
    await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE } });
    await prisma.cancellationPolicy.create({ data: { lodgeId: LODGE, daysBeforeStay: 0, refundPercentage: 100, creditRefundPercentage: 100 } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Edit waitlist proof", type: "WINTER", startDate: N1, endDate: END, active: true,
      membershipTypeRates: { create: [{ membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: 5_000 }, { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: 5_000 }] },
    } });
  }, 120_000);

  beforeEach(async () => {
    vi.clearAllMocks();
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } };
    await clean();
    await seedFullLodge();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.cancellationPolicy.deleteMany({ where: { lodgeId: LODGE } });
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: { startsWith: PREFIX } } });
    } finally {
      raceSession.current = null;
      role?.restore();
    }
  });

  it.each(["modifyBookingDates", "adminShiftBookingDates"] as const)("%s skips an older entry for a kept night even when it fits", async (change) => {
    await seedWaiting(LATE, EARLY);
    await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 3 } });
    try {
      await dates[change]({
        bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
        input: { checkIn: "2033-09-02", checkOut: "2033-09-05" },
      });
      const freed = await startedPasses();
      expect(await statusOf(EARLY)).toBe("WAITLIST_OFFERED");
      expect(await statusOf(LATE)).toBe("WAITLISTED");
      expect(freed).toEqual([{ checkIn: N1, checkOut: N2, lodgeId: LODGE }]);
    } finally {
      await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 2 } });
    }
  });

  it("an officer moving an offered entry offers the nights it gave up to the next in the queue", async () => {
    await seedWaiting(WHOLE, EARLY);
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "CANCELLED" } });
    await prisma.booking.update({ where: { id: WHOLE }, data: { status: "WAITLIST_OFFERED", waitlistOfferExpiresAt: day("2026-07-03") } });
    await dates.adminShiftBookingDates({
      bookingId: WHOLE, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
      input: { checkIn: "2033-09-02", checkOut: "2033-09-05" },
    });
    expect(await startedPasses()).toEqual([{ checkIn: N1, checkOut: N2, lodgeId: LODGE }]);
    expect(await statusOf(EARLY)).toBe("WAITLIST_OFFERED");
  });

  it("a date change that only adds a night starts no pass", async () => {
    await seedWaiting(LATE);
    await dates.modifyBookingDates({
      bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
      input: { checkIn: "2033-09-01", checkOut: "2033-09-05" },
    });
    expect(await startedPasses()).toEqual([]);
    expect(await statusOf(LATE)).toBe("WAITLISTED");
  });

  it("a date change whose payment step throws after the save still offers the freed night", async () => {
    await seedWaiting(EARLY);
    const settlement = await import("@/lib/booking-modification-settlement");
    vi.mocked(settlement.createModificationAdditionalPaymentIntent).mockRejectedValueOnce(new Error("payments down"));
    await expect(dates.modifyBookingDates({
      bookingId: BOOKING, actor: { id: OFFICER, role: Role.ADMIN }, ipAddress: "127.0.0.1",
      input: { checkIn: "2033-09-02", checkOut: "2033-09-05" },
    })).rejects.toThrow("payments down");
    expect(await startedPasses()).toEqual([{ checkIn: N1, checkOut: N2, lodgeId: LODGE }]);
    expect(await statusOf(EARLY)).toBe("WAITLIST_OFFERED");
  });

  it("keeps an overlapping stay in join order after its first night and before checkout", async () => {
    await seedWaiting(WHOLE, MIDDLE);
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "CANCELLED" } });
    vi.setSystemTime(N2);
    try {
      const pass = await waitlist.processWaitlistForDates({ checkIn: N2, checkOut: N3, lodgeId: LODGE }, CLUB_FORMAT_TEST);
      expect(pass.offeredBookingId).toBe(WHOLE);
    } finally {
      vi.setSystemTime(frozenTestNow());
    }
  });

  it("removing a guest offers the bed to the next in the queue, and a replay starts no second pass", async () => {
    await seedWaiting(WHOLE);
    const response = await deleteGuest();
    expect(response.status).toBe(200);
    expect(await startedPasses()).toEqual([{ checkIn: N1, checkOut: END, lodgeId: LODGE }]);
    expect(await statusOf(WHOLE)).toBe("WAITLIST_OFFERED");

    expect((await deleteGuest()).status).toBe(404);
    expect(passes().calls).toHaveLength(1);
  });

  it("removing a guest in the booking editor offers the bed", async () => {
    await seedWaiting(WHOLE);
    await batches.modifyBookingBatch(edit({ removeGuestIds: [LEAVING], settlementMethod: "credit" }));
    expect(await startedPasses()).toEqual([{ checkIn: N1, checkOut: END, lodgeId: LODGE }]);
    expect(await statusOf(WHOLE)).toBe("WAITLIST_OFFERED");
  });

  it("shortening the stay in the booking editor offers the night given up and no other", async () => {
    await seedWaiting(EARLY, LATE);
    await batches.modifyBookingBatch(edit({ checkIn: "2033-09-01", checkOut: "2033-09-03", settlementMethod: "credit" }));
    expect(await startedPasses()).toEqual([{ checkIn: N3, checkOut: END, lodgeId: LODGE }]);
    expect(await statusOf(LATE)).toBe("WAITLIST_OFFERED");
    expect(await statusOf(EARLY)).toBe("WAITLISTED");
  });

  it("taking one guest off one night offers that night", async () => {
    await seedWaiting(LATE);
    await batches.modifyBookingBatch(edit({
      guestStayRanges: [{ guestId: LEAVING, stayStart: "2033-09-01", stayEnd: "2033-09-03" }], settlementMethod: "credit",
    }));
    expect(await startedPasses()).toEqual([{ checkIn: N3, checkOut: END, lodgeId: LODGE }]);
    expect(await statusOf(LATE)).toBe("WAITLIST_OFFERED");
  });

  it("an edit that frees no bed starts no pass", async () => {
    await seedWaiting(WHOLE);
    await batches.modifyBookingBatch(edit({ guestUpdates: [{ guestId: STAYING, firstName: "Stayin", lastName: "Proof" }] }));
    expect(await startedPasses()).toEqual([]);
    expect(await statusOf(WHOLE)).toBe("WAITLISTED");
  });

  it("nights freed on each side of a kept night go to someone waiting for one of them", async () => {
    // A bed is already free on the kept night, and `MIDDLE` is first in the queue for it.
    await prisma.bookingGuestNight.deleteMany({ where: { bookingGuestId: STAYING, stayDate: N2 } });
    await seedWaiting(MIDDLE, LATE);
    await batches.modifyBookingBatch(edit({
      guestStayRanges: [{ guestId: LEAVING, stayStart: "2033-09-02", stayEnd: "2033-09-03" }], settlementMethod: "credit",
    }));
    expect(await startedPasses()).toEqual([
      { checkIn: N1, checkOut: END, lodgeId: LODGE, runs: [{ checkIn: N1, checkOut: N2 }, { checkIn: N3, checkOut: END }] },
    ]);
    expect(await statusOf(LATE)).toBe("WAITLIST_OFFERED");
    expect(await statusOf(MIDDLE)).toBe("WAITLISTED");
  });

  it("a guest replaced on the same nights frees no bed", async () => {
    await seedWaiting(WHOLE);
    await batches.modifyBookingBatch(edit({
      removeGuestIds: [LEAVING], addGuests: [{ firstName: "New", lastName: "Proof", ageTier: "ADULT", isMember: false }], settlementMethod: "credit",
    }));
    expect(await prisma.bookingGuest.count({ where: { bookingId: BOOKING } })).toBe(2);
    expect(await startedPasses()).toEqual([]);
  });

  it("a booking that holds no bed frees none, through either door", async () => {
    await prisma.paymentTransaction.deleteMany({ where: { paymentId: PAYMENT } });
    await prisma.payment.deleteMany({ where: { id: PAYMENT } });
    await prisma.booking.update({ where: { id: BOOKING }, data: { status: "PAYMENT_PENDING" } });
    await batches.modifyBookingBatch(edit({ checkIn: "2033-09-01", checkOut: "2033-09-03" }));
    expect((await deleteGuest()).status).toBe(200);
    expect(await startedPasses()).toEqual([]);
  });

  it("a corrected name that costs a request booking its hold offers nobody the beds it still needs", async () => {
    await makeUnpaidRequestBooking();
    await seedWaiting(WHOLE);
    await prisma.bookingGuest.create({ data: {
      bookingId: WHOLE, firstName: "Waiting", lastName: "Two", ageTier: "ADULT", isMember: false, stayStart: N1, stayEnd: END, priceCents: 0,
    } });
    await batches.modifyBookingBatch(edit({ guestUpdates: [{ guestId: STAYING, firstName: "Stayin", lastName: "Proof" }] }));
    expect(await statusOf(BOOKING)).toBe("PAYMENT_PENDING");
    expect(await startedPasses()).toEqual([]);
    expect(await statusOf(WHOLE)).toBe("WAITLISTED");
  });

  it("and when it also loses a guest for a night, that night alone counts as freed", async () => {
    await makeUnpaidRequestBooking();
    // No door does both at once: a request booking's price is agreed, so an edit that removes somebody is refused.
    await expect(batches.modifyBookingBatch(edit({
      guestUpdates: [{ guestId: STAYING, firstName: "Stayin", lastName: "Proof" }], removeGuestIds: [LEAVING],
    }))).rejects.toThrow("negotiated booking-request price");
    expect(await startedPasses()).toEqual([]);
    // So the rule is held to the rows such an edit would leave.
    const { readNightsFreedByEdit } = await import("@/lib/booking-edit-freed-nights");
    const freed = await prisma.$transaction(async (tx) => {
      const before = await tx.booking.findUniqueOrThrow({ where: { id: BOOKING }, include: { guests: { include: { nights: true } } } });
      await tx.booking.update({ where: { id: BOOKING }, data: { status: "PAYMENT_PENDING" } });
      await tx.bookingGuestNight.deleteMany({ where: { bookingGuestId: LEAVING, stayDate: N3 } });
      return readNightsFreedByEdit(tx, before, day("2026-07-01"));
    });
    expect(freed).toEqual({ checkIn: N3, checkOut: END, lodgeId: LODGE });
  });

  it("a refused edit and a repeat of a saved one start no pass", async () => {
    await expect(batches.modifyBookingBatch(edit({ removeGuestIds: [STAYING, LEAVING], settlementMethod: "credit" }))).rejects.toThrow();
    expect(passes().calls).toEqual([]);

    const shorten = edit({ checkIn: "2033-09-01", checkOut: "2033-09-03", settlementMethod: "credit" });
    await batches.modifyBookingBatch(shorten);
    expect(await startedPasses()).toHaveLength(1);
    await batches.modifyBookingBatch(shorten).catch(() => undefined);
    expect(await startedPasses()).toHaveLength(1);
  });

  it("a pass that fails leaves the edit saved and answered", async () => {
    vi.mocked(waitlist.processWaitlistForDates).mockImplementationOnce(async () => { throw new Error("waitlist down"); });
    await expect(batches.modifyBookingBatch(edit({ removeGuestIds: [LEAVING], settlementMethod: "credit" }))).resolves.toBeDefined();
    expect(passes().calls).toHaveLength(1);
    expect(await prisma.bookingGuest.count({ where: { bookingId: BOOKING } })).toBe(1);
  });

  it("a caller's transaction that rolls back starts no pass and offers nothing", async () => {
    await seedWaiting(WHOLE);
    const preTransaction = await batches.prepareBatchModificationForCallerTransaction({ audience: "admin" });
    await expect(prisma.$transaction(async (tx) => {
      await batches.modifyBookingBatch({ ...edit({ removeGuestIds: [LEAVING], settlementMethod: "credit" }), tx, preTransaction });
      throw new Error("the caller gives up");
    }, { timeout: 20_000 })).rejects.toThrow("the caller gives up");
    expect(await startedPasses()).toEqual([]);
    expect(await statusOf(WHOLE)).toBe("WAITLISTED");
  });

  it("inside a caller's transaction the pass waits for the caller's after-commit step", async () => {
    await seedWaiting(WHOLE);
    const preTransaction = await batches.prepareBatchModificationForCallerTransaction({ audience: "admin" });
    const result = await prisma.$transaction(
      (tx) => batches.modifyBookingBatch({ ...edit({ removeGuestIds: [LEAVING], settlementMethod: "credit" }), tx, preTransaction }),
      { timeout: 20_000 },
    );
    expect(passes().calls).toEqual([]);
    await result.deferredPostCommit!();
    expect(await startedPasses()).toHaveLength(1);
    expect(await statusOf(WHOLE)).toBe("WAITLIST_OFFERED");
  });

  it("a member guest's lapsed request offers the bed it was holding", async () => {
    await prisma.bookingGuest.update({
      where: { id: LEAVING },
      data: { memberId: GUEST_MEMBER, isMember: true, consentStatus: "PENDING", consentExpiresAt: day("2026-06-30") },
    });
    await seedWaiting(WHOLE);
    const outcome = await consent.expireMemberGuestConsent({ guestId: LEAVING, format: CLUB_FORMAT_TEST, yearEndMonth: 3 });
    expect(outcome.outcome).toBe("EXPIRED");
    expect(passes().calls).toEqual([]);
    await consent.finaliseMemberGuestConsentTransition({
      bookingId: BOOKING, guestId: LEAVING, targetMemberId: GUEST_MEMBER, outcome, actorMemberId: null, format: CLUB_FORMAT_TEST,
    });
    expect(await startedPasses()).toEqual([{ checkIn: N1, checkOut: END, lodgeId: LODGE }]);
    expect(await statusOf(WHOLE)).toBe("WAITLIST_OFFERED");
  });
});
