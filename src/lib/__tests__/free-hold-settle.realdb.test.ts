/**
 * ALP-1431 (`INV-MOD-065`): a booking on hold whose last non-member has gone and which
 * owes nothing is booked with its beds, by the edit that left it so or by the hold job,
 * or is refused or cancelled because the lodge is full. ALP-1406 and ALP-1407: the same
 * dead end after an officer approves a review. Through the real doors against real
 * PostgreSQL.
 *
 * What only a database can show: that no lodge goes over its beds, that a refused edit
 * keeps nothing, and what two writers meeting on one booking leave behind.
 *
 * Only the session, Stripe, the delivery policy and the mail transport are doubles, and
 * one case stops the job between its commit and its emails.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type AgeTier, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; html: string }>, stopBeforeSending: false }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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
  getEmailTransporter: vi.fn(async () => ({
    transporter: { sendMail: async (message: { to: string; subject: string; html: string }) => { mail.sent.push(message); return { messageId: "alp1431" }; } },
    modeLabel: "alp1431 fake transport",
  })),
}));
vi.mock("@/lib/free-hold-full-notices", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/free-hold-full-notices");
  return { ...actual, deliverFreeHoldFullNotices: async (...args: Parameters<typeof actual.deliverFreeHoldFullNotices>) => {
    if (!mail.stopBeforeSending) await actual.deliverFreeHoldFullNotices(...args);
  } };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "alp1431";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const BEDS = 20;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOW = day("2026-07-01");
/** Today at the club is 1 July. */
const TODAY = "2026-07-01";
const FRI = "2026-09-04";
const SAT = "2026-09-05";
const BOTH = [FRI, SAT];
const after = (iso: string) => new Date(day(iso).getTime() + 86_400_000).toISOString().slice(0, 10);
const REASON = "Their aunt has the next room.";
const NO_ROOM = { http: 400, body: { error: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } };
const CONFIRMED = "booking-confirmed";
const LODGE_FULL = "booking-free-hold-lodge-full";

let prisma: PrismaClient;
let holder: PrismaClient;
let observer: PrismaClient;
let cron: typeof import("@/lib/cron-confirm-pending");
let capacity: typeof import("@/lib/capacity");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let modifyRoute: typeof import("@/app/api/bookings/[id]/modify/route");
let quoteRoute: typeof import("@/app/api/bookings/[id]/modify-quote/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
const stripe = inMemoryStripe(PREFIX);

interface Guest { name: string; tier?: AgeTier; cents?: number; member?: boolean; memberId?: string; nights?: string[] }
interface Row { id: string; ownerId: string; guests: string[] }

async function clean(): Promise<void> {
  const ids = (await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map(({ id }) => id);
  const bookingId = { in: ids };
  const memberId = { in: (await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } })).map(({ id }) => id) };
  const payments = (await prisma.payment.findMany({ where: { bookingId }, select: { id: true } })).map(({ id }) => id);
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...ids, ...payments] } } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.memberCredit.deleteMany({ where: { memberId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: payments } } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
  await prisma.member.deleteMany({ where: { id: memberId, NOT: { id: OFFICER } } });
}

async function newMember(firstName = "Pat"): Promise<string> {
  const { id } = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName, lastName: "Owner",
    ageTier: "ADULT", role: Role.USER, canLogin: true, dateOfBirth: day("1980-01-01"), emailVerified: true,
  } });
  await prisma.memberAccessRole.create({ data: { memberId: id, role: "USER" } });
  return id;
}

/** A booking as it was accepted: each guest's price is for all of their nights. */
async function book(status: BookingStatus, guests: Guest[], data: Partial<Prisma.BookingUncheckedCreateInput> = {}): Promise<Row> {
  const ownerId = data.memberId ?? guests.find((guest) => guest.memberId)?.memberId ?? (await newMember());
  const nights = guests.flatMap((guest) => guest.nights ?? BOTH).sort();
  const total = guests.reduce((sum, guest) => sum + (guest.cents ?? 0), 0);
  const row = await prisma.booking.create({
    data: {
      memberId: ownerId, lodgeId: LODGE, status, checkIn: day(nights[0]!), checkOut: day(after(nights.at(-1)!)),
      hasNonMembers: guests.some((guest) => !guest.member), totalPriceCents: total, finalPriceCents: total, ...data,
      guests: { create: guests.map(({ name, tier = "ADULT", cents = 0, member = false, memberId, nights: own = BOTH }) => ({
        firstName: name, lastName: "Guest", ageTier: tier, isMember: member, memberId: memberId ?? null,
        stayStart: day(own[0]!), stayEnd: day(after(own.at(-1)!)), priceCents: cents,
        nights: { create: own.map((night) => ({ stayDate: day(night), priceCents: cents / own.length, priceSource: "SOLD" as const })) },
      })) },
    },
    include: { guests: true },
  });
  return { id: row.id, ownerId: ownerId!, guests: guests.map(({ name }) => row.guests.find((guest) => guest.firstName === name)!.id) };
}
const GUS: Guest = { name: "Gus", cents: 5_000 };
/** Pat's own nights are free; Gus, a non-member, costs $50. On hold because of Gus, due to be looked at in August. */
async function holdWithGus(extra: Guest[] = [], data: Partial<Prisma.BookingUncheckedCreateInput> = {}): Promise<Row> {
  const pat = await newMember("Pat");
  return book("PENDING", [{ name: "Pat", member: true, memberId: pat }, GUS, ...extra], { nonMemberHoldUntil: day("2026-08-28"), ...data });
}
/** Left on hold before this change: free, members only, no hold date. */
async function stuck(size: number, data: Partial<Prisma.BookingUncheckedCreateInput> = {}, nights = BOTH): Promise<Row> {
  const pat = await newMember("Pat");
  const party = Array.from({ length: size }, (_, index): Guest => ({ name: index === 0 ? "Pat" : `Kin${index}`, member: true, nights, ...(index === 0 ? { memberId: pat } : {}) }));
  return book("PENDING", party, { nonMemberHoldUntil: null, ...data });
}
const fill = (beds: number, nights = BOTH) =>
  book("PAID", Array.from({ length: beds }, (_, index): Guest => ({ name: `Taken${index}`, member: true, nights })));
const savedCard = (row: Row) => prisma.payment.create({ data: {
  bookingId: row.id, amountCents: 0, status: "PENDING", stripeCustomerId: `cus_${PREFIX}`, stripePaymentMethodId: `pm_${PREFIX}`, stripeSetupIntentId: `seti_${row.id}`,
} });
/** Account credit worth `cents` already taken off this booking. */
const applyCredit = (row: Row, cents: number) => prisma.memberCredit.createMany({ data: [
  { memberId: row.ownerId, amountCents: 9_000, type: "ADMIN_ADJUSTMENT", description: "opening" },
  { memberId: row.ownerId, amountCents: -cents, type: "BOOKING_APPLIED", description: "applied", appliedToBookingId: row.id },
] });
/** The booking came from a booking request, or is held for one. */
const ofRequest = (row: Row, link: "convertedBookingId" | "heldBookingId") => prisma.bookingRequest.create({ data: {
  status: link === "convertedBookingId" ? "CONVERTED" : "NEW", contactFirstName: "Request", contactLastName: "Proof", contactEmail: `${PREFIX}request@example.invalid`,
  checkIn: day(FRI), checkOut: day(after(SAT)), guests: [], lodgeId: LODGE, [link]: row.id,
} });
const openReview = (row: Row) => prisma.booking.update({ where: { id: row.id }, data: { requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: "Please look." } });

const asMember = (id: string) => { raceSession.current = { user: { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } }; };
const signIn = (id: string) => (id === OFFICER ? asOfficer() : asMember(id));
const send = (method: string, body: unknown, url = "http://localhost/api") =>
  new NextRequest(url, { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
const params = (row: Row) => ({ params: Promise.resolve({ id: row.id }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, any> });

type Door = (row: Row, guest: number, as?: string, body?: Record<string, unknown>) => Promise<Awaited<ReturnType<typeof answer>>>;
const removal: Door = async (row, guest, as = row.ownerId, body = {}) => {
  signIn(as);
  return answer(await removeRoute.DELETE(send("DELETE", body), { params: Promise.resolve({ id: row.id, guestId: row.guests[guest]! }) }));
};
const modify: Door = async (row, guest, as = row.ownerId, body = {}) => {
  signIn(as);
  const edit = { removeGuestIds: [row.guests[guest]] };
  const quote = await answer(await quoteRoute.POST(send("POST", edit), params(row)));
  signIn(as);
  return answer(await modifyRoute.PUT(send("PUT", { ...edit, ...(quote.body.quotedFigures ? { quotedFigures: quote.body.quotedFigures } : {}), ...body }), params(row)));
};
const DOORS: Array<[string, Door]> = [["the single removal", removal], ["/modify", modify]];
const pay = async (row: Row) => { asMember(row.ownerId); return answer(await payRoute.POST(send("POST", { bookingId: row.id }))); };
const runJob = () => cron.confirmPendingBookings();
async function approve(row: Row, body: Record<string, unknown> = {}) {
  asOfficer();
  const listed = await answer(await queueRoute.GET(send("GET", null, `http://localhost/api?status=PENDING&bookingId=${row.id}`)));
  asOfficer();
  return answer(await reviewRoute.PATCH(send("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: listed.body.data[0]?.reviewCard.key, ...body }), params(row)));
}

const read = (row: Row) => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true, guests: true } });
const occupied = async () =>
  (await capacity.checkCapacityForGuestRanges(LODGE, day(FRI), day(after(SAT)), [], undefined, prisma)).nightDetails.map((night) => night.occupiedBeds);
const emails = (row: Row, templateName: string) => prisma.emailLog.count({ where: { bookingId: row.id, templateName } });
const officerAlerts = (templateName: string) => prisma.emailLog.count({ where: { templateName, to: `${OFFICER}@example.invalid` } });
/** Everything an untouched booking keeps. */
const snapshot = async (row: Row) => ({
  booking: await prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true, guests: { orderBy: { id: "asc" } } } }),
  beds: await occupied(),
  owed: await prisma.owedNotice.count({ where: { subjectId: row.id } }),
  events: await prisma.bookingEvent.count({ where: { bookingId: row.id } }),
  emails: await prisma.emailLog.count({ where: { bookingId: row.id } }),
});
/** Booked once: PAID at $0 with one payment row, no Stripe charge, one confirmation unless `told` says otherwise. */
async function expectBookedOnce(row: Row, told = 1): Promise<void> {
  const booking = await read(row);
  expect(booking).toMatchObject({ status: "PAID", nonMemberHoldUntil: null, payment: { status: "SUCCEEDED", amountCents: 0 } });
  expect(await prisma.payment.count({ where: { bookingId: row.id } })).toBe(1);
  expect(await emails(row, CONFIRMED)).toBe(told);
  expect(stripe.charges).toBe(0);
  expect(await prisma.bookingLedgerLine.count({ where: { bookingId: row.id } })).toBeGreaterThan(0);
}

/** Two writers in a fixed order: a third connection holds the global key, so each queues for it in turn. */
async function inOrder<First, Second>(first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding!: (pid: number) => void;
  const heldBy = new Promise<number>((resolve) => { holding = resolve; });
  const blocker = holder.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    holding(await backendPid(tx));
    await released;
  }, { maxWait: 10_000, timeout: 30_000 });
  const pid = await heldBy;
  const running: Array<Promise<unknown>> = [];
  try {
    running.push(first());
    await untilBlockedBy(observer, [pid]);
    running.push(second());
    await untilBlockedBy(observer, [pid], 2);
  } finally {
    release();
    await blocker;
    await Promise.allSettled(running);
  }
  return (await Promise.all(running)) as [First, Second];
}

(RUN ? describe : describe.skip)("ALP-1431 a hold with nothing left to pay, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1431 free holds");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    cron = await import("@/lib/cron-confirm-pending");
    capacity = await import("@/lib/capacity");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
    modifyRoute = await import("@/app/api/bookings/[id]/modify/route");
    quoteRoute = await import("@/app/api/bookings/[id]/modify-quote/route");
    const [{ PrismaClient: SeparateClient }, { createPrismaPgAdapter }] = await Promise.all([import("@prisma/client"), import("@/lib/prisma-adapter")]);
    const separate = (name: string) => {
      const url = new URL(RACE_DB_URL);
      url.searchParams.set("application_name", `${PREFIX}-${name}`);
      return releaseOnDisconnect(new SeparateClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
    };
    holder = separate("holder");
    observer = separate("observer");
    await clean();
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Review", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Free hold proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
  }, 120_000);
  beforeEach(async () => {
    vi.setSystemTime(NOW);
    stripe.install();
    stripe.allowSavedCards();
    mail.stopBeforeSending = false;
    await clean();
    mail.sent = [];
  });
  afterEach(() => {
    resetStripeRaceHooks();
    raceSession.current = null;
  });
  afterAll(async () => {
    try {
      if (!prisma) return;
      await clean();
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.notificationPreference.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([holder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      role?.restore();
    }
  });

  describe.each(DOORS)("the last non-member comes off by %s", (_name, door) => {
    it("books the rest at once when there is room, and says so in the reply", async () => {
      const row = await holdWithGus();
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row);
      expect(await occupied()).toEqual([1, 1]);
      expect(await prisma.bookingEvent.findMany({ where: { bookingId: row.id }, select: { type: true, amountCents: true } })).toEqual([{ type: "MEMBER_PAID", amountCents: 0 }]);
    });

    it("writes off a saved card that was never charged", async () => {
      const row = await holdWithGus();
      await savedCard(row);
      expect(await door(row, 1)).toMatchObject({ http: 200 });
      await expectBookedOnce(row);
      expect((await read(row)).payment).toMatchObject({ stripePaymentMethodId: null });
    });

    it("is refused when the lodge is full, for the owner and an officer, and keeps nothing of the edit", async () => {
      await fill(BEDS);
      const row = await holdWithGus();
      const before = await snapshot(row);
      expect(await door(row, 1)).toMatchObject(NO_ROOM);
      expect(await door(row, 1, OFFICER)).toMatchObject(NO_ROOM);
      expect(await snapshot(row)).toEqual(before);
    });

    it("treats account credit that covers the price as nothing to pay, and gives back what is over", async () => {
      const pat = await newMember("Pat");
      const row = await book("PENDING", [{ name: "Pat", member: true, memberId: pat, cents: 2_000 }, GUS], { nonMemberHoldUntil: day("2026-08-28") });
      await applyCredit(row, 7_000);
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row);
      const applied = await prisma.memberCredit.aggregate({ where: { memberId: pat }, _sum: { amountCents: true } });
      expect(applied._sum.amountCents).toBe(9_000 - 2_000);
    });

    it("leaves one that still owes something on hold for its owner to pay", async () => {
      const pat = await newMember("Pat");
      const row = await book("PENDING", [{ name: "Pat", member: true, memberId: pat, cents: 2_000 }, GUS], { nonMemberHoldUntil: day("2026-08-28") });
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PENDING" } } });
      expect(await read(row)).toMatchObject({ status: "PENDING", finalPriceCents: 2_000, payment: null });
    });

    it("sends a child's old night with no adult to an officer, whose approval books it", async () => {
      const pat = await newMember("Pat");
      const row = await book("PENDING", [
        { name: "Pat", member: true, memberId: pat, nights: [FRI] }, { ...GUS, nights: [FRI] }, { name: "Kid", tier: "CHILD", member: true },
      ], { nonMemberHoldUntil: day("2026-08-28") });
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PENDING" } } });
      expect(await read(row)).toMatchObject({ status: "PENDING", requiresAdminReview: true, adminReviewStatus: "PENDING", payment: null });
      expect(await officerAlerts("admin-booking-review-waiting")).toBe(1);
      expect(await approve(row)).toMatchObject({ http: 200, body: { booked: true } });
      await expectBookedOnce(row, 0);
      expect(await occupied()).toEqual([2, 1]);
    });

    it("leaves a place its group's organiser pays for alone", async () => {
      const row = await holdWithGus([], { organiserSettled: true });
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PENDING" } } });
      expect((await read(row)).payment).toBeNull();
    });

    it("sends the member no confirmation when the officer chose not to email them", async () => {
      const row = await holdWithGus();
      expect(await door(row, 1, OFFICER, { notifyMember: false })).toMatchObject({ http: 200 });
      await expectBookedOnce(row, 0);
      expect(await prisma.emailLog.count({ where: { bookingId: row.id } })).toBe(0);
    });

    it("has hosting looked at again for the booking it confirmed", async () => {
      await prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "ADMIN_REVIEW_REQUIRED", capacityMode: "NO_HOLD", supervisionMode: "ADMIN_REVIEW_REQUIRED" } });
      const row = await holdWithGus();
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row);
      // One from the edit, one from the booking being confirmed, both settled after the commit.
      const looked = await prisma.hostingCoverageReevaluation.findMany({ where: { sourceBookingId: row.id }, select: { processedAt: true } });
      expect(looked).toEqual([{ processedAt: expect.any(Date) }, { processedAt: expect.any(Date) }]);
    });
  });

  it("one an officer let in over the lodge's beds is booked though it is full", async () => {
    await fill(BEDS);
    const row = await holdWithGus([], { capacityOverriddenAt: NOW, capacityOverriddenByMemberId: OFFICER });
    expect(await removal(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
    await expectBookedOnce(row);
  });

  it("a guest who takes themselves off a full lodge's booking is not refused, and the job then cancels it", async () => {
    await fill(BEDS);
    const gus = await newMember("Gus");
    const pat = await newMember("Pat");
    const row = await book("PENDING", [{ name: "Pat", member: true, memberId: pat }, { ...GUS, memberId: gus }], { memberId: pat, nonMemberHoldUntil: day("2026-08-28") });
    expect(await removal(row, 1, gus)).toMatchObject({ http: 200, body: { booking: { status: "PENDING" } } });
    expect(await runJob()).toMatchObject({ bumpedBookingIds: [row.id] });
    expect(await read(row)).toMatchObject({ status: "CANCELLED" });
  });

  it("a finished stay is left as it is, for a correction to one", async () => {
    const row = await stuck(1, {}, ["2026-06-20", "2026-06-21"]);
    const before = await snapshot(row);
    const [{ settleFreeHold }, { resolveBookingMoneyPostingContext }] = await Promise.all([import("@/lib/free-hold-settle"), import("@/lib/member-money/doors")]);
    const context = { format: CLUB_FORMAT_TEST, journal: await resolveBookingMoneyPostingContext(), today: NOW, actorMemberId: OFFICER, notifyMember: true };
    expect(await prisma.$transaction((tx) => settleFreeHold(tx, row.id, context))).toEqual({ outcome: "not-free" });
    expect(await snapshot(row)).toEqual(before);
  });

  describe("an officer's approval", () => {
    it("books a stay that now costs nothing although a card payment was started and never finished (ALP-1406)", async () => {
      const pat = await newMember("Pat");
      const row = await book("PAYMENT_PENDING", [GUS, { name: "Kid", tier: "CHILD", member: true }], { memberId: pat });
      expect(await pay(row)).toMatchObject({ http: 200 });
      expect(await removal(row, 0, pat, { memberReviewJustification: REASON, adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { booking: { status: "AWAITING_REVIEW" } } });
      expect(await approve(row)).toMatchObject({ http: 200, body: { booked: true } });
      await expectBookedOnce(row, 0);
      expect(await occupied()).toEqual([1, 1]);
    });

    it("leaves one with a recorded change fee waiting for that payment", async () => {
      const row = await book("PAYMENT_PENDING", [{ name: "Pat", member: true }]);
      await prisma.payment.create({ data: { bookingId: row.id, amountCents: 0, changeFeeCents: 1_500, status: "PENDING" } });
      await openReview(row);
      const reply = await approve(row);
      expect(reply.http).toBe(200);
      expect(reply.body).not.toHaveProperty("booked");
      expect(await read(row)).toMatchObject({ status: "PAYMENT_PENDING", payment: { status: "PENDING", changeFeeCents: 1_500 } });
    });

    it("leaves one already invoiced alone", async () => {
      const row = await book("PAYMENT_PENDING", [{ name: "Pat", member: true }]);
      await prisma.payment.create({ data: { bookingId: row.id, amountCents: 0, status: "PENDING", source: "INTERNET_BANKING" } });
      await openReview(row);
      expect(await approve(row)).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ status: "PAYMENT_PENDING" });
    });

    it("books one whose beds an officer is holding, though others were let in over the lodge's beds", async () => {
      await fill(BEDS);
      const row = await book("PAYMENT_PENDING", [{ name: "Pat", member: true }], { adminCapacityHoldAt: NOW, adminCapacityHoldByMemberId: OFFICER });
      await openReview(row);
      expect(await approve(row)).toMatchObject({ http: 200, body: { booked: true } });
      await expectBookedOnce(row, 0);
    });

    it("books one whose review opened without parking it, or refuses it while the lodge is full (ALP-1407)", async () => {
      const full = await fill(BEDS);
      const [pat, anna] = [await newMember("Pat"), await newMember("Anna")];
      const row = await book("PAYMENT_PENDING", [{ name: "Anna", member: true, memberId: anna, cents: 5_000 }, { name: "Kid", tier: "CHILD", member: true }], { memberId: pat });
      expect(await removal(row, 0, anna)).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
      // The removal's own email is sent without being waited for.
      await vi.waitFor(async () => expect(await prisma.emailLog.count({ where: { bookingId: row.id } })).toBe(1), { timeout: 10_000 });
      const before = await snapshot(row);
      expect(before.booking).toMatchObject({ adminReviewStatus: "PENDING", finalPriceCents: 0 });
      expect(await approve(row)).toMatchObject({ http: 409, body: { error: expect.stringContaining("the lodge has no bed for it") } });
      expect(await snapshot(row)).toEqual(before);

      await prisma.bookingGuest.delete({ where: { id: full.guests[0]! } });
      expect(await approve(row)).toMatchObject({ http: 200, body: { booked: true } });
      await expectBookedOnce(row, 0);
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });
  });

  describe("the hold job", () => {
    it.each([false, true])("books one already stuck, and a second run changes nothing (saved card: %s)", async (card) => {
      const row = await stuck(2);
      if (card) await savedCard(row);
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [row.id], bumpedBookingIds: [], failedBookingIds: [] });
      await expectBookedOnce(row);
      expect(await occupied()).toEqual([2, 2]);
      const first = await snapshot(row);
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [], bumpedBookingIds: [] });
      expect(await snapshot(row)).toEqual(first);
    });

    it("never charges the saved card of a hold that account credit covers", async () => {
      const row = await stuck(1);
      await prisma.booking.update({ where: { id: row.id }, data: { finalPriceCents: 2_000, totalPriceCents: 2_000 } });
      await prisma.bookingGuest.updateMany({ where: { bookingId: row.id }, data: { priceCents: 2_000 } });
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuest: { bookingId: row.id } }, data: { priceCents: 1_000 } });
      await applyCredit(row, 2_000);
      await savedCard(row);
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [row.id] });
      await expectBookedOnce(row);
    });

    const PARTIES = [2, 2, 1].map((size, index) => ({ size, createdAt: day(`2026-06-0${index + 1}`) }));
    it.each([false, true])("first run after a deploy: oldest first, whole parties, never over the beds (an ordinary due hold among them: %s)", async (withOrdinary) => {
      // The ordinary hold is the newest, so with it the last bed is gone before its turn.
      await fill(17);
      const rows: Row[] = [];
      for (const { size, createdAt } of PARTIES) rows.push(await stuck(size, { createdAt }));
      const ordinary = withOrdinary
        ? await book("PENDING", [{ name: "Visitor" }], { nonMemberHoldUntil: day("2026-06-30"), createdAt: day("2026-06-02") , memberId: await newMember("Olive") })
        : null;
      if (ordinary) await prisma.booking.update({ where: { id: ordinary.id }, data: { createdAt: new Date(day("2026-06-02").getTime() + 3_600_000) } });
      const result = await runJob();
      const [oldest, middle, newest] = rows as [Row, Row, Row];
      expect(result.failedBookingIds).toEqual([]);
      expect(result.confirmedBookingIds).toEqual([oldest.id, ordinary?.id ?? newest.id]);
      expect(result.bumpedBookingIds).toEqual(ordinary ? [middle.id, newest.id] : [middle.id]);
      await expectBookedOnce(oldest);
      expect(await occupied()).toEqual([BEDS, BEDS]);
      expect(await read(middle)).toMatchObject({ status: "CANCELLED", nonMemberHoldUntil: null, payment: null });
      expect(await emails(middle, LODGE_FULL)).toBe(1);
      expect(await officerAlerts("admin-booking-bumped")).toBe(result.bumpedBookingIds.length);

      const settled = await Promise.all(rows.map(snapshot));
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [], bumpedBookingIds: [], failedBookingIds: [] });
      expect(await Promise.all(rows.map(snapshot))).toEqual(settled);
    });

    describe("in a full lodge", () => {
      beforeEach(async () => { await fill(BEDS); });

      it.each([
        ["owes money", () => stuck(1, { finalPriceCents: 2_000, totalPriceCents: 2_000 })],
        ["has an open review", async () => { const row = await stuck(1); await openReview(row); return row; }],
        ["is its group organiser's to pay", () => stuck(1, { organiserSettled: true })],
        ["came from a booking request", async () => { const row = await stuck(1); await ofRequest(row, "convertedBookingId"); return row; }],
        ["is held for a booking request", async () => { const row = await stuck(1); await ofRequest(row, "heldBookingId"); return row; }],
        ["has an invoice", async () => { const row = await stuck(1); await prisma.payment.create({ data: { bookingId: row.id, amountCents: 0, status: "PENDING", source: "INTERNET_BANKING" } }); return row; }],
      ])("leaves alone one that %s", async (_why, make) => {
        const row = await make();
        const before = await snapshot(row);
        expect(await runJob()).toMatchObject({ confirmedBookingIds: [], bumpedBookingIds: [], failedBookingIds: [] });
        expect(await snapshot(row)).toEqual(before);
      });

      it.each([["checks in today", [TODAY]], ["has passed", ["2026-06-20", "2026-06-21"]]])("leaves alone one whose stay %s", async (_when, nights) => {
        await fill(BEDS, nights);
        const row = await stuck(1, {}, nights);
        const before = await snapshot(row);
        expect(await runJob()).toMatchObject({ confirmedBookingIds: [], bumpedBookingIds: [], failedBookingIds: [] });
        expect(await snapshot(row)).toEqual(before);
      });

      it.each([false, true])("cancels it and tells Pat and the officers what is true (cancel-if-guests-bumped: %s)", async (cancelIfGuestsBumped) => {
        const row = await stuck(1, { cancelIfGuestsBumped });
        await runJob();
        expect(mail.sent.map(({ to }) => to)).toHaveLength(2);
        const [toPat, toOfficers] = mail.sent as [(typeof mail.sent)[number], (typeof mail.sent)[number]];
        expect(toPat.subject).toContain("Lodge Full");
        for (const words of ["own booking, with nothing to pay", "the lodge is full", "Nothing was charged", "You can book other dates, or contact the club"]) expect(toPat.html.replaceAll("&#39;", "'")).toContain(words);
        expect(toPat.html).not.toContain("account credit");
        expect(toOfficers.html).toContain("This booking had nothing to pay but was still waiting to be confirmed");
        for (const { html } of mail.sent) expect(html).not.toMatch(/non-member|provisional guest|guests could|hold deadline/i);
        expect(await emails(row, "booking-guests-cancelled")).toBe(0);
        expect(await prisma.bookingEvent.findMany({ where: { bookingId: row.id }, select: { type: true, reason: true, snapshot: true } })).toEqual([
          { type: "BUMPED", reason: expect.stringContaining("no longer has room"), snapshot: { flagged: false, freeHold: true } },
        ]);
      });

      it("gives back the account credit put towards one it cancels (INV-PAY-019)", async () => {
        const row = await stuck(1, { finalPriceCents: 2_000, totalPriceCents: 2_000 });
        await applyCredit(row, 2_000);
        expect(await runJob()).toMatchObject({ bumpedBookingIds: [row.id], failedBookingIds: [] });
        const balance = await prisma.memberCredit.aggregate({ where: { memberId: row.ownerId }, _sum: { amountCents: true } });
        expect(balance._sum.amountCents).toBe(9_000);
        expect(mail.sent[0]!.subject).toContain("Lodge Full");
        expect(mail.sent[0]!.html).toContain("$20.00 of previously applied account credit has been restored to your account in full.");
      });

      it("says so too when it bumps an ordinary hold that had fallen due", async () => {
        const row = await holdWithGus([], { nonMemberHoldUntil: day("2026-06-30") });
        await applyCredit(row, 2_000);
        expect(await runJob()).toMatchObject({ bumpedBookingIds: [row.id], failedBookingIds: [] });
        expect(mail.sent[0]!.html).toContain("has been bumped due to member demand");
        expect(mail.sent[0]!.html).toContain("$20.00 of previously applied account credit has been restored to your account in full.");
      });

      it("says so too when the owner had asked for the whole booking to go if the guests could not come", async () => {
        const row = await holdWithGus([], { nonMemberHoldUntil: day("2026-06-30"), cancelIfGuestsBumped: true });
        await applyCredit(row, 2_000);
        expect(await runJob()).toMatchObject({ bumpedBookingIds: [row.id], failedBookingIds: [] });
        expect(mail.sent[0]!.html).toContain("you asked us to cancel your whole booking");
        expect(mail.sent[0]!.html).toContain("$20.00 of previously applied account credit has been restored to your account in full.");
      });

      it("makes good once the emails a stopped run never sent", async () => {
        const row = await stuck(1);
        mail.stopBeforeSending = true;
        await runJob();
        expect(mail.sent).toEqual([]);
        mail.stopBeforeSending = false;
        vi.setSystemTime(new Date(NOW.getTime() + 2 * 3_600_000));
        await runJob();
        await runJob();
        expect(mail.sent).toHaveLength(2);
        expect(await emails(row, LODGE_FULL)).toBe(1);
        expect(await prisma.owedNotice.count({ where: { subjectId: row.id } })).toBe(0);
      });
    });

    it("books one that checks in today when there is room", async () => {
      const row = await stuck(1, {}, [TODAY]);
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [row.id] });
      await expectBookedOnce(row);
    });
  });

  describe("two at once", () => {
    it("two edits: whichever comes second books it, once", async () => {
      const row = await holdWithGus([{ name: "Sue", cents: 5_000 }]);
      const [first, second] = await inOrder(() => removal(row, 1), () => removal(row, 2));
      expect(first).toMatchObject({ http: 200, body: { booking: { status: "PENDING" } } });
      expect(second).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row);
    });

    it("the edit, then the job on a hold that had fallen due", async () => {
      const row = await holdWithGus([], { nonMemberHoldUntil: day("2026-06-30") });
      await savedCard(row);
      const [edited, job] = await inOrder(() => removal(row, 1), runJob);
      expect(edited).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      expect(job).toMatchObject({ confirmedBookingIds: [], bumpedBookingIds: [], failedBookingIds: [] });
      await expectBookedOnce(row);
    });

    it.each(["edit first", "job first"])("an edit of a stuck booking and the job: %s", async (order) => {
      const row = await stuck(2);
      const [edit, job] = [() => removal(row, 1), () => runJob()];
      await (order === "edit first" ? inOrder(edit, job) : inOrder(job, edit));
      await expectBookedOnce(row);
      expect((await read(row)).guests).toHaveLength(1);
      expect(await occupied()).toEqual([1, 1]);
    });

    it.each(["approval first", "job first"])("an approval and the job: %s", async (order) => {
      const row = await stuck(1);
      await openReview(row);
      asOfficer();
      const listed = await answer(await queueRoute.GET(send("GET", null, `http://localhost/api?status=PENDING&bookingId=${row.id}`)));
      const approval = async () => {
        asOfficer();
        return answer(await reviewRoute.PATCH(send("PATCH", { status: "APPROVED", notifyMember: false, reviewKey: listed.body.data[0]?.reviewCard.key }), params(row)));
      };
      await (order === "job first" ? inOrder(runJob, approval) : inOrder(approval, runJob));
      await expectBookedOnce(row, 0);
    });

    it("two runs of the job", async () => {
      const row = await stuck(1);
      const runs = await inOrder(runJob, runJob);
      expect(runs.flatMap(({ confirmedBookingIds }) => confirmedBookingIds)).toEqual([row.id]);
      await expectBookedOnce(row);
    });
  });
});
