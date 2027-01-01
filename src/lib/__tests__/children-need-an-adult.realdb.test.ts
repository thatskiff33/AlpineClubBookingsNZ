/**
 * ALP-1353 (`INV-HOST-054` to `INV-HOST-057`): every night a child stays needs an
 * adult who has agreed to come, under a club and lodge choice, through the real
 * doors against real PostgreSQL.
 *
 * What only a database can show: the review columns, the beds and the payment an
 * upgrade leaves alone; two halves of a split booking written in one transaction;
 * and an approval that covers only the nights it was shown.
 *
 * The upgrade rows are inserted by SQL that names neither new column, as v0.16.0
 * wrote them. Only the session, Stripe, the page cache, the delivery policy and the
 * mail transport are doubles. Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { BatchModifyInput } from "@/lib/booking-modify";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/stripe", async (importOriginal) =>
  (await import("./support/stripe-race-double")).stripeRaceDouble(await importOriginal()),
);
// Next's page cache only exists inside a running server.
vi.mock("@/lib/public-content-revalidation", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/public-content-revalidation")),
  revalidatePublicPageContent: vi.fn(),
}));
vi.mock("@/lib/environment-delivery-policy", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/environment-delivery-policy")),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email/internal")),
  getEmailTransporter: vi.fn(async () => ({
    transporter: { sendMail: async () => ({ messageId: "alp1353" }) },
    modeLabel: "alp1353 fake transport",
  })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "cna1353";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const SEASON = `${PREFIX}season`;
const NIGHT_CENTS = 5_000;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const FRI = "2026-09-04";
const SAT = "2026-09-05";
const SUN = "2026-09-06";
const MON = "2026-09-07";
const TUE = "2026-09-08";
const after = (iso: string) => new Date(day(iso).getTime() + 86_400_000).toISOString().slice(0, 10);

let prisma: PrismaClient;
let batches: typeof import("@/lib/booking-batch-modification-service");
let dates: typeof import("@/lib/booking-date-modification-service");
let clubTime: typeof import("@/lib/club-time");
let createRoute: typeof import("@/app/api/bookings/route");
let quoteRoute: typeof import("@/app/api/bookings/quote/route");
let modifyQuoteRoute: typeof import("@/app/api/bookings/[id]/modify-quote/route");
let modifyRoute: typeof import("@/app/api/bookings/[id]/modify/route");
let modifyDatesRoute: typeof import("@/app/api/bookings/[id]/modify-dates/route");
let guestsRoute: typeof import("@/app/api/bookings/[id]/guests/route");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let settingRoute: typeof import("@/app/api/admin/booking-policies/adult-member-hosting/route");
let copyRoute: typeof import("@/app/api/admin/bookings/[id]/copy/route");
let forceRoute: typeof import("@/app/api/admin/bookings/[id]/force-confirm/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;

type Tier = "ADULT" | "CHILD" | "YOUTH";
type Person = { id: string; name: string; tier: Tier; nights: string[] };
type Row = { id: string; ownerId: string; people: Person[] };

async function clean(): Promise<void> {
  const ids = (await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map(({ id }) => id);
  const bookingId = { in: ids };
  const memberId = { in: (await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } })).map(({ id }) => id) };
  const paymentId = { in: (await prisma.payment.findMany({ where: { bookingId }, select: { id: true } })).map(({ id }) => id) };
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: bookingId }, { localId: paymentId }] } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.memberCredit.deleteMany({ where: { memberId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.groupBookingJoin.deleteMany({ where: { bookingId } });
  await prisma.groupBooking.deleteMany({ where: { organiserBookingId: bookingId } });
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { parentBookingId: null } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

async function youngMember(): Promise<string> {
  const { id } = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Young", lastName: "Guest0", ageTier: "YOUTH", role: Role.USER, dateOfBirth: day("2011-01-01"),
  } });
  return id;
}

async function newMember(): Promise<string> {
  const { id } = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Pat", lastName: "Owner",
    ageTier: "ADULT", role: Role.USER, canLogin: true, dateOfBirth: day("1980-01-01"), emailVerified: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: id, role: "USER" } });
  return id;
}

type Seed = {
  status?: string;
  ownerId?: string;
  parentId?: string;
  review?: { status: "PENDING" | "APPROVED"; reason: string };
  paid?: boolean;
  /** Sorts the booking among others on the same nights, which are moved in id order. */
  order?: string;
};

/** A booking as v0.16.0 wrote it: plain SQL that names neither new column. */
async function seed(party: Array<[tier: Tier, nights: string[]]>, { status = "PAID", ownerId, parentId, review, paid = true, order = "" }: Seed = {}): Promise<Row> {
  const owner = ownerId ?? (await newMember());
  const id = `${PREFIX}b${order}${randomUUID()}`;
  const all = party.flatMap(([, nights]) => nights).sort();
  const total = all.length * NIGHT_CENTS;
  await prisma.$executeRaw`
    INSERT INTO "Booking" ("id", "memberId", "lodgeId", "checkIn", "checkOut", "status", "totalPriceCents", "finalPriceCents",
      "hasNonMembers", "parentBookingId", "requiresAdminReview", "adminReviewStatus", "adminReviewReason", "updatedAt")
    VALUES (${id}, ${owner}, ${LODGE}, ${day(all[0]!)}::date, ${day(after(all.at(-1)!))}::date, ${status}::"BookingStatus", ${total}, ${total},
      true, ${parentId ?? null}, ${review !== undefined}, ${review?.status ?? null}::"AdminReviewStatus", ${review?.reason ?? null}, now())`;
  const people: Person[] = [];
  for (const [index, [tier, nights]] of party.entries()) {
    const person = { id: `${PREFIX}g${randomUUID()}`, name: `${tier === "ADULT" ? "Grown" : "Young"} Guest${index}`, tier, nights };
    people.push(person);
    await prisma.$executeRaw`
      INSERT INTO "BookingGuest" ("id", "bookingId", "firstName", "lastName", "ageTier", "isMember", "stayStart", "stayEnd", "priceCents")
      VALUES (${person.id}, ${id}, ${person.name.split(" ")[0]}, ${person.name.split(" ")[1]}, ${tier}::"AgeTier", false,
        ${day(nights[0]!)}::date, ${day(after(nights.at(-1)!))}::date, ${nights.length * NIGHT_CENTS})`;
    for (const night of nights) {
      await prisma.$executeRaw`
        INSERT INTO "BookingGuestNight" ("id", "bookingGuestId", "stayDate", "priceCents", "priceSource")
        VALUES (${randomUUID()}, ${person.id}, ${day(night)}::date, ${NIGHT_CENTS}, 'SOLD'::"BookingGuestNightPriceSource")`;
    }
  }
  if (paid) {
    await prisma.payment.create({ data: { bookingId: id, amountCents: total, status: "SUCCEEDED", source: "STRIPE" } });
  }
  return { id, ownerId: owner, people };
}

const asMember = (id: string) => { raceSession.current = { user: { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } }; };
/** An address of its own per request: the rate limiter counts across runs on one database. */
const send = (method: string, body: unknown, url = "http://localhost/api") =>
  new NextRequest(url, { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
const params = (row: { id: string }) => ({ params: Promise.resolve({ id: row.id }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, any> });

/** The club's or the lodge's choice, saved through the settings route. */
async function choose(supervisionMode: "INHERIT" | "DISABLED" | "ADMIN_REVIEW_REQUIRED", lodgeId?: string) {
  asOfficer();
  const query = lodgeId ? `?lodgeId=${lodgeId}` : "";
  const now = await answer(await settingRoute.GET(send("GET", null, `http://localhost/api${query}`)));
  const saved = await answer(await settingRoute.PUT(send("PUT", {
    mode: now.body.mode, capacityMode: now.body.capacityMode ?? "NO_HOLD", hostScopes: now.body.hostScopes, supervisionMode,
    ...(now.body.configured ? { version: now.body.version } : {}), ...(lodgeId ? { lodgeId } : {}),
  })));
  expect(saved.http, JSON.stringify(saved.body)).toBe(200);
  return saved.body;
}

const guest = (tier: Tier, nights: string[], lastName = "Party") => ({
  firstName: tier === "ADULT" ? "Grown" : "Young", lastName, ageTier: tier, isMember: false,
  stayStart: nights[0], stayEnd: after(nights.at(-1)!), nights,
});
const FRIDAY_ADULT = [guest("ADULT", [FRI]), guest("CHILD", [FRI, SAT, SUN])];
const request = (guests: unknown[], extra: Record<string, unknown> = {}) => ({ checkIn: FRI, checkOut: MON, lodgeId: LODGE, guests, ...extra });
const create = async (guests: unknown[], extra: Record<string, unknown> = {}) => answer(await createRoute.POST(send("POST", request(guests, extra))));

const edit = (row: Row, input: BatchModifyInput, actor: "MEMBER" | "OFFICER" = "MEMBER") =>
  batches.modifyBookingBatch({
    bookingId: row.id, ipAddress: "127.0.0.1", input: { settlementMethod: "credit", ...input } as BatchModifyInput,
    actor: actor === "OFFICER" ? { id: OFFICER, role: Role.ADMIN } : { id: row.ownerId, role: Role.USER },
    todayAtClub: clubTime.requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
  });
const stays = (row: Row, nights: string[][]) => ({
  guestStayRanges: row.people.map((person, index) => ({
    guestId: person.id, stayStart: nights[index]![0]!, stayEnd: after(nights[index]!.at(-1)!), nights: nights[index]!,
  })),
});
type Actor = "MEMBER" | "OFFICER" | "OFFICER_WHO_OWNS_IT";
const signIn = (row: Row, actor: Actor) => {
  if (actor === "OFFICER") return asOfficer();
  asMember(row.ownerId);
  if (actor === "OFFICER_WHO_OWNS_IT") raceSession.current = { user: { id: row.ownerId, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
};
const preview = async (row: Row, change: Record<string, unknown>, actor: Actor = "MEMBER") => {
  signIn(row, actor);
  const { http, body } = await answer(await modifyQuoteRoute.POST(send("POST", change), params(row)));
  expect(http, JSON.stringify(body)).toBe(200);
  return body;
};
/** Edit Booking's own save, or the older date change, with the figures its preview showed. */
const save = async (row: Row, change: Record<string, unknown>, actor: Actor = "MEMBER", door: "modify" | "modify-dates" = "modify") => {
  const { quotedFigures } = await preview(row, change, actor);
  const route = door === "modify" ? modifyRoute : modifyDatesRoute;
  return answer(await route.PUT(send("PUT", { quotedFigures, settlementMethod: "credit", ...change }), params(row)));
};
const isMember = (person: Person, memberId: string) =>
  prisma.bookingGuest.update({ where: { id: person.id }, data: { memberId, isMember: true } });
const alerts = () => prisma.emailLog.count({ where: { templateName: "admin-minors-review", to: `${OFFICER}@example.invalid` } });

/** A corrected spelling: no price, night or person changes. */
const rename = (row: Row) => edit(row, { guestUpdates: [{ guestId: row.people[0]!.id, firstName: `${row.people[0]!.name.split(" ")[0]}e`, lastName: row.people[0]!.name.split(" ")[1]! }] });

const REVIEW = {
  requiresAdminReview: true, adminReviewReason: true, memberReviewJustification: true, adminReviewStatus: true, adminReviewNotes: true,
  adminReviewedById: true, adminReviewedAt: true, adultSupervisionEvidence: true, adultMemberHostingReviewStatus: true,
} as const;
const review = (row: { id: string }) => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, select: { status: true, ...REVIEW } });
/** Everything an upgrade must leave as it was. */
const untouched = async (rows: Row[]) =>
  Promise.all(rows.map(async (row) => ({
    booking: await review(row),
    payment: await prisma.payment.findUnique({ where: { bookingId: row.id }, select: { status: true, amountCents: true } }),
    beds: await prisma.bedAllocation.findMany({ where: { bookingId: row.id }, select: { bedId: true, stayDate: true }, orderBy: [{ stayDate: "asc" }, { bedId: "asc" }] }),
  })));

async function card(row: { id: string }) {
  asOfficer();
  const listed = await answer(await queueRoute.GET(send("GET", null, `http://localhost/api?status=PENDING&bookingId=${row.id}`)));
  return listed.body.data[0]?.reviewCard as { key: string; uncoveredNights: Array<{ name: string; nights: string[] }>; hostingNights: unknown[]; hostingPending: boolean };
}
async function approve(row: { id: string }, body: Record<string, unknown>) {
  asOfficer();
  return answer(await reviewRoute.PATCH(send("PATCH", { status: "APPROVED", notifyMember: false, ...body }), params(row)));
}

(RUN ? describe : describe.skip)("ALP-1353 children need an adult every night, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1353 children need an adult");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    batches = await import("@/lib/booking-batch-modification-service");
    dates = await import("@/lib/booking-date-modification-service");
    clubTime = await import("@/lib/club-time");
    createRoute = await import("@/app/api/bookings/route");
    quoteRoute = await import("@/app/api/bookings/quote/route");
    modifyQuoteRoute = await import("@/app/api/bookings/[id]/modify-quote/route");
    modifyRoute = await import("@/app/api/bookings/[id]/modify/route");
    modifyDatesRoute = await import("@/app/api/bookings/[id]/modify-dates/route");
    guestsRoute = await import("@/app/api/bookings/[id]/guests/route");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    settingRoute = await import("@/app/api/admin/booking-policies/adult-member-hosting/route");
    copyRoute = await import("@/app/api/admin/bookings/[id]/copy/route");
    forceRoute = await import("@/app/api/admin/bookings/[id]/force-confirm/route");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Review", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Children proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 20 }, update: { capacity: 20 } });
    await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON } });
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Children proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: NIGHT_CENTS })) },
    } });
  }, 120_000);
  beforeEach(clean);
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
      raceSession.current = null;
      role?.restore();
      await prisma?.$disconnect();
    }
  });

  describe("bookings from before the upgrade", () => {
    const OLD_REASON = "This booking does not include an adult guest, so it should be reviewed by an admin.";
    async function oldBookings() {
      const fridayAdult = await seed([["ADULT", [FRI]], ["CHILD", [FRI, SAT]]]);
      const approved = await seed([["CHILD", [FRI, SAT]]], { review: { status: "APPROVED", reason: OLD_REASON } });
      const pending = await seed([["YOUTH", [FRI, SAT]]], { review: { status: "PENDING", reason: OLD_REASON } });
      const parent = await seed([["ADULT", [FRI, SAT]]]);
      const child = await seed([["CHILD", [FRI, SAT]]], {
        ownerId: parent.ownerId, parentId: parent.id, status: "PENDING", paid: false, review: { status: "PENDING", reason: OLD_REASON },
      });
      return { fridayAdult, approved, pending, parent, child };
    }

    it("a setting change, a read and a corrected name leave every review, status, payment and bed alone", async () => {
      const rows = await oldBookings();
      const list = [rows.fridayAdult, rows.approved, rows.pending, rows.parent];
      const before = await untouched([...list, rows.child]);

      await choose("DISABLED");
      await choose("ADMIN_REVIEW_REQUIRED", LODGE);
      await choose("INHERIT", LODGE);
      await choose("ADMIN_REVIEW_REQUIRED");
      await card(rows.pending);
      for (const row of list) await rename(row);

      expect(await untouched([...list, rows.child])).toEqual(before);
    });

    it("adding an uncovered night opens a review for that night, its card shows the old gap too, and the booking stays paid", async () => {
      const { fridayAdult } = await oldBookings();
      await edit(fridayAdult, { checkOut: MON, ...stays(fridayAdult, [[FRI], [FRI, SAT, SUN]]), memberReviewJustification: "Their aunt is there." });
      const child = fridayAdult.people[1]!;
      expect(await review(fridayAdult)).toMatchObject({
        status: "PAID", adminReviewStatus: "PENDING", memberReviewJustification: "Their aunt is there.",
        adultSupervisionEvidence: { uncovered: [{ guestId: child.id, nights: [SUN] }], decided: [] },
      });
      const { key, uncoveredNights } = await card(fridayAdult);
      expect(uncoveredNights).toEqual([{ name: child.name, nights: [SAT, SUN] }]);
      expect(await approve(fridayAdult, { reviewKey: key })).toMatchObject({ http: 200 });
      expect(await review(fridayAdult)).toMatchObject({ adultSupervisionEvidence: { decided: [{ guestId: child.id, nights: [SAT, SUN] }] } });
    });

    it("shows whoever saves the nights of a review nobody was asked for, on a corrected name and on a credit choice", async () => {
      const row = await seed([["CHILD", [FRI, SAT]]], { status: "PAYMENT_PENDING", paid: false });
      await prisma.booking.update({ where: { id: row.id }, data: { requiresAdminReview: true } });
      const child = row.people[0]!;
      const nights = { needsReason: true, nights: [FRI, SAT], children: [{ name: child.name, nights: [FRI, SAT] }] };
      const corrected = { guestUpdates: [{ guestId: child.id, firstName: "Younger", lastName: "Guest0" }] };
      expect((await preview(row, corrected, "OFFICER")).adultSupervision).toMatchObject({ ...nights, savingApproves: true });
      expect((await preview(row, corrected)).adultSupervision).toMatchObject({ ...nights, savingApproves: false });
      expect((await preview(row, { applyCreditCents: 0 })).adultSupervision).toMatchObject(nights);
      expect(await save(row, corrected, "OFFICER")).toMatchObject({ http: 200 });
      expect(await review(row)).toMatchObject({ adminReviewStatus: "APPROVED", adultSupervisionEvidence: { decided: [{ guestId: child.id, nights: [FRI, SAT] }] } });
    });

    it("an old approval covers the nights held then, and not one added later", async () => {
      const { approved } = await oldBookings();
      const child = approved.people[0]!;
      await edit(approved, { checkOut: MON, ...stays(approved, [[FRI, SAT, SUN]]), memberReviewJustification: "One more night." });
      expect(await review(approved)).toMatchObject({
        status: "PAID", adminReviewStatus: "PENDING",
        adultSupervisionEvidence: { uncovered: [{ guestId: child.id, nights: [SUN] }], decided: [{ guestId: child.id, nights: [FRI, SAT] }] },
      });
    });
  });

  describe("the setting", () => {
    it("falls from the lodge to the club to officer approval, and each choice moves the version", async () => {
      asOfficer();
      const unset = await answer(await settingRoute.GET(send("GET", null, `http://localhost/api?lodgeId=${LODGE}`)));
      expect(unset.body).toMatchObject({ supervisionMode: "INHERIT", effective: { supervisionMode: "ADMIN_REVIEW_REQUIRED", supervisionModeSource: "BUILT_IN_DEFAULT" } });
      expect(await choose("DISABLED")).toMatchObject({ version: 1, effective: { supervisionMode: "DISABLED", supervisionModeSource: "CLUB_WIDE", mode: "DISABLED" } });
      expect(await choose("ADMIN_REVIEW_REQUIRED")).toMatchObject({ version: 2 });
      expect(await choose("DISABLED", LODGE)).toMatchObject({ supervisionMode: "DISABLED", effective: { supervisionMode: "DISABLED", supervisionModeSource: "LODGE" } });
      expect(await choose("INHERIT", LODGE)).toMatchObject({ version: 2, supervisionMode: "INHERIT", effective: { supervisionMode: "ADMIN_REVIEW_REQUIRED", supervisionModeSource: "CLUB_WIDE" } });
    });

    it("a stored refusal is read as officer approval, never as off, and the club row cannot inherit", async () => {
      const insert = (mode: "ENFORCED" | "INHERIT") => prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode: mode } });
      await expect(insert("INHERIT")).rejects.toThrow();
      await insert("ENFORCED");
      asMember(await newMember());
      expect((await create(FRIDAY_ADULT)).http).toBe(400);
    });
  });

  describe("making a booking", () => {
    it("quotes the nights, asks the member why, and parks the booking with them", async () => {
      asMember(await newMember());
      const quoted = await answer(await quoteRoute.POST(send("POST", request(FRIDAY_ADULT))));
      expect(quoted.body.adultSupervision, JSON.stringify(quoted.body)).toEqual({ needsReason: true, nights: [SAT, SUN], children: [{ guestIndex: 1, nights: [SAT, SUN] }] });

      expect((await create(FRIDAY_ADULT)).http).toBe(400);
      const made = await create(FRIDAY_ADULT, { memberReviewJustification: "Their aunt is staying." });
      expect(made.http, JSON.stringify(made.body)).toBe(201);
      const child = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: made.body.id, ageTier: "CHILD" } });
      const stored = await review(made.body as { id: string });
      expect(stored).toMatchObject({
        status: "AWAITING_REVIEW", adminReviewStatus: "PENDING",
        adultSupervisionEvidence: { uncovered: [{ guestId: child.id, nights: [SAT, SUN] }], decided: [] },
      });
      expect(stored.adminReviewReason).toMatch(/5 Sep.* 6 Sep/);
    });

    it("asks for nothing where the lodge allows it, or an adult stays every night", async () => {
      asMember(await newMember());
      const covered = await create([guest("ADULT", [FRI, SAT, SUN]), guest("CHILD", [SAT, SUN])]);
      expect(covered.http, JSON.stringify(covered.body)).toBe(201);
      expect(await review(covered.body as { id: string })).toMatchObject({ requiresAdminReview: false, adultSupervisionEvidence: null });

      await choose("DISABLED", LODGE);
      asMember(await newMember());
      const allowed = await create(FRIDAY_ADULT);
      expect(allowed.http, JSON.stringify(allowed.body)).toBe(201);
      expect(await review(allowed.body as { id: string })).toMatchObject({ requiresAdminReview: false, adultSupervisionEvidence: null });
    });

    it("a draft with one uncovered night in a full lodge stays a draft with no beds, and is parked with them where there is room", async () => {
      const crowd = await seed(Array.from({ length: 20 }, (): [Tier, string[]] => ["ADULT", [SUN]]));
      const member = await newMember();
      const draft = async () => {
        asMember(member);
        const { http, body } = await create([guest("ADULT", [FRI, SAT]), guest("CHILD", [FRI, SAT, SUN])], { draft: true, memberReviewJustification: "Their aunt comes on Sunday." });
        expect(http, JSON.stringify(body)).toBe(201);
        const beds = await prisma.bedAllocation.count({ where: { bookingId: body.id } });
        return { ...(await review({ id: body.id as string })), beds };
      };
      expect(await draft()).toMatchObject({ status: "DRAFT", beds: 0, adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [SUN] }] } });
      await prisma.booking.update({ where: { id: crowd.id }, data: { status: "CANCELLED" } });
      expect(await draft()).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [SUN] }] } });
    });

    it("shows an officer the nights and records what they approved, on a new booking and on a copy", async () => {
      const forMemberId = await newMember();
      asOfficer();
      const asked = await create(FRIDAY_ADULT, { forMemberId, draft: true });
      expect(asked).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: [SAT, SUN], children: [{ name: "Young Party" }] } } });
      const made = await create(FRIDAY_ADULT, { forMemberId, draft: true, adultSupervisionReason: "Aunt on another booking." });
      expect(made.http, JSON.stringify(made.body)).toBe(201);
      expect(await review(made.body as { id: string })).toMatchObject({
        status: "DRAFT", adminReviewStatus: "APPROVED", adminReviewNotes: "Aunt on another booking.", adminReviewedById: OFFICER,
        adultSupervisionEvidence: { decided: [{ nights: [SAT, SUN] }] },
      });

      const copy = (body: object) => copyRoute.POST(send("POST", { checkIn: "2026-09-11", ...body }), params(made.body as { id: string })).then(answer);
      expect(await copy({})).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED" } });
      const copied = await copy({ adultSupervisionReason: "The same aunt." });
      expect(copied.http, JSON.stringify(copied.body)).toBe(200);
      const [copiedId] = (await prisma.booking.findMany({ where: { lodgeId: LODGE, checkIn: day("2026-09-11") }, select: { id: true } })).map(({ id }) => id);
      const copiedReview = await review({ id: copiedId! });
      expect(copiedReview).toMatchObject({ adminReviewNotes: "The same aunt." });
      expect(JSON.stringify(copiedReview.adultSupervisionEvidence)).not.toContain(SAT);
    });
  });

  describe("changing a booking", () => {
    /** As a member's approved whole-lodge request leaves it, the only kind whose placeholders can be linked. */
    const asWholeLodge = async (row: Row) => {
      await prisma.booking.update({ where: { id: row.id }, data: { wholeLodgeHold: true } });
      await prisma.bookingRequest.create({ data: {
        status: "CONVERTED", contactFirstName: "Pat", contactLastName: "Owner", contactEmail: `${PREFIX}request@example.invalid`, requestedByMemberId: row.ownerId,
        exclusivityRequested: true, checkIn: day(FRI), checkOut: day(MON), guests: [], lodgeId: LODGE, convertedBookingId: row.id,
      } });
    };
    const covered = () => seed([["ADULT", [FRI, SAT, SUN]], ["CHILD", [FRI, SAT, SUN]]]);

    it("previews the new gap, refuses the member without a reason, and records an officer's save as approved", async () => {
      const row = await covered();
      const change = stays(row, [[FRI], [FRI, SAT, SUN]]);
      asMember(row.ownerId);
      const preview = await answer(await modifyQuoteRoute.POST(send("POST", change), params(row)));
      expect(preview.body.adultSupervision, JSON.stringify(preview.body)).toEqual({ needsReason: true, nights: [SAT, SUN], children: [{ name: row.people[1]!.name, nights: [SAT, SUN] }], savingApproves: false, otherHalfNotice: null });
      await expect(edit(row, change)).rejects.toThrow(/reason/i);

      await edit(row, change, "OFFICER");
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adultSupervisionEvidence: { decided: [{ guestId: row.people[1]!.id, nights: [SAT, SUN] }] } });
    });

    // `INV-HOST-062`: linking changes who the guest is, so it can open a child's nights or cover them.
    it("linking a whole-lodge placeholder to a young member shows the nights, and the save records the officer's approval of them", async () => {
      const row = await covered();
      await asWholeLodge(row);
      const before = await prisma.booking.findUniqueOrThrow({ where: { id: row.id }, select: { finalPriceCents: true } });
      const change = { linkGuestToMember: [{ guestId: row.people[0]!.id, memberId: await youngMember() }] };
      const nights = [FRI, SAT, SUN];
      // Both are young once linked, so both need an adult. In no fixed order.
      const shown = expect.arrayContaining(row.people.map(({ name }) => ({ name, nights })));
      expect((await preview(row, change, "OFFICER")).adultSupervision).toMatchObject({ nights, children: shown, savingApproves: true });

      const saved = await save(row, change, "OFFICER");
      expect(saved.http, JSON.stringify(saved.body)).toBe(200);
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adminReviewedById: OFFICER, adultSupervisionEvidence: { decided: expect.arrayContaining(row.people.map(({ id }) => ({ guestId: id, nights }))) } });
      // The row keeps the age it was priced on.
      expect(await prisma.bookingGuest.findUniqueOrThrow({ where: { id: row.people[0]!.id } })).toMatchObject({ ageTier: "ADULT", isMember: true });
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: row.id }, select: { finalPriceCents: true } })).toEqual(before);
    });

    it("linking a placeholder typed as a youth to an adult member asks nothing and clears the open review", async () => {
      const row = await seed([["YOUTH", [FRI, SAT]], ["CHILD", [FRI, SAT]]], { review: { status: "PENDING", reason: "Old." } });
      await asWholeLodge(row);
      const change = { linkGuestToMember: [{ guestId: row.people[0]!.id, memberId: await newMember() }] };
      expect((await preview(row, change, "OFFICER")).adultSupervision).toMatchObject({ needsReason: false, nights: [] });

      const saved = await save(row, change, "OFFICER");
      expect(saved.http, JSON.stringify(saved.body)).toBe(200);
      expect(await review(row)).toMatchObject({ status: "PAID", requiresAdminReview: false, adminReviewStatus: null });
    });

    it("clears an open review once an adult covers every night", async () => {
      const row = await covered();
      await edit(row, { ...stays(row, [[FRI], [FRI, SAT, SUN]]), memberReviewJustification: "Why." });
      await edit(row, stays(row, [[FRI, SAT, SUN], [FRI, SAT, SUN]]));
      expect(await review(row)).toMatchObject({ status: "PAID", requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null });
    });

    it("opens nothing while the rule is off, and leaves a recorded review for the officer", async () => {
      const row = await covered();
      await edit(row, { ...stays(row, [[FRI], [FRI, SAT, SUN]]), memberReviewJustification: "Why." });
      const other = await covered();
      await choose("DISABLED");
      await edit(other, stays(other, [[FRI], [FRI, SAT, SUN]]));
      expect(await review(other)).toMatchObject({ requiresAdminReview: false });
      await rename(row);
      expect(await review(row)).toMatchObject({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
    });

    it("the older date change refuses a member a new uncovered night and records an officer's; so does a shift", async () => {
      const row = await seed([["CHILD", [FRI, SAT]]], { review: { status: "APPROVED", reason: "Old." } });
      const longer = (actor: { id: string; role: Role }) =>
        dates.modifyBookingDates({ bookingId: row.id, actor, input: { checkOut: MON }, ipAddress: "127.0.0.1" });
      await expect(longer({ id: row.ownerId, role: Role.USER })).rejects.toThrow(/Open Edit Booking/);
      await longer({ id: OFFICER, role: Role.ADMIN });
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adminReviewedById: OFFICER, adultSupervisionEvidence: { uncovered: [{ nights: [SUN] }], decided: [{ nights: [FRI, SAT, SUN] }] } });

      await dates.adminShiftBookingDates({ bookingId: row.id, actor: { id: OFFICER, role: Role.ADMIN }, input: { checkIn: SAT, checkOut: TUE }, ipAddress: "127.0.0.1" });
      expect(await review(row)).toMatchObject({ adminReviewStatus: "APPROVED", adultSupervisionEvidence: { uncovered: [{ nights: [MON] }] } });
    });

    it("a child added for nights the adult is away is refused a member; an adult who leaves is never kept", async () => {
      const row = await seed([["ADULT", [FRI, SAT]], ["CHILD", [FRI]], ["ADULT", [SUN]]]);
      await edit(row, stays(row, [[FRI], [FRI], [SUN]]));
      asMember(row.ownerId);
      const add = () => guestsRoute.POST(send("POST", { guests: [{ firstName: "Late", lastName: "Child", ageTier: "CHILD", isMember: false }] }), params(row)).then(answer);
      const refused = await add();
      expect(refused.http).toBe(400);
      expect(refused.body.error).toMatch(/Open Edit Booking/);
      asOfficer();
      expect((await add()).http).toBe(200);
      const late = await prisma.bookingGuest.findFirstOrThrow({ where: { bookingId: row.id, firstName: "Late" } });
      expect(await review(row)).toMatchObject({ adminReviewStatus: "APPROVED", adultSupervisionEvidence: { decided: [{ guestId: late.id, nights: [SAT] }] } });

      asMember(row.ownerId);
      const left = await answer(await removeRoute.DELETE(send("DELETE", { settlementMethod: "credit" }), { params: Promise.resolve({ id: row.id, guestId: row.people[0]!.id }) }));
      expect(left.http, JSON.stringify(left.body)).toBe(200);
      expect(await review(row)).toMatchObject({
        status: "PAID", adminReviewStatus: "PENDING", memberReviewJustification: expect.stringContaining("removing Grown Guest0"),
        adultSupervisionEvidence: { decided: [{ guestId: late.id, nights: [SAT] }] },
      });
      expect((await card(row)).uncoveredNights.map(({ nights }) => nights)).toEqual([[FRI], [FRI]]);
    });

    it("an adult leaving one half of a split booking opens the other half's review, its status and beds unchanged", async () => {
      const parent = await seed([["ADULT", [FRI, SAT]]]);
      const child = await seed([["CHILD", [FRI, SAT]]], { ownerId: parent.ownerId, parentId: parent.id, status: "PENDING", paid: false });
      const [before] = await untouched([child]);
      await edit(parent, { checkOut: SAT, ...stays(parent, [[FRI]]) });
      expect(await review(parent)).toMatchObject({ requiresAdminReview: false });
      const [now] = await untouched([child]);
      expect(now).toMatchObject({
        booking: { status: before!.booking.status, adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ guestId: child.people[0]!.id, nights: [SAT] }] } },
        beds: before!.beds,
      });
      await edit(parent, { checkOut: SUN, ...stays(parent, [[FRI, SAT]]) });
      expect(await untouched([child])).toEqual([before]);
    });

    it("an officer's change to one half leaves the other half's nights for a decision, and officers are told of a paid one", async () => {
      const parent = await seed([["ADULT", [FRI, SAT]]]);
      const child = await seed([["CHILD", [FRI, SAT]]], { ownerId: parent.ownerId, parentId: parent.id });
      const before = await alerts();
      await edit(parent, { checkOut: SAT, ...stays(parent, [[FRI]]) }, "OFFICER");
      expect(await review(child)).toMatchObject({
        status: "PAID", adminReviewStatus: "PENDING", adminReviewedById: null, memberReviewJustification: expect.stringMatching(/^Automatic: /),
        adultSupervisionEvidence: { uncovered: [{ guestId: child.people[0]!.id, nights: [SAT] }], decided: [] },
      });
      await vi.waitFor(async () => expect(await alerts()).toBe(before + 1));
      await dates.modifyBookingDates({ bookingId: parent.id, actor: { id: OFFICER, role: Role.ADMIN }, input: { checkOut: SUN }, ipAddress: "127.0.0.1" });
      expect(await review(child)).toMatchObject({ requiresAdminReview: false });
      await dates.adminShiftBookingDates({ bookingId: parent.id, actor: { id: OFFICER, role: Role.ADMIN }, input: { checkIn: SAT, checkOut: MON }, ipAddress: "127.0.0.1" });
      expect(await review(child)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [FRI] }] } });
      await vi.waitFor(async () => expect(await alerts()).toBe(before + 2));
    });

    it("an invited adult who never agreed was still the child's cover: taking them off opens their nights", async () => {
      const row = await seed([["ADULT", [FRI, SAT]], ["CHILD", [FRI, SAT, SUN]]]);
      await prisma.bookingGuest.update({ where: { id: row.people[0]!.id }, data: {
        memberId: OFFICER, isMember: true, consentStatus: "PENDING", consentRequestedAt: day("2026-06-30"), consentExpiresAt: day("2026-08-01"),
      } });
      await edit(row, { removeGuestIds: [row.people[0]!.id], memberReviewJustification: "They cannot come." });
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ guestId: row.people[1]!.id, nights: [FRI, SAT] }] } });
    });

    it("the same on a split booking, where only the other half has the child", async () => {
      const parent = await seed([["ADULT", [FRI]], ["ADULT", [FRI, SAT]]]);
      const child = await seed([["CHILD", [FRI, SAT]]], { ownerId: parent.ownerId, parentId: parent.id });
      await prisma.bookingGuest.update({ where: { id: parent.people[1]!.id }, data: {
        memberId: OFFICER, isMember: true, consentStatus: "PENDING", consentRequestedAt: day("2026-06-30"), consentExpiresAt: day("2026-08-01"),
      } });
      await edit(parent, { removeGuestIds: [parent.people[1]!.id] });
      expect(await review(child)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ guestId: child.people[0]!.id, nights: [SAT] }] } });
    });

    it("an officer leaving an unpaid booking is let go when the lodge is full, like anybody else", async () => {
      const row = await seed([["ADULT", [FRI]], ["CHILD", [FRI]]], { status: "PAYMENT_PENDING", paid: false });
      await prisma.bookingGuest.update({ where: { id: row.people[0]!.id }, data: { memberId: OFFICER, isMember: true } });
      await seed(Array.from({ length: 20 }, (): [Tier, string[]] => ["ADULT", [FRI]]));
      asOfficer();
      const left = await answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: row.id, guestId: row.people[0]!.id }) }));
      expect(left.http, JSON.stringify(left.body)).toBe(200);
      expect(await review(row)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "PENDING" });
    });

    it("an officer who takes themselves off as a guest is leaving, not approving the nights they leave", async () => {
      const row = await seed([["ADULT", [FRI, SAT]], ["CHILD", [FRI, SAT]]]);
      await prisma.bookingGuest.update({ where: { id: row.people[0]!.id }, data: { memberId: OFFICER, isMember: true } });
      asOfficer();
      const left = await answer(await removeRoute.DELETE(send("DELETE", { settlementMethod: "credit" }), { params: Promise.resolve({ id: row.id, guestId: row.people[0]!.id }) }));
      expect(left.http, JSON.stringify(left.body)).toBe(200);
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adminReviewedById: null });
    });

    it("the same in Edit Booking, where the whole edit is judged as a member's and asks why", async () => {
      const row = await seed([["ADULT", [FRI, SAT]], ["CHILD", [FRI, SAT]], ["ADULT", [FRI]]]);
      await isMember(row.people[0]!, OFFICER);
      const [, ...staying] = stays(row, [[FRI], [FRI, SAT], [SAT]]).guestStayRanges;
      const change = { removeGuestIds: [row.people[0]!.id], guestStayRanges: staying };
      expect((await preview(row, change, "OFFICER")).adultSupervision).toMatchObject({ needsReason: true, nights: [FRI], savingApproves: false });
      expect(await save(row, change, "OFFICER")).toMatchObject({ http: 400, body: { code: "REVIEW_JUSTIFICATION_REQUIRED" } });
      expect(await save(row, { ...change, memberReviewJustification: "I cannot come." }, "OFFICER")).toMatchObject({ http: 200 });
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adminReviewedById: null, memberReviewJustification: "I cannot come." });
    });
  });

  describe("the other half of a split booking", () => {
    const SAYS = /child on the other part of this booking with no adult who has agreed to come on 5 Sept 2026/;
    const halves = async (childStatus = "PAID") => {
      const parent = await seed([["ADULT", [FRI, SAT]]]);
      const child = await seed([["CHILD", [FRI, SAT]]], { ownerId: parent.ownerId, parentId: parent.id, status: childStatus, paid: childStatus === "PAID" });
      return { parent, child };
    };

    it("is named before the save and after it, to the member and an officer, and never by its guests", async () => {
      for (const actor of ["MEMBER", "OFFICER"] as const) {
        const { parent, child } = await halves();
        const change = { checkOut: SAT, ...stays(parent, [[FRI]]) };
        const { adultSupervision } = await preview(parent, change, actor);
        expect(adultSupervision).toMatchObject({ needsReason: false, nights: [], otherHalfNotice: expect.stringMatching(SAYS) });
        const saved = await save(parent, change, actor);
        expect(saved).toMatchObject({ http: 200, body: { otherHalfNotice: adultSupervision.otherHalfNotice } });
        for (const text of [adultSupervision, saved.body]) expect(JSON.stringify(text)).not.toContain(child.people[0]!.name);
        // Nothing new the second time, so nothing is said.
        expect((await preview(parent, { guestUpdates: [{ guestId: parent.people[0]!.id, firstName: "Grownup", lastName: "Guest0" }] }, actor)).adultSupervision.otherHalfNotice).toBeNull();
      }
    });

    it("is named in the reply of the older date change and of a guest removal", async () => {
      const { parent } = await halves("PENDING");
      const moved = await save(parent, { checkOut: SAT }, "MEMBER", "modify-dates");
      expect(moved).toMatchObject({ http: 200, body: { otherHalfNotice: expect.stringMatching(SAYS) } });
      // Not paid yet, so it is the payment that waits.
      expect(moved.body.otherHalfNotice).toMatch(/it cannot be paid until then/);

      for (const actor of ["MEMBER", "BOOKING_OFFICER"]) {
        const pair = await seed([["ADULT", [FRI]], ["ADULT", [FRI, SAT]]]);
        await seed([["CHILD", [FRI, SAT]]], { ownerId: pair.ownerId, parentId: pair.id });
        asMember(pair.ownerId);
        if (actor === "BOOKING_OFFICER") raceSession.current = { user: { id: OFFICER, role: "USER", accessRoles: [{ role: "ADMIN_BOOKINGS" }], canLogin: true } };
        const removed = await answer(await removeRoute.DELETE(send("DELETE", { settlementMethod: "credit" }), { params: Promise.resolve({ id: pair.id, guestId: pair.people[1]!.id }) }));
        expect(removed, JSON.stringify(removed.body)).toMatchObject({ http: 200, body: { otherHalfNotice: expect.stringMatching(SAYS) } });
        expect(removed.body.otherHalfNotice).toMatch(/nobody on that part can check in until then/);
      }
    });

    it("a Group Trip joiner whose account was merged into the organiser's is a party of its own, as bed placement has it", async () => {
      const { parent, child } = await halves();
      const group = await prisma.groupBooking.create({ data: {
        organiserBookingId: parent.id, organiserMemberId: parent.ownerId, joinCode: randomUUID().slice(0, 12), joinDeadline: day(FRI), paymentMode: "EACH_PAYS_OWN",
      } });
      await prisma.groupBookingJoin.create({ data: { groupBookingId: group.id, bookingId: child.id, isMember: true, joinerMemberId: parent.ownerId } });
      await prisma.booking.update({ where: { id: child.id }, data: { requiresAdminReview: true, adminReviewStatus: "PENDING" } });

      expect((await card(child)).uncoveredNights).toEqual([{ name: child.people[0]!.name, nights: [FRI, SAT] }]);
      const before = await review(child);
      const change = { checkOut: SAT, ...stays(parent, [[FRI]]) };
      expect((await preview(parent, change)).adultSupervision.otherHalfNotice).toBeNull();
      await edit(parent, change);
      expect(await review(child)).toEqual(before);
    });
  });

  // `INV-HOST-050`: the owner's booking A carries the adult that B, their teenager's, relies on.
  describe("moving two bookings together", () => {
    const later = (iso: string) => new Date(day(iso).getTime() + 14 * 86_400_000).toISOString().slice(0, 10);
    const MOVED = { checkIn: later(FRI), checkOut: later(SUN) };
    const DOORS = ["modify", "modify-dates"] as const;

    beforeEach(async () => {
      await prisma.adultMemberHostingPolicy.create({ data: {
        scopeKey: "club-wide", mode: "ENFORCED", capacityMode: "NO_HOLD", hostScopeSameBooking: true, hostScopeSameBookingOwner: true, hostScopeSameGroupTrip: false,
      } as never });
    });

    const teenager = (ownerId: string, options: Seed = {}) =>
      seed([["YOUTH", [FRI, SAT]]], { ownerId, review: { status: "APPROVED", reason: "Old." }, ...options });
    async function pair(options: Seed = {}) {
      const a = await seed([["ADULT", [FRI, SAT]]]);
      await isMember(a.people[0]!, a.ownerId);
      return { a, b: await teenager(a.ownerId, options) };
    }
    const accepting = (offer: Record<string, any>) => ({
      quotedFigures: offer.primary.quotedFigures,
      linkedQuotedFigures: offer.linkedBookings.map((row: Record<string, unknown>) => ({ bookingId: row.bookingId, figures: row.quotedFigures })),
      hostingCoverageLinkedMove: { choice: "MOVE_BOTH", acknowledged: true, stateKey: offer.acceptStateKey },
    });
    const checkIns = async (...rows: Row[]) =>
      Promise.all(rows.map(async ({ id }) => (await prisma.booking.findUniqueOrThrow({ where: { id } })).checkIn.toISOString().slice(0, 10)));

    it.each(DOORS)("%s offers both, names the teenager's nights, and opens their review once accepted", async (door) => {
      const { a, b } = await pair();
      const offer = await save(a, MOVED, "MEMBER", door);
      expect(offer, JSON.stringify(offer.body)).toMatchObject({
        http: 409,
        body: { code: "SAME_OWNER_COVERAGE_LINKED_MOVE_REQUIRED", linkedMoveAvailable: true, linkedBookings: [{ bookingId: b.id, reviewNights: [later(FRI), later(SAT)], cannotCheckIn: true }] },
      });
      expect(offer.body.error).toMatch(/no adult who has agreed to come on 18 Sept 2026 and 19 Sept 2026\. An officer must approve that, and nobody on it can check in until then/);
      expect(await checkIns(a, b)).toEqual([FRI, FRI]);

      const before = await alerts();
      const moved = await save(a, { ...MOVED, ...accepting(offer.body) }, "MEMBER", door);
      expect(moved, JSON.stringify(moved.body)).toMatchObject({ http: 200, body: { otherHalfNotice: null } });
      expect(await checkIns(a, b)).toEqual([MOVED.checkIn, MOVED.checkIn]);
      expect(await review(a)).toMatchObject({ requiresAdminReview: false });
      expect(await review(b)).toMatchObject({
        status: "PAID", adminReviewStatus: "PENDING", adminReviewedById: null, memberReviewJustification: expect.stringMatching(/^Automatic: this booking was moved together/),
        adultSupervisionEvidence: { uncovered: [{ guestId: b.people[0]!.id, nights: [later(FRI), later(SAT)] }] },
      });
      await vi.waitFor(async () => expect(await alerts()).toBe(before + 1));
    });

    describe("where the booking that comes along is one half of a split booking", () => {
      /** A visiting adult no member hosts but the owner, and the teenager they look after, on the two halves. */
      async function split(teenagerIsMember: boolean, { first = "teenager", visits = [FRI, SAT], alsoVisiting = [] as Array<[Tier, string[]]>, teen: teenSeed = {} as Seed } = {}) {
        const a = await seed([["ADULT", [FRI, SAT]]]);
        await isMember(a.people[0]!, a.ownerId);
        const teen = await seed([["YOUTH", [FRI, SAT]]], { ownerId: a.ownerId, order: first === "teenager" ? "1" : "2", ...teenSeed });
        const visitor = await seed([["ADULT", visits], ...alsoVisiting], { ownerId: a.ownerId, parentId: teen.id, order: first === "teenager" ? "2" : "1" });
        if (teenagerIsMember) {
          await isMember(teen.people[0]!, await youngMember());
        }
        return { a, teen, visitor };
      }

      it("the offer names the nights on the half that stays, and that half waits for an officer", async () => {
        const { a, teen, visitor } = await split(true);
        const offer = await save(a, MOVED);
        expect(offer, JSON.stringify(offer.body)).toMatchObject({
          http: 409,
          body: { linkedMoveAvailable: true, linkedBookings: [{ bookingId: visitor.id, reviewNights: [], otherPart: { nights: [FRI, SAT], cannotCheckIn: true } }] },
        });
        expect(offer.body.error).toMatch(/On the other part of booking \S+, which stays where it is, a child would stay with no adult who has agreed to come on 4 Sept 2026 and 5 Sept 2026\. An officer must approve that, and nobody on it can check in/);
        const before = await alerts();
        expect(await save(a, { ...MOVED, ...accepting(offer.body) })).toMatchObject({ http: 200 });
        expect(await checkIns(teen, visitor)).toEqual([FRI, MOVED.checkIn]);
        expect(await review(teen)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING" });
        await vi.waitFor(async () => expect(await alerts()).toBe(before + 1));
      });

      it.each(["teenager", "visitor"])("names nothing when both halves come along and still cover each other, the %s's moved first", async (first) => {
        const { a, teen, visitor } = await split(false, { first });
        const offer = await save(a, MOVED);
        expect(offer, JSON.stringify(offer.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: true } });
        expect(offer.body.linkedBookings).toHaveLength(2);
        expect(offer.body.error).not.toMatch(/officer must approve/i);
        expect(await save(a, { ...MOVED, ...accepting(offer.body) })).toMatchObject({ http: 200 });
        expect(await checkIns(teen, visitor)).toEqual([MOVED.checkIn, MOVED.checkIn]);
        expect(await review(teen)).toMatchObject({ requiresAdminReview: false });
      });

      it("names a night another half's move opened, where the stays overlap", async () => {
        const a = await seed([["ADULT", [SAT, SUN, MON]]]);
        await isMember(a.people[0]!, a.ownerId);
        const teen = await seed([["YOUTH", [SAT, SUN, MON]]], { ownerId: a.ownerId });
        await seed([["ADULT", [SAT, SUN]]], { ownerId: a.ownerId, parentId: teen.id });
        // Shares no night with A once it moves, which is what makes the offer.
        await seed([["ADULT", [MON]]], { ownerId: a.ownerId });
        const change = { checkIn: "2026-09-03", checkOut: SUN };
        const offer = await save(a, change);
        expect(offer, JSON.stringify(offer.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: true } });
        expect(await save(a, { ...change, ...accepting(offer.body) })).toMatchObject({ http: 200 });
        // The adult is there on the first two nights now, so Saturday is lost: opened when their half moved.
        expect(await review(teen)).toMatchObject({ adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [SAT] }] } });
        expect(offer.body.linkedBookings.find((row: Record<string, unknown>) => row.bookingId === teen.id)).toMatchObject({ reviewNights: [SAT] });
      });

      it.each(["teenager", "visitor"])("never parks an unpaid half the finished move still covers, the %s's first in order", async (first) => {
        const { a, teen } = await split(false, { first, teen: { status: "PAYMENT_PENDING", paid: false } });
        const offer = await save(a, MOVED);
        expect(offer.body.error).not.toMatch(/officer must approve/i);
        expect(await save(a, { ...MOVED, ...accepting(offer.body) })).toMatchObject({ http: 200 });
        expect(await review(teen)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false });
      });

      it.each(["teenager", "visitor"])("opens nothing on an unpaid half the other half's adult still covers, with a child of their own, the %s's first in order", async (first) => {
        const { a, teen } = await split(false, { first, alsoVisiting: [["CHILD", [FRI, SAT]]], teen: { status: "PAYMENT_PENDING", paid: false } });
        const offer = await save(a, MOVED);
        expect(offer, JSON.stringify(offer.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: true } });
        expect(offer.body.error).not.toMatch(/officer must approve/i);
        expect(await save(a, { ...MOVED, ...accepting(offer.body) })).toMatchObject({ http: 200 });
        expect(await review(teen)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false, adultSupervisionEvidence: null });
      });

      it.each(["teenager", "visitor"])("names a half that came along once, as itself, when it is still left short, the %s's moved first", async (first) => {
        const { a, teen } = await split(false, { first, visits: [FRI], alsoVisiting: [["YOUTH", [FRI]]] });
        const offer = await save(a, MOVED);
        expect(offer, JSON.stringify(offer.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: true } });
        const named = offer.body.linkedBookings.filter((row: Record<string, unknown>) => row.reviewNights || row.otherPart);
        expect(named).toMatchObject([{ bookingId: teen.id, reviewNights: [later(SAT)], otherPart: null }]);
        expect(offer.body.error.match(/An officer must approve/g)).toHaveLength(1);
      });
    });

    it("an officer moving their own two bookings approves nothing on the one that comes along", async () => {
      const { a, b } = await pair();
      const offer = await save(a, MOVED);
      await prisma.memberAccessRole.create({ data: { memberId: a.ownerId, role: "ADMIN" } });
      const moved = await save(a, { ...MOVED, ...accepting(offer.body) }, "OFFICER_WHO_OWNS_IT");
      expect(moved, JSON.stringify(moved.body)).toMatchObject({ http: 200 });
      expect(await review(b)).toMatchObject({ status: "PAID", adminReviewStatus: "PENDING", adminReviewedById: null });
    });

    it("an acceptance does not cover nights the offer did not name", async () => {
      const { a, b } = await pair();
      await prisma.adultMemberHostingPolicy.updateMany({ data: { supervisionMode: "DISABLED", version: { increment: 1 } } });
      const offer = await save(a, MOVED);
      expect(offer).toMatchObject({ http: 409, body: { linkedMoveAvailable: true, linkedBookings: [{ bookingId: b.id }] } });
      expect(offer.body.linkedBookings[0]).not.toHaveProperty("reviewNights");
      expect(offer.body.error).not.toMatch(/officer must approve/i);

      await prisma.adultMemberHostingPolicy.updateMany({ data: { supervisionMode: "ADMIN_REVIEW_REQUIRED", version: { increment: 1 } } });
      const again = await save(a, { ...MOVED, ...accepting(offer.body) });
      expect(again).toMatchObject({ http: 409, body: { linkedBookings: [{ reviewNights: [later(FRI), later(SAT)] }] } });
      expect(await checkIns(a, b)).toEqual([FRI, FRI]);

      await prisma.adultMemberHostingPolicy.updateMany({ data: { supervisionMode: "DISABLED", version: { increment: 1 } } });
      expect(await save(a, { ...MOVED, ...accepting(offer.body) })).toMatchObject({ http: 200 });
      expect(await checkIns(a, b)).toEqual([MOVED.checkIn, MOVED.checkIn]);
      expect(await review(b)).toMatchObject({ adminReviewStatus: "APPROVED" });
    });

    it.each(DOORS)("%s: a host booked as a youth and an adult member since is the adult on their own nights, so nobody is asked for a reason", async (door) => {
      const a = await seed([["YOUTH", [FRI, SAT]]], { review: { status: "APPROVED", reason: "Old." } });
      await isMember(a.people[0]!, a.ownerId);
      const b = await teenager(a.ownerId);

      const offer = await save(a, MOVED, "MEMBER", door);
      expect(offer, JSON.stringify(offer.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: true, linkedBookings: [{ bookingId: b.id, reviewNights: [later(FRI), later(SAT)] }] } });
      const moved = await save(a, { ...MOVED, ...accepting(offer.body) }, "MEMBER", door);
      expect(moved, JSON.stringify(moved.body)).toMatchObject({ http: 200 });
      expect(await review(a)).toMatchObject({ requiresAdminReview: false, adminReviewStatus: null });
      expect(await review(b)).toMatchObject({ adminReviewStatus: "PENDING", memberReviewJustification: expect.stringMatching(/^Automatic: /) });
    });

    it.each(DOORS)("%s: an unpaid teenager's booking is parked where there are beds, and a full lodge has no room for both", async (door) => {
      const { a, b } = await pair({ status: "PAYMENT_PENDING", paid: false });
      const crowd = await seed(Array.from({ length: 19 }, (): [Tier, string[]] => ["ADULT", [later(FRI), later(SAT)]]));
      const full = await save(a, MOVED, "MEMBER", door);
      expect(full, JSON.stringify(full.body)).toMatchObject({ http: 409, body: { linkedMoveAvailable: false, feasibility: "NO_CAPACITY", linkedBookings: [{ bookingId: b.id }] } });
      expect(full.body.error).toMatch(/not enough beds free/);
      expect(await checkIns(a, b)).toEqual([FRI, FRI]);

      await prisma.booking.update({ where: { id: crowd.id }, data: { status: "CANCELLED" } });
      const offer = await save(a, MOVED, "MEMBER", door);
      expect(offer.body.error).toMatch(/An officer must approve that, and it cannot be paid until then/);
      expect(await save(a, { ...MOVED, ...accepting(offer.body) }, "MEMBER", door)).toMatchObject({ http: 200 });
      expect(await review(b)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING" });
    });
  });

  describe("the officer's card", () => {
    async function flagged() {
      const row = await seed([["ADULT", [FRI, SAT, SUN]], ["CHILD", [FRI, SAT, SUN]]]);
      await edit(row, { ...stays(row, [[FRI], [FRI, SAT, SUN]]), memberReviewJustification: "Why." });
      return row;
    }

    it("approves the nights shown and refuses a card that is out of date", async () => {
      const row = await flagged();
      const seen = await card(row);
      await edit(row, { ...stays(row, [[FRI, SAT], [FRI, SAT, SUN]]), memberReviewJustification: "Why." });
      const before = await review(row);
      expect(await approve(row, { reviewKey: seen.key })).toMatchObject({ http: 409, body: { code: "REVIEW_CARD_OUT_OF_DATE" } });
      expect(await approve(row, {})).toMatchObject({ http: 409 });
      expect(await review(row)).toEqual(before);

      const { key } = await card(row);
      expect(await approve(row, { reviewKey: key })).toMatchObject({ http: 200 });
      expect(await review(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adultSupervisionEvidence: { decided: [{ guestId: row.people[1]!.id, nights: [SUN] }] } });

      // The approval is for Sunday, so taking the adult off Saturday asks again, about Saturday.
      await edit(row, { ...stays(row, [[FRI], [FRI, SAT, SUN]]), memberReviewJustification: "Now this." });
      expect((await card(row)).uncoveredNights).toEqual([{ name: row.people[1]!.name, nights: [SAT] }]);
    });

    it("shows a gap the release before this one left while both ran, and the approval covers it", async () => {
      const row = await flagged();
      // v0.16.0 moves the adult off Friday and writes neither the reason nor the nights.
      await prisma.bookingGuestNight.deleteMany({ where: { bookingGuestId: row.people[0]!.id } });
      await prisma.bookingGuest.update({ where: { id: row.people[0]!.id }, data: { stayStart: day(SUN), stayEnd: day(MON) } });
      const { key, uncoveredNights } = await card(row);
      expect(uncoveredNights).toEqual([{ name: row.people[1]!.name, nights: [FRI, SAT] }]);
      expect(await approve(row, { reviewKey: key })).toMatchObject({ http: 200 });
      expect(await review(row)).toMatchObject({ adultSupervisionEvidence: { decided: [{ guestId: row.people[1]!.id, nights: [FRI, SAT] }] } });
    });

    it("decides the hosting review in the same go, only with a written reason", async () => {
      await prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "ADMIN_REVIEW_REQUIRED", capacityMode: "NO_HOLD" } });
      const row = await flagged();
      const { key, hostingPending, hostingNights } = await card(row);
      expect({ hostingPending, hosts: hostingNights.length }).toEqual({ hostingPending: true, hosts: 2 });
      expect(await approve(row, { reviewKey: key })).toMatchObject({ http: 400 });
      expect(await review(row)).toMatchObject({ adminReviewStatus: "PENDING", adultMemberHostingReviewStatus: "PENDING" });
      expect(await approve(row, { reviewKey: key, adminNotes: "The warden is hosting." })).toMatchObject({ http: 200 });
      expect(await review(row)).toMatchObject({ adminReviewStatus: "APPROVED", adultMemberHostingReviewStatus: "APPROVED" });
    });
  });

  // ALP-1324 (`INV-MOD-065`): a direct booking under review skips the $0 settle at creation, so its approval owes it one.
  describe("approving a free booking made with no adult", () => {
    const PROMO = `${PREFIX}promo`;
    const freeChildren = async () => {
      const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
      await prisma.membershipTypeSeasonRate.create({ data: { seasonId: SEASON, membershipTypeId, ageTier: "CHILD", pricePerNightCents: 0 } });
    };
    const freeCode = async () => {
      await prisma.promoCode.create({ data: { id: PROMO, code: "ALP1324", type: "PERCENTAGE", percentOff: 100 } });
    };
    afterEach(async () => {
      await prisma.membershipTypeSeasonRate.deleteMany({ where: { seasonId: SEASON, ageTier: "CHILD" } });
      await prisma.promoRedemption.deleteMany({ where: { promoCodeId: PROMO } });
      await prisma.promoCode.deleteMany({ where: { id: PROMO } });
    });

    it.each([
      ["a free child rate", freeChildren, {}],
      ["a code that covers it all", freeCode, { promoCode: "ALP1324" }],
    ])("books it at once: %s", async (_, makeFree, extra) => {
      await makeFree();
      asMember(await newMember());
      const made = await create([guest("CHILD", [FRI, SAT, SUN])], { memberReviewJustification: "Their aunt is staying.", ...extra });
      expect(made.http, JSON.stringify(made.body)).toBe(201);
      const row = { id: made.body.id as string };
      const stored = () => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true, ledgerLines: true } });
      expect(await stored()).toMatchObject({ status: "AWAITING_REVIEW", finalPriceCents: 0, payment: null });

      const { key } = await card(row);
      expect(await approve(row, { reviewKey: key })).toMatchObject({ http: 200, body: { booked: true, priceCents: 0 } });
      const booked = await stored();
      expect(booked).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", payment: { amountCents: 0, status: "SUCCEEDED" } });
      expect(booked.ledgerLines.length).toBeGreaterThan(0);
      // Queued after the answer, so waited for: the teardown must not run before it.
      await vi.waitFor(() => prisma.xeroSyncOperation.findFirstOrThrow({ where: { localId: booked.payment!.id } }), { timeout: 5_000 });
    });
  });

  it("an officer confirming a waitlisted stay parks it for the nights left uncovered, unless the lodge allows them", async () => {
    const waiting = () => seed([["ADULT", [FRI]], ["CHILD", [FRI, SAT]]], { status: "WAITLISTED", paid: false });
    const confirm = async (row: Row) => { asOfficer(); return answer(await forceRoute.POST(send("POST", { notifyMember: false }), params(row))); };
    const parked = await waiting();
    expect((await confirm(parked)).http).toBe(200);
    expect(await review(parked)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [SAT] }] } });
    await choose("DISABLED", LODGE);
    const allowed = await waiting();
    expect((await confirm(allowed)).http).toBe(200);
    expect(await review(allowed)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: false });
  });
});
