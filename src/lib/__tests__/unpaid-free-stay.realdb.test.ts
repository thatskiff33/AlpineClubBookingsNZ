/**
 * ALP-1442 (`INV-MOD-065`): an unpaid booking that an edit leaves with nothing to pay is
 * booked with its beds, its ledger charge and its confirmation, or the edit is refused, or,
 * when somebody leaving cannot be refused, it is cancelled. And an edit that only takes
 * people or nights away from a booking that keeps its beds is never refused for them.
 * Through the real doors against real PostgreSQL: a full lodge of 20 beds never holds 21.
 *
 * Only the session, Stripe, the delivery policy and the mail transport are doubles.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type AgeTier, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } from "@/lib/over-capacity-confirmation";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; html: string }> }));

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
    transporter: { sendMail: async (message: { to: string; subject: string; html: string }) => { mail.sent.push(message); return { messageId: "frs1442" }; } },
    modeLabel: "frs1442 fake transport",
  })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "frs1442";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const OTHER_LODGE = `${PREFIX}other`;
const PROMO = "FRS1442";
const GROUP = "FRSGROUP";
const SEASON = `${PREFIX}season`;
const BEDS = 20;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOW = day("2026-07-01");
const FRI = "2026-09-04";
const SAT = "2026-09-05";
const BOTH = [FRI, SAT];
const after = (iso: string) => new Date(day(iso).getTime() + 86_400_000).toISOString().slice(0, 10);
const NO_ROOM = { http: 400, body: { error: NOT_ENOUGH_BEDS_FOR_EDIT_MESSAGE } };
const CONFIRMED = "booking-confirmed";
const LODGE_FULL = "booking-free-hold-lodge-full";

let prisma: PrismaClient;
let holder: PrismaClient;
let observer: PrismaClient;
let consentCron: typeof import("@/lib/cron-member-guest-consent-expiry");
let capacity: typeof import("@/lib/capacity");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let modifyRoute: typeof import("@/app/api/bookings/[id]/modify/route");
let quoteRoute: typeof import("@/app/api/bookings/[id]/modify-quote/route");
let datesRoute: typeof import("@/app/api/bookings/[id]/modify-dates/route");
let consentRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/consent/route");
let joinRoute: typeof import("@/app/api/group-bookings/[code]/join/route");
let createRoute: typeof import("@/app/api/bookings/route");
let waitlist: typeof import("@/lib/waitlist");
let clubMemberGuests = false;
let role: SuiteEnvironmentRoleDeclaration | undefined;
const stripe = inMemoryStripe(PREFIX);

interface Guest { name: string; tier?: AgeTier; cents?: number; member?: boolean; memberId?: string; nights?: string[] }
interface Row { id: string; ownerId: string; guests: string[] }

async function clean(): Promise<void> {
  const ids = (await prisma.booking.findMany({ where: { lodgeId: { in: [LODGE, OTHER_LODGE] } }, select: { id: true } })).map(({ id }) => id);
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
  await prisma.groupBookingJoin.deleteMany({ where: { bookingId } });
  await prisma.groupBooking.deleteMany({ where: { organiserBookingId: bookingId } });
  await prisma.memberCredit.deleteMany({ where: { memberId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: payments } } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.bookingGuestNightAdjustment.deleteMany({ where: { bookingId } });
  await prisma.promoRedemption.deleteMany({ where: { bookingId } });
  await prisma.promoCode.deleteMany({ where: { code: PROMO } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
  await prisma.familyGroup.deleteMany({ where: { name: PREFIX } });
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

/** A paid-up member who may book, and the guest row that puts them on a booking. */
async function bookable(firstName: string) {
  const id = await newMember(firstName);
  const { id: membershipTypeId } = await prisma.membershipType.findUniqueOrThrow({ where: { key: "FULL" }, select: { id: true } });
  await prisma.member.update({ where: { id }, data: {
    phoneCountryCode: "64", phoneAreaCode: "21", phoneNumber: "5550100", xeroContactId: `${PREFIX}${randomUUID()}`,
    streetAddressLine1: "1 Test Road", streetCity: "Ohakune", streetRegion: "Manawatu-Whanganui", streetPostalCode: "4625", streetCountry: "New Zealand",
    postalAddressLine1: "1 Test Road", postalCity: "Ohakune", postalRegion: "Manawatu-Whanganui", postalPostalCode: "4625", postalCountry: "New Zealand",
    onboardingConfirmedAt: day("2026-06-01"), profileCompletedAt: day("2026-06-01"), detailsConfirmedAt: day("2026-06-01"), detailsConfirmedByMemberId: id,
    subscriptions: { create: { seasonYear: 2026, status: "PAID", paidAt: day("2026-06-01") } },
    seasonalMembershipAssignments: { create: { seasonYear: 2026, membershipTypeId } },
  } });
  return { id, guest: { firstName, lastName: "Owner", ageTier: "ADULT", isMember: true, memberId: id } };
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
/** Pat's own nights cost `patCents`, and Gus, a non-member, $50. Waiting for its payment, which keeps no beds. */
async function unpaid(extra: Guest[] = [], patCents = 0, data: Partial<Prisma.BookingUncheckedCreateInput> = {}): Promise<Row> {
  const pat = await newMember("Pat");
  return book("PAYMENT_PENDING", [{ name: "Pat", member: true, memberId: pat, cents: patCents }, GUS, ...extra], data);
}
/** The same, with Gus a member who can answer for their own place. */
async function unpaidWithMember(patCents = 0, data: Partial<Prisma.BookingUncheckedCreateInput> = {}, extra: Guest[] = []): Promise<Row & { gus: string }> {
  const [pat, gus] = [await newMember("Pat"), await newMember("Gus")];
  const row = await book("PAYMENT_PENDING", [{ name: "Pat", member: true, memberId: pat, cents: patCents }, { ...GUS, member: true, memberId: gus }, ...extra], { memberId: pat, ...data });
  return { ...row, gus };
}
/** Gus was asked to come, and has not answered. */
const asked = (row: Row, expires = "2026-08-01") => prisma.bookingGuest.update({ where: { id: row.guests[1]! }, data: {
  consentStatus: "PENDING", consentRequestedAt: day("2026-06-20"), consentExpiresAt: day(expires),
} });
const fill = (beds: number, nights = BOTH) =>
  book("PAID", Array.from({ length: beds }, (_, index): Guest => ({ name: `Taken${index}`, member: true, nights })));
/** Account credit worth `cents` already taken off this booking. */
const applyCredit = (row: Row, cents: number) => prisma.memberCredit.createMany({ data: [
  { memberId: row.ownerId, amountCents: 9_000, type: "ADMIN_ADJUSTMENT", description: "opening" },
  { memberId: row.ownerId, amountCents: -cents, type: "BOOKING_APPLIED", description: "applied", appliedToBookingId: row.id },
] });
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
/** An edit with the figures its own preview quoted, as the screen sends it. */
const quoted = async (row: Row, edit: Record<string, unknown>, as = row.ownerId) => {
  signIn(as);
  const quote = await answer(await quoteRoute.POST(send("POST", edit), params(row)));
  signIn(as);
  return { quote, edit: { ...edit, ...(quote.body.quotedFigures ? { quotedFigures: quote.body.quotedFigures } : {}) } };
};
const save = async (row: Row, edit: Record<string, unknown>, as = row.ownerId) =>
  answer(await modifyRoute.PUT(send("PUT", (await quoted(row, edit, as)).edit), params(row)));
const modify: Door = (row, guest, as) => save(row, { removeGuestIds: [row.guests[guest]] }, as);
const DOORS: Array<[string, Door]> = [["the single removal", removal], ["/modify", modify]];
const shorten = async (row: Row, body: Record<string, unknown>) => answer(await datesRoute.PUT(send("PUT", (await quoted(row, body)).edit), params(row)));
const consent = async (row: Row & { gus: string }, action: "APPROVE" | "DECLINE", as = row.gus, guest = 1) => {
  asMember(as);
  return answer(await consentRoute.POST(send("POST", { action }), { params: Promise.resolve({ id: row.id, guestId: row.guests[guest]! }) }));
};
const decide = async (row: Row, body: Record<string, unknown>) => {
  asOfficer();
  const listed = await answer(await queueRoute.GET(send("GET", null, `http://localhost/api?status=PENDING&bookingId=${row.id}`)));
  asOfficer();
  const decided = await answer(await reviewRoute.PATCH(send("PATCH", { notifyMember: false, reviewKey: listed.body.data[0]?.reviewCard.key, ...body }), params(row)));
  return { listed: listed.body.data[0], decided };
};

const read = (row: Row) => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true, guests: true } });
const occupied = async (lodgeId = LODGE) =>
  (await capacity.checkCapacityForGuestRanges(lodgeId, day(FRI), day(after(SAT)), [], undefined, prisma)).nightDetails.map((night) => night.occupiedBeds);
const emails = (row: Row, templateName: string) => prisma.emailLog.count({ where: { bookingId: row.id, templateName } });
const officerAlerts = (templateName: string) => prisma.emailLog.count({ where: { templateName, to: `${OFFICER}@example.invalid` } });
/** Everything an untouched booking keeps. */
const snapshot = async (row: Row) => ({
  ledger: await charge(row),
  credit: await creditBalance(row),
  booking: await prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true, guests: { orderBy: { id: "asc" } } } }),
  beds: await occupied(),
  owed: await prisma.owedNotice.count({ where: { subjectId: row.id } }),
  events: await prisma.bookingEvent.count({ where: { bookingId: row.id } }),
  emails: await prisma.emailLog.count({ where: { bookingId: row.id } }),
});
const overbooked = { capacityOverriddenAt: NOW, capacityOverriddenByMemberId: OFFICER };
const ledger = (row: Row) => prisma.bookingLedgerLine.findMany({ where: { bookingId: row.id }, select: { kind: true, side: true, amountCents: true }, orderBy: { id: "asc" } });
/** What the booking ledger charges for the stay, night by night. */
const charge = async (row: Row) => (await ledger(row)).filter(({ side }) => side === "CHARGE").map(({ kind, amountCents }) => `${kind} ${amountCents}`);
/** What it says has settled it, line by line. */
const settlement = async (row: Row) => (await ledger(row)).filter(({ side }) => side !== "CHARGE").map(({ amountCents }) => amountCents).sort((a, b) => a - b);
/** What the member money journal says the booking was charged. */
const journalled = async (row: Row) => {
  const obligations = await prisma.memberMoneyObligation.findMany({ where: { kind: "CHARGE", lines: { some: { bookingId: row.id } } }, select: { faceCents: true } });
  return obligations.reduce((sum, { faceCents }) => sum + faceCents, 0);
};
const creditRows = async (row: Row) =>
  (await prisma.memberCredit.findMany({ where: { memberId: row.ownerId, amountCents: { not: 9_000 } }, select: { amountCents: true } })).map(({ amountCents }) => amountCents).sort((a, b) => a - b);
const creditBalance = async (row: Row) => (await prisma.memberCredit.aggregate({ where: { memberId: row.ownerId }, _sum: { amountCents: true } }))._sum.amountCents;
/** Booked once: PAID with a $0 payment, its stay charged, and one confirmation. */
async function expectBookedOnce(row: Row, nights: number[], { told = 1, credit = 0 }: { told?: number; credit?: number } = {}): Promise<void> {
  expect(await read(row)).toMatchObject({ status: "PAID", payment: { status: "SUCCEEDED", amountCents: 0, creditAppliedCents: credit } });
  expect(await prisma.payment.count({ where: { bookingId: row.id } })).toBe(1);
  expect(await charge(row)).toEqual(nights.map((cents) => `GUEST_NIGHT ${cents}`));
  expect(await journalled(row)).toBe(nights.reduce((sum, cents) => sum + cents, 0));
  expect(await emails(row, CONFIRMED)).toBe(told);
  expect(stripe.charges).toBe(0);
}
/** Cancelled once: its owner and the officers told, no ledger line, no confirmation. */
async function expectCancelledOnce(row: Row): Promise<void> {
  expect(await read(row)).toMatchObject({ status: "CANCELLED" });
  expect(await prisma.bookingEvent.count({ where: { bookingId: row.id, type: "BUMPED" } })).toBe(1);
  expect([await emails(row, LODGE_FULL), await officerAlerts("admin-booking-bumped"), await emails(row, CONFIRMED), await emails(row, "booking-modified")]).toEqual([1, 1, 0, 0]);
  expect(await charge(row)).toEqual([]);
  expect(await prisma.owedNotice.count({ where: { subjectId: row.id } })).toBe(0);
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

(RUN ? describe : describe.skip)("an unpaid booking an edit leaves with nothing to pay", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1442 free stays");
    process.env.DATABASE_URL = RACE_DB_URL;
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    consentCron = await import("@/lib/cron-member-guest-consent-expiry");
    capacity = await import("@/lib/capacity");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
    modifyRoute = await import("@/app/api/bookings/[id]/modify/route");
    quoteRoute = await import("@/app/api/bookings/[id]/modify-quote/route");
    datesRoute = await import("@/app/api/bookings/[id]/modify-dates/route");
    consentRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/consent/route");
    joinRoute = await import("@/app/api/group-bookings/[code]/join/route");
    createRoute = await import("@/app/api/bookings/route");
    waitlist = await import("@/lib/waitlist");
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
    clubMemberGuests = (await prisma.clubModuleSettings.findUnique({ where: { id: "default" }, select: { memberGuests: true } }))?.memberGuests ?? false;
    await prisma.clubModuleSettings.upsert({ where: { id: "default" }, create: { memberGuests: true }, update: { memberGuests: true }, select: { id: true } });
    for (const id of [LODGE, OTHER_LODGE]) {
      await prisma.lodge.upsert({ where: { id }, create: { id, name: `Free stay proof ${id}`, slug: id }, update: { active: true } });
      await prisma.lodgeSettings.upsert({ where: { id }, create: { id, lodgeId: id, capacity: BEDS }, update: { capacity: BEDS } });
    }
    // Only a night or a guest an edit adds is priced from it; the rest keep what they were sold at.
    await prisma.season.deleteMany({ where: { id: SEASON } });
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    await prisma.season.create({ data: {
      id: SEASON, lodgeId: LODGE, name: "Free stay proof", type: "WINTER", startDate: day("2026-06-01"), endDate: day("2026-10-31"), active: true,
      membershipTypeRates: { create: types.map(({ id }) => ({ membershipTypeId: id, ageTier: null, pricePerNightCents: 2_500 })) },
    } });
  }, 120_000);
  beforeEach(async () => {
    vi.setSystemTime(NOW);
    stripe.install();
    stripe.allowSavedCards();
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
      await prisma.clubModuleSettings.updateMany({ data: { memberGuests: clubMemberGuests } });
      await prisma.season.deleteMany({ where: { id: SEASON } });
      await prisma.lodgeSettings.deleteMany({ where: { id: { in: [LODGE, OTHER_LODGE] } } });
      await prisma.lodge.deleteMany({ where: { id: { in: [LODGE, OTHER_LODGE] } } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.notificationPreference.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([holder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      role?.restore();
    }
  });

  describe.each(DOORS)("the guest comes off by %s", (name, door) => {
    it.each(["owner", "officer"])("the %s is refused when the lodge is full, and nothing is kept", async (who) => {
      await fill(BEDS);
      const row = await unpaid();
      const before = await snapshot(row);
      expect(await door(row, 1, who === "owner" ? row.ownerId : OFFICER)).toMatchObject(NO_ROOM);
      expect(await snapshot(row)).toEqual(before);
      expect(before).toMatchObject({ booking: { status: "PAYMENT_PENDING", finalPriceCents: 5_000 }, beds: [BEDS, BEDS] });
    });

    it("is booked with its beds, its ledger charge and one confirmation when there is room", async () => {
      await fill(BEDS - 1);
      const row = await unpaid();
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row, [0, 0]);
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });

    it.each([[2_000, [-2_000], []], [3_000, [-3_000, 1_000], [-1_000, 3_000]]])(
      "account credit of %i cents covers it: charged its price, owing nothing",
      async (applied, rows, settled) => {
        const row = await unpaid([], 2_000);
        await applyCredit(row, applied);
        expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
        await expectBookedOnce(row, [1_000, 1_000], { credit: 2_000 });
        expect([await creditBalance(row), await creditRows(row)]).toEqual([7_000, rows]);
        // The fixture's own credit has no ledger line until the excess of it goes back.
        expect(await settlement(row)).toEqual(settled);
      },
    );

    it("an officer's approval of an overbooking ends once the party fits, and stands while it does not", async () => {
      await fill(5);
      const fits = await unpaid([], 2_000, overbooked);
      expect(await door(fits, 1)).toMatchObject({ http: 200 });
      expect(await read(fits)).toMatchObject({ status: "PAYMENT_PENDING", finalPriceCents: 2_000, capacityOverriddenAt: null, capacityOverriddenByMemberId: null });

      await fill(BEDS - 5);
      const over = await unpaid([], 2_000, overbooked);
      expect(await door(over, 1)).toMatchObject({ http: 200 });
      expect(await read(over)).toMatchObject({ status: "PAYMENT_PENDING", ...overbooked });
    });

    it("one still overbooked that is left free is booked, as the officer agreed", async () => {
      await fill(BEDS);
      const row = await unpaid([], 0, overbooked);
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row, [0, 0]);
      expect(await read(row)).toMatchObject(overbooked);
    });

    it("a card payment started and never finished is written off", async () => {
      const row = await unpaid();
      const payment = await prisma.payment.create({ data: { bookingId: row.id, amountCents: 5_000, status: "PENDING", stripePaymentIntentId: `pi_${row.id}` } });
      await prisma.paymentTransaction.create({ data: { paymentId: payment.id, kind: "PRIMARY", amountCents: 5_000, status: "PENDING", stripePaymentIntentId: `pi_${row.id}` } });
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row, [0, 0]);
      expect(await read(row)).toMatchObject({ payment: { stripePaymentIntentId: null } });
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: row.id } })).toBe(1);
    });

    it("one on a bank transfer, and an organiser's place, are booked as they were", async () => {
      const bank = await unpaid();
      await prisma.payment.create({ data: { bookingId: bank.id, amountCents: 5_000, status: "PENDING", source: "INTERNET_BANKING" } });
      expect(await door(bank, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(bank, [0, 0]);
      const place = await unpaid([], 0, { organiserSettled: true });
      expect(await door(place, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(place, [0, 0]);
    });

    it("a child's night with no adult, there before the edit, goes to an officer, who is emailed", async () => {
      const pat = await newMember("Pat");
      const row = await book("PAYMENT_PENDING", [{ name: "Kit", tier: "CHILD", member: true }, GUS, { name: "Pat", member: true, memberId: pat, nights: [FRI] }], { memberId: pat });
      // Gus stays Friday only, so Saturday already had no adult.
      await prisma.bookingGuestNight.deleteMany({ where: { bookingGuestId: row.guests[1]!, stayDate: day(SAT) } });
      await prisma.bookingGuest.update({ where: { id: row.guests[1]! }, data: { stayEnd: day(SAT) } });
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: row.guests[1]! }, data: { priceCents: 5_000 } });
      expect(await door(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
      expect(await read(row)).toMatchObject({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
      expect(await officerAlerts("admin-booking-review-waiting")).toBe(1);
      expect(await charge(row)).toEqual([]);
      const { decided } = await decide(row, { status: "APPROVED", adminNotes: "Their aunt is next door." });
      expect(decided).toMatchObject({ http: 200, body: { booked: true } });
      expect(await read(row)).toMatchObject({ status: "PAID" });
    });

    it.each(["PAID", "PENDING"] as const)("a %s booking that keeps its beds in an overbooked lodge may lose a guest", async (status) => {
      await fill(BEDS);
      const row = await unpaid([{ name: "Sue" }], 0, { status, ...overbooked, ...(status === "PENDING" ? { nonMemberHoldUntil: day("2026-08-28") } : {}) });
      if (status === "PAID") await prisma.payment.create({ data: { bookingId: row.id, amountCents: 5_000, status: "SUCCEEDED", source: "INTERNET_BANKING" } });
      expect((await quoted(row, { removeGuestIds: [row.guests[2]] })).quote.body).toMatchObject({ capacityAvailable: true });
      const reply = await door(row, 2);
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ ...overbooked, status });
      expect((await read(row)).guests, name).toHaveLength(2);
    });
  });

  describe("somebody the edit may not refuse, in a full lodge", () => {
    it("leaves: the booking is cancelled, and its owner and the officers are told", async () => {
      await fill(BEDS);
      const row = await unpaidWithMember();
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200, body: { booking: { status: "CANCELLED" } } });
      await expectCancelledOnce(row);
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });

    it("leaves one that credit covers: every cent of the credit goes back", async () => {
      await fill(BEDS);
      const row = await unpaidWithMember(2_000);
      await applyCredit(row, 2_000);
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200 });
      await expectCancelledOnce(row);
      expect([await creditBalance(row), await creditRows(row)]).toEqual([9_000, [-2_000, 2_000]]);
      expect(await settlement(row)).toEqual([-2_000, 2_000]);
    });

    it("leaves the member's half of a split booking: the guests' half goes with it", async () => {
      await fill(BEDS);
      const row = await unpaidWithMember();
      const half = await book("PENDING", [{ name: "Nan", cents: 5_000 }], { memberId: row.ownerId, parentBookingId: row.id, nonMemberHoldUntil: day("2026-08-28") });
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200 });
      await expectCancelledOnce(row);
      expect(await read(half)).toMatchObject({ status: "CANCELLED" });
    });

    /** Pat's unpaid booking hosts a group, and one booking of two people has joined it. */
    const hosting = async (paymentMode: "ORGANISER_PAYS" | "EACH_PAYS_OWN", joined: BookingStatus) => {
      const row = await unpaidWithMember();
      const group = await prisma.groupBooking.create({ data: { organiserBookingId: row.id, organiserMemberId: row.ownerId, joinCode: GROUP, paymentMode } });
      const joiner = await book(joined, [{ name: "Joe", cents: 5_000 }, { name: "Jan", cents: 5_000 }], { parentBookingId: row.id, organiserSettled: paymentMode === "ORGANISER_PAYS" });
      await prisma.groupBookingJoin.create({ data: { groupBookingId: group.id, bookingId: joiner.id, joinerMemberId: joiner.ownerId } });
      return { row, joiner, group: () => prisma.groupBooking.findUniqueOrThrow({ where: { id: group.id } }) };
    };
    const expectGroupReview = async (row: Row) => {
      expect(await read(row)).toMatchObject({ status: "PAYMENT_PENDING", requiresAdminReview: true, adminReviewStatus: "PENDING", memberReviewJustification: expect.stringContaining("hosts a group") });
      expect([await prisma.bookingEvent.count({ where: { bookingId: row.id, type: "BUMPED" } }), await emails(row, LODGE_FULL), await officerAlerts("admin-booking-review-waiting")]).toEqual([0, 0, 1]);
      expect(mail.sent.find(({ subject }) => subject.startsWith("Booking review required"))!.html).toContain("closes its group, and cancels");
    };
    it.each([["ORGANISER_PAYS", "PAID"], ["EACH_PAYS_OWN", "PENDING"]] as const)(
      "leaves the booking of a group's organiser (%s), which a %s booking has joined: an officer decides, and nobody is cancelled",
      async (paymentMode, joined) => {
        // The joiners the organiser has paid for keep two of the 20 beds; a hold keeps none.
        await fill(joined === "PAID" ? BEDS - 2 : BEDS);
        const { row, joiner, group } = await hosting(paymentMode, joined);
        expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
        await expectGroupReview(row);
        expect([(await read(joiner)).status, (await group()).status]).toEqual([joined, "OPEN"]);
        expect(await occupied()).toEqual([BEDS, BEDS]);
        const { listed, decided } = await decide(row, { status: "REJECTED", adminNotes: "The lodge is full." });
        expect(listed).toMatchObject({ reviewReasonCodes: ["FREE_STAY_NO_ROOM"] });
        expect(decided).toMatchObject({ http: 200 });
        expect([(await read(row)).status, (await group()).status, (await read(joiner)).status]).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
      },
    );
    it("the same, once a bed is free: approving it books it, and the group stands", async () => {
      const others = await fill(BEDS);
      const { row, joiner, group } = await hosting("EACH_PAYS_OWN", "PAYMENT_PENDING");
      await removal(row, 1, row.gus);
      await expectGroupReview(row);
      await prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
      expect((await decide(row, { status: "APPROVED" })).decided).toMatchObject({ http: 200, body: { booked: true } });
      // The officer chose not to email the member.
      await expectBookedOnce(row, [0, 0], { told: 0 });
      expect([(await read(joiner)).status, (await group()).status]).toEqual(["PAYMENT_PENDING", "OPEN"]);
    });

    it("leaves a group organiser's own booking that nobody is still in: the group is closed with it", async () => {
      await fill(BEDS);
      const { row, group } = await hosting("ORGANISER_PAYS", "CANCELLED");
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200 });
      await expectCancelledOnce(row);
      expect(await group()).toMatchObject({ status: "CANCELLED" });
    });

    it.each(["ORGANISER_PAYS", "EACH_PAYS_OWN"] as const)("a member joins its group (%s) at the same moment: the join is seen, and nobody is cancelled", async (paymentMode) => {
      // One bed is free: enough for Joe to join, who keeps none until he is paid for, and too few for Pat and Sam.
      await fill(BEDS - 1);
      const row = await unpaidWithMember(0, {}, [{ name: "Sam", member: true }]);
      const group = await prisma.groupBooking.create({ data: { organiserBookingId: row.id, organiserMemberId: row.ownerId, joinCode: GROUP, paymentMode } });
      const joe = await bookable("Joe");
      const join = async () => {
        asMember(joe.id);
        return answer(await joinRoute.POST(send("POST", { guests: [joe.guest] }), { params: Promise.resolve({ code: GROUP }) }));
      };
      const [joined, left] = await inOrder(join, () => removal(row, 1, row.gus));
      expect(joined, JSON.stringify(joined.body)).toMatchObject({ http: 201 });
      expect(left).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
      await expectGroupReview(row);
      expect(await prisma.groupBooking.findUniqueOrThrow({ where: { id: group.id } })).toMatchObject({ status: "OPEN" });
      expect(await prisma.booking.count({ where: { parentBookingId: row.id, status: { not: "CANCELLED" } } })).toBe(1);
      expect(await occupied()).toEqual([BEDS - 1, BEDS - 1]);
    });

    it("says no, or never answers: the same", async () => {
      await fill(BEDS);
      const declined = await unpaidWithMember();
      await asked(declined);
      expect(await consent(declined, "DECLINE")).toMatchObject({ http: 200, body: { outcome: "DECLINED" } });
      await expectCancelledOnce(declined);

      await clean();
      await fill(BEDS);
      const lapsed = await unpaidWithMember();
      await asked(lapsed, "2026-06-30");
      expect(await consentCron.runMemberGuestConsentExpiryCron()).toMatchObject({ expiredGuestIds: [lapsed.guests[1]] });
      await expectCancelledOnce(lapsed);
    });

    const withCode = async () => {
      const row = await unpaidWithMember();
      await asked(row);
      const code = await prisma.promoCode.create({ data: { code: PROMO, type: "PERCENTAGE", percentOff: 100, assignedMembersOnlyOwnNights: false } });
      await prisma.promoRedemption.create({ data: { promoCodeId: code.id, bookingId: row.id, memberId: row.ownerId, discountCents: 0 } });
      return row;
    };
    it("says yes and a code makes it free: cancelled, and they are told so", async () => {
      await fill(BEDS);
      const row = await withCode();
      expect(await consent(row, "APPROVE")).toEqual({ http: 200, body: { outcome: "APPROVED", bookingCancelled: true } });
      await expectCancelledOnce(row);
      expect(await emails(row, "member-guest-consent-outcome")).toBe(0);
    });
    it("has a yes said for them by a family adult: they are told who answered, and that they have no place (`INV-GUEST-009`)", async () => {
      await fill(BEDS);
      const row = await withCode();
      const deb = await newMember("Deb");
      await prisma.member.update({ where: { id: row.gus }, data: { canLogin: false } });
      await prisma.familyGroup.create({ data: { name: PREFIX, memberships: { create: [{ memberId: row.gus }, { memberId: deb }] } } });
      expect(await consent(row, "APPROVE", deb)).toMatchObject({ http: 200, body: { bookingCancelled: true } });
      await expectCancelledOnce(row);
      expect([await emails(row, "member-guest-consent-outcome"), await emails(row, "member-guest-consent-answered")]).toEqual([0, 1]);
      const told = mail.sent.find(({ subject }) => subject.includes("answered for"))!.html;
      expect(told).toContain("has been cancelled");
      expect(told).not.toContain("is now on the booking");
    });
    it("says yes with room: booked, and told nothing of a cancellation", async () => {
      await fill(BEDS - 2);
      const row = await withCode();
      expect(await consent(row, "APPROVE")).toEqual({ http: 200, body: { outcome: "APPROVED" } });
      expect(await read(row)).toMatchObject({ status: "PAID", finalPriceCents: 0 });
      expect(await emails(row, CONFIRMED)).toBe(1);
    });

    /** Pat stays Friday only, Kit is a child, and Ann, a member, was asked to come for both nights. Gus has just left, which opened the child's review. */
    const waitingOnAnn = async () => {
      const [pat, ann] = [await newMember("Pat"), await newMember("Ann")];
      const row = await book("PAYMENT_PENDING", [{ name: "Kit", tier: "CHILD", member: true }, { ...GUS, nights: [FRI] }, { name: "Pat", member: true, memberId: pat, nights: [FRI] }, { name: "Ann", member: true, memberId: ann }], { memberId: pat });
      await prisma.bookingGuest.update({ where: { id: row.guests[3]! }, data: { consentStatus: "PENDING", consentRequestedAt: day("2026-06-20"), consentExpiresAt: day("2026-08-01") } });
      expect(await removal(row, 1)).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
      expect(await read(row)).toMatchObject({ requiresAdminReview: true, adminReviewStatus: "PENDING" });
      // The removal tells its owner after it answers; what the yes sends is counted from there.
      await vi.waitFor(async () => expect(await emails(row, "booking-modified")).toBe(1), { timeout: 5_000 });
      await prisma.emailLog.deleteMany({ where: { bookingId: row.id } });
      return { ...row, gus: ann };
    };
    it("an invited adult's yes ends a child's review on one that owes nothing, with no code on it: booked", async () => {
      const row = await waitingOnAnn();
      expect(await consent(row, "APPROVE", row.gus, 3)).toEqual({ http: 200, body: { outcome: "APPROVED" } });
      expect(await read(row)).toMatchObject({ requiresAdminReview: false });
      await expectBookedOnce(row, [0, 0, 0, 0, 0]);
      expect(await occupied()).toEqual([3, 2]);
    });
    it("the same in a full lodge: cancelled, and they are told so", async () => {
      const row = await waitingOnAnn();
      await fill(BEDS);
      expect(await consent(row, "APPROVE", row.gus, 3)).toEqual({ http: 200, body: { outcome: "APPROVED", bookingCancelled: true } });
      await expectCancelledOnce(row);
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });

    it("leaves one whose card payment was started and never finished: the payment reads failed, and its attempt is ended once", async () => {
      await fill(BEDS);
      const row = await unpaidWithMember();
      const payment = await prisma.payment.create({ data: { bookingId: row.id, amountCents: 5_000, status: "PENDING", stripePaymentIntentId: `pi_${row.id}` } });
      await prisma.paymentTransaction.create({ data: { paymentId: payment.id, kind: "PRIMARY", amountCents: 5_000, status: "PENDING", stripePaymentIntentId: `pi_${row.id}` } });
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200, body: { booking: { status: "CANCELLED" } } });
      await expectCancelledOnce(row);
      expect(await read(row)).toMatchObject({ payment: { status: "FAILED" } });
      expect(await prisma.paymentRecoveryOperation.count({ where: { bookingId: row.id } })).toBe(1);
      expect(stripe.charges).toBe(0);
    });

    it("leaves one on a bank transfer: an officer decides, and may cancel it", async () => {
      await fill(BEDS);
      const row = await unpaidWithMember();
      await prisma.payment.create({ data: { bookingId: row.id, amountCents: 5_000, status: "PENDING", source: "INTERNET_BANKING" } });
      expect(await removal(row, 1, row.gus)).toMatchObject({ http: 200, body: { booking: { status: "PAYMENT_PENDING" } } });
      expect(await read(row)).toMatchObject({ requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: expect.stringContaining("no room for everyone") });
      expect(await officerAlerts("admin-booking-review-waiting")).toBe(1);
      expect(mail.sent.find(({ subject }) => subject.startsWith("Booking review required"))!.html).toContain("Decline it to cancel it");
      const { listed, decided } = await decide(row, { status: "REJECTED", adminNotes: "The lodge is full." });
      expect(listed).toMatchObject({ reviewReasonCodes: ["FREE_STAY_NO_ROOM"] });
      expect(decided).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ status: "CANCELLED" });
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });

    it("the same, once a bed is free: approved, then booked by the next change saved to it", async () => {
      const others = await fill(BEDS);
      const row = await unpaidWithMember();
      await prisma.payment.create({ data: { bookingId: row.id, amountCents: 5_000, status: "PENDING", source: "INTERNET_BANKING" } });
      await removal(row, 1, row.gus);
      expect((await decide(row, { status: "APPROVED" })).decided).toMatchObject({ http: 200 });
      const change = { checkOut: SAT };
      expect(await shorten(row, change)).toMatchObject({ http: 400 });
      await prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
      expect(await shorten(row, change)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(row, [0]);
    });
  });

  describe("a change of dates", () => {
    it("cut to what credit covers, or to nothing with no credit, is booked", async () => {
      const covered = await unpaid([], 2_000);
      await prisma.bookingGuest.delete({ where: { id: covered.guests[1]! } });
      await prisma.booking.update({ where: { id: covered.id }, data: { totalPriceCents: 2_000, finalPriceCents: 2_000, hasNonMembers: false } });
      await applyCredit(covered, 1_000);
      expect(await shorten(covered, { checkOut: SAT })).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(covered, [1_000], { credit: 1_000 });
      expect(await creditBalance(covered)).toBe(8_000);

      const free = await book("PAYMENT_PENDING", [{ name: "Ana", member: true }]);
      await prisma.bookingGuestNight.updateMany({ where: { bookingGuestId: free.guests[0]!, stayDate: day(SAT) }, data: { priceCents: 5_000 } });
      await prisma.bookingGuest.update({ where: { id: free.guests[0]! }, data: { priceCents: 5_000 } });
      await prisma.booking.update({ where: { id: free.id }, data: { totalPriceCents: 5_000, finalPriceCents: 5_000 } });
      expect(await shorten(free, { checkOut: SAT })).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      await expectBookedOnce(free, [0]);
    });

    it("a shorter stay is saved in an overbooked lodge when the booking keeps its beds, a longer one is not", async () => {
      await fill(BEDS);
      const row = await unpaid([], 2_000, overbooked);
      expect(await shorten(row, { checkOut: "2026-09-07" })).toMatchObject({ http: 400 });
      expect(await shorten(row, { checkOut: SAT })).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ ...overbooked, status: "PAYMENT_PENDING" });
    });
  });

  it("a stuck $0 booking is refused in a full lodge when only its credit choice is saved, and booked with room", async () => {
    const pat = await newMember("Pat");
    const others = await fill(BEDS);
    const row = await book("PAYMENT_PENDING", [{ name: "Pat", member: true, memberId: pat }]);
    const saveCredit = () => save(row, { applyCreditCents: 1_000 });
    expect(await saveCredit()).toMatchObject(NO_ROOM);
    await prisma.booking.update({ where: { id: others.id }, data: { status: "CANCELLED" } });
    expect(await saveCredit()).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
    await expectBookedOnce(row, [0, 0]);
    expect((await read(row)).creditElectionCents).toBeNull();
  });

  it("the edit that adds someone is still refused, though another comes off and the booking keeps its beds", async () => {
    await fill(BEDS);
    const row = await unpaid([], 0, overbooked);
    const edit = { removeGuestIds: [row.guests[1]], addGuests: [{ firstName: "New", lastName: "Guest", ageTier: "ADULT", isMember: false }] };
    const reply = await save(row, edit);
    expect(reply, JSON.stringify(reply.body)).toMatchObject(NO_ROOM);
    expect((await read(row)).guests).toHaveLength(2);
  });

  describe("the last bed, asked for twice", () => {
    it.each([["owner", "this one first"], ["owner", "the other first"], ["leaver", "this one first"], ["leaver", "the other first"]])("%s, %s", async (who, order) => {
      await fill(BEDS - 1);
      const row = await unpaidWithMember();
      const other = await unpaid();
      const mine = () => removal(row, 1, who === "owner" ? row.ownerId : row.gus);
      const theirs = () => removal(other, 1);
      const first = order === "this one first";
      const [one, two] = first ? await inOrder(mine, theirs) : await inOrder(theirs, mine);
      expect(one).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
      if (first || who === "owner") expect(two).toMatchObject(NO_ROOM);
      else await expectCancelledOnce(row);
      await expectBookedOnce(first ? row : other, [0, 0]);
      expect(await occupied()).toEqual([BEDS, BEDS]);
    });

    const ORDERS = [["the removal first"], ["the other first"]];
    /** Whoever comes first has the bed; the other is turned away, or, being somebody leaving, has their booking cancelled. */
    const expectOneBed = async (row: Row, removalFirst: boolean, left: Awaited<ReturnType<Door>>) => {
      if (removalFirst) {
        expect(left).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
        await expectBookedOnce(row, [0, 0]);
      } else {
        expect(left).toMatchObject({ http: 200, body: { booking: { status: "CANCELLED" } } });
        await expectCancelledOnce(row);
      }
      expect(await occupied()).toEqual([BEDS, BEDS]);
    };

    it.each(ORDERS)("by a new booking paid from credit, %s", async (order) => {
      await fill(BEDS - 1);
      const row = await unpaidWithMember();
      const ned = await bookable("Ned");
      await prisma.memberCredit.create({ data: { memberId: ned.id, amountCents: 9_000, type: "ADMIN_ADJUSTMENT", description: "opening" } });
      const create = async () => {
        asMember(ned.id);
        return answer(await createRoute.POST(send("POST", { lodgeId: LODGE, checkIn: FRI, checkOut: after(SAT), guests: [ned.guest], applyCreditCents: 5_000 })));
      };
      const leave = () => removal(row, 1, row.gus);
      const removalFirst = order === "the removal first";
      const [left, created] = removalFirst ? await inOrder(leave, create) : (await inOrder(create, leave)).reverse() as [Awaited<ReturnType<Door>>, Awaited<ReturnType<Door>>];
      if (removalFirst) expect(created.http, JSON.stringify(created.body)).toBeGreaterThanOrEqual(400);
      else expect(created, JSON.stringify(created.body)).toMatchObject({ http: 201, body: { status: "PAID" } });
      expect(await prisma.booking.count({ where: { memberId: ned.id, status: "PAID" } })).toBe(removalFirst ? 0 : 1);
      await expectOneBed(row, removalFirst, left);
    });

    it.each(ORDERS)("by a waitlist offer accepted, %s", async (order) => {
      const others = await fill(BEDS);
      const row = await unpaidWithMember();
      // A child alone, whose accepted offer waits for an officer and keeps its bed while it does.
      const kit = await book("WAITLISTED", [{ name: "Kit", tier: "CHILD", cents: 5_000 }]);
      await prisma.bookingGuest.delete({ where: { id: (await read(others)).guests[0]!.id } });
      await waitlist.processWaitlistForDates({ checkIn: day(FRI), checkOut: day(after(SAT)), lodgeId: LODGE }, CLUB_FORMAT_TEST);
      expect(await read(kit)).toMatchObject({ status: "WAITLIST_OFFERED" });
      const accept = () => waitlist.confirmWaitlistOffer(kit.id, kit.ownerId, CLUB_FORMAT_TEST, {});
      const leave = () => removal(row, 1, row.gus);
      const removalFirst = order === "the removal first";
      const [left, accepted] = removalFirst ? await inOrder(leave, accept) : (await inOrder(accept, leave)).reverse() as [Awaited<ReturnType<Door>>, Awaited<ReturnType<typeof accept>>];
      if (removalFirst) expect(accepted).toMatchObject({ success: false });
      else expect(accepted, JSON.stringify(accepted)).toMatchObject({ success: true, newStatus: "AWAITING_REVIEW" });
      await expectOneBed(row, removalFirst, left);
    });
  });

  it("two lodges: a booking is counted against the beds of its own lodge only", async () => {
    await book("PAID", Array.from({ length: BEDS }, (_, index): Guest => ({ name: `Taken${index}`, member: true })), { lodgeId: OTHER_LODGE });
    const here = await unpaidWithMember();
    expect(await removal(here, 1, here.gus)).toMatchObject({ http: 200, body: { booking: { status: "PAID" } } });
    await expectBookedOnce(here, [0, 0]);
    const there = await unpaidWithMember(0, { lodgeId: OTHER_LODGE });
    expect(await removal(there, 1, there.gus)).toMatchObject({ http: 200, body: { booking: { status: "CANCELLED" } } });
    await expectCancelledOnce(there);
    expect([await occupied(), await occupied(OTHER_LODGE)]).toEqual([[1, 1], [BEDS, BEDS]]);
  });
});
