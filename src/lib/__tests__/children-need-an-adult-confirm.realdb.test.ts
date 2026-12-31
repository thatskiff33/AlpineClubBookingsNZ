/**
 * ALP-1385 (`INV-HOST-058`, `INV-HOST-059`): the doors that confirm or charge a
 * booking already made stop for a child's night with no adult that no officer has
 * decided, and an invited adult agreeing clears one. Through the real doors against
 * real PostgreSQL.
 *
 * What only a database can show: that a stopped booking keeps its status, its hold
 * and its money, that an approval commits with the confirm it allows, and two writers
 * meeting on one booking.
 *
 * Only the session, Stripe, the delivery policy and the mail transport are doubles.
 * Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type AgeTier, type BookingStatus, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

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
    transporter: { sendMail: async () => ({ messageId: "alp1385" }) },
    modeLabel: "alp1385 fake transport",
  })),
}));

const lockout = vi.hoisted(() => ({ mode: null as string | null }));
vi.mock("@/lib/member-subscription-eligibility", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/member-subscription-eligibility");
  const resolveSubscriptionLockoutPolicy = async () => {
    const policy = await actual.resolveSubscriptionLockoutPolicy();
    return lockout.mode ? ({ ...policy, mode: lockout.mode } as typeof policy) : policy;
  };
  return { ...actual, resolveSubscriptionLockoutPolicy, resolveSubscriptionLockoutMode: async () => (await resolveSubscriptionLockoutPolicy()).mode };
});

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "cnc1385";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const BEDS = 20;
const NIGHT_CENTS = 5_000;
/** A made-up value, built so that it is never written out as one. */
const CRON_SECRET = [PREFIX, "job"].join("-");
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOW = day("2026-07-01");
const FRI = "2026-09-04";
const SAT = "2026-09-05";
const after = (iso: string) => new Date(day(iso).getTime() + 86_400_000).toISOString().slice(0, 10);
/** The hold ran out yesterday, so the job acts on it now. */
const HELD = { status: "PENDING", nonMemberHoldUntil: day("2026-06-30") } as const;
const REASON = "Their aunt has the next room.";
/** An officer's answer carries back the nights they were shown (`INV-HOST-057`). */
const APPROVES = { adultSupervisionReason: REASON, adultSupervisionShown: [{ name: "Young Guest1", nights: [SAT] }] };

let prisma: PrismaClient;
let holder: PrismaClient;
let observer: PrismaClient;
let cron: typeof import("@/lib/cron-confirm-pending");
let owedReview: typeof import("@/lib/booking-review-waiting-notice");
let drain: typeof import("@/lib/owed-notice/drain");
let consent: typeof import("@/lib/member-guest-consent-service");
let draftRoute: typeof import("@/app/api/bookings/[id]/confirm-draft/route");
let payRoute: typeof import("@/app/api/payments/create-payment-intent/route");
let confirmRoute: typeof import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
let chargeRoute: typeof import("@/app/api/payments/charge-saved-method/route");
let reviewRoute: typeof import("@/app/api/admin/bookings/[id]/review/route");
let queueRoute: typeof import("@/app/api/admin/booking-reviews/route");
let paidRoute: typeof import("@/app/api/bookings/[id]/confirm-payment/route");
let capacity: typeof import("@/lib/capacity");
let removeRoute: typeof import("@/app/api/bookings/[id]/guests/[guestId]/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
const stripe = inMemoryStripe(PREFIX);

type Party = Array<[tier: AgeTier, nights: string[]]>;
type Row = { id: string; ownerId: string; guests: string[] };
const GAP: Party = [["ADULT", [FRI]], ["CHILD", [FRI, SAT]]];
const COVERED: Party = [["ADULT", [FRI, SAT]], ["CHILD", [FRI, SAT]]];
const CHILDREN: Party = [["CHILD", [FRI, SAT]]];

async function clean(): Promise<void> {
  const ids = (await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true } })).map(({ id }) => id);
  const bookingId = { in: ids };
  const memberId = { in: (await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } })).map(({ id }) => id) };
  const payments = (await prisma.payment.findMany({ where: { bookingId }, select: { id: true } })).map(({ id }) => id);
  const localId = { in: [...ids, ...payments] };
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { memberId }, { actorMemberId: memberId }, { subjectMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.xeroSyncOperation.deleteMany({ where: { localId } });
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.manualRefundTask.deleteMany({ where: { bookingId } });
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
  await prisma.booking.updateMany({ where: { id: bookingId }, data: { parentBookingId: null } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
  await prisma.notificationPreference.deleteMany({ where: { memberId: OFFICER } });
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

/** An unpaid booking, $50 a night each unless it is free, written with no review at all. */
async function seed(
  party: Party,
  data: Partial<Prisma.BookingUncheckedCreateInput> & { status: BookingStatus },
  { free = false }: { free?: boolean } = {},
): Promise<Row> {
  const cents = free ? 0 : NIGHT_CENTS;
  const all = party.flatMap(([, nights]) => nights).sort();
  const ownerId = data.memberId ?? (await newMember());
  const { id, guests } = await prisma.booking.create({
    data: {
      memberId: ownerId, lodgeId: LODGE, checkIn: day(all[0]!), checkOut: day(after(all.at(-1)!)), hasNonMembers: true,
      totalPriceCents: all.length * cents, finalPriceCents: all.length * cents, ...data,
      guests: { create: party.map(([ageTier, nights], index) => ({
        firstName: ageTier === "ADULT" ? "Grown" : "Young", lastName: `Guest${index}`, ageTier, isMember: false,
        stayStart: day(nights[0]!), stayEnd: day(after(nights.at(-1)!)), priceCents: nights.length * cents,
        nights: { create: nights.map((night) => ({ stayDate: day(night), priceCents: cents, priceSource: "SOLD" as const })) },
      })) },
    },
    include: { guests: { orderBy: { lastName: "asc" } } },
  });
  return { id, ownerId: ownerId!, guests: guests.map((guest) => guest.id) };
}
const draft = (party: Party, options?: { free?: boolean }) =>
  seed(party, { status: "DRAFT", draftExpiresAt: day("2026-07-04") }, options);
const savedCard = (row: Row) => prisma.payment.create({ data: {
  bookingId: row.id, amountCents: 0, status: "PENDING", stripeCustomerId: `cus_${PREFIX}`,
  stripePaymentMethodId: `pm_${PREFIX}`, stripeSetupIntentId: `seti_${row.id}`,
} });
async function held(party: Party, options?: { free?: boolean; card?: boolean }): Promise<Row> {
  const row = await seed(party, HELD, options);
  if (options?.card ?? !options?.free) await savedCard(row);
  return row;
}
const fillLodge = () => seed(Array.from({ length: BEDS }, (): Party[number] => ["ADULT", [FRI, SAT]]), { status: "PAID" });
/** The party's adult is a member who was asked to come and has not answered. */
async function invite(guestId: string): Promise<string> {
  const memberId = await newMember("Anna");
  await prisma.bookingGuest.update({ where: { id: guestId }, data: {
    memberId, isMember: true, consentStatus: "PENDING", consentRequestedAt: day("2026-06-30"), consentExpiresAt: day("2026-08-01"),
  } });
  return memberId;
}
const agree = (row: Row, guestId: string, memberId: string) =>
  consent.respondToMemberGuestConsent({ bookingId: row.id, guestId, actorMemberId: memberId, action: "APPROVE", format: CLUB_FORMAT_TEST });

const asMember = (id: string) => { raceSession.current = { user: { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true } }; };
const asOfficer = () => { raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } }; };
const send = (method: string, body: unknown, { url = "http://localhost/api", headers = {} }: { url?: string; headers?: Record<string, string> } = {}) =>
  new NextRequest(url, { method, headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1`, ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
const params = (row: Row) => ({ params: Promise.resolve({ id: row.id }) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, any> });

const confirmDraft = async (row: Row, body: Record<string, unknown> = {}, who: "MEMBER" | "OFFICER" = "MEMBER") => {
  if (who === "OFFICER") asOfficer(); else asMember(row.ownerId);
  return answer(await draftRoute.POST(send("POST", body), params(row)));
};
const pay = async (row: Row) => { asMember(row.ownerId); return answer(await payRoute.POST(send("POST", { bookingId: row.id }))); };
const officerConfirms = async (row: Row, body: Record<string, unknown> = {}) => {
  asOfficer();
  return answer(await confirmRoute.POST(send("POST", { notifyMember: false, ...body }), params(row)));
};
const charge = async (row: Row, who: "OFFICER" | "JOB", body: Record<string, unknown> = {}) => {
  if (who === "OFFICER") asOfficer(); else raceSession.current = null;
  const headers: Record<string, string> = who === "JOB" ? { "x-cron-secret": CRON_SECRET } : {};
  return answer(await chargeRoute.POST(send("POST", { bookingId: row.id, ...body }, { headers })));
};
const runJob = () => cron.confirmPendingBookings();
async function card(row: Row) {
  asOfficer();
  const listed = await answer(await queueRoute.GET(send("GET", null, { url: `http://localhost/api?status=PENDING&bookingId=${row.id}` })));
  return listed.body.data[0]?.reviewCard as { key: string; uncoveredNights: Array<{ name: string; nights: string[] }> };
}
async function approve(row: Row, key?: string) {
  const reviewKey = key ?? (await card(row)).key;
  asOfficer();
  return answer(await reviewRoute.PATCH(send("PATCH", { status: "APPROVED", notifyMember: false, reviewKey }), params(row)));
}
const read = (row: Row) => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, include: { payment: true } });
const approvalsLogged = (row: Row) =>
  prisma.auditLog.findMany({ where: { targetId: row.id, action: "booking.review.approve" }, select: { actorMemberId: true, details: true } });
/** The officers' "please look at this booking" emails. */
const officerEmails = () => prisma.emailLog.count({ where: { templateName: "admin-booking-review-waiting", to: `${OFFICER}@example.invalid` } });
const choose = (supervisionMode: "DISABLED" | "ADMIN_REVIEW_REQUIRED") =>
  prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode } });

/** How the approval a later door must respect was stored. */
const APPROVALS = [
  ["with its nights stored", (row: Row) => ({ version: 1, uncovered: [{ guestId: row.guests[1]!, nights: [SAT] }], decided: [{ guestId: row.guests[1]!, nights: [SAT] }] })],
  ["from before nights were stored", () => null],
] as const;
const approvedBefore = async (row: Row, evidence: (row: Row) => Prisma.InputJsonObject | null) => {
  const stored = evidence(row);
  await prisma.booking.update({ where: { id: row.id }, data: {
    requiresAdminReview: true, adminReviewStatus: "APPROVED", adminReviewReason: "Seen.", adminReviewNotes: "Fine by me.", adminReviewedById: OFFICER, adminReviewedAt: NOW,
    ...(stored ? { adultSupervisionEvidence: stored } : {}),
  } });
};
const reviewOf = (row: Row) => prisma.booking.findUniqueOrThrow({ where: { id: row.id }, select: {
  requiresAdminReview: true, adminReviewStatus: true, adminReviewReason: true, adminReviewNotes: true, adminReviewedById: true, adminReviewedAt: true, memberReviewJustification: true, adultSupervisionEvidence: true,
} });
const NO_REVIEW = { requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null };
const openFor = (row: Row, nights: string[], child = 1) => ({
  requiresAdminReview: true, adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ guestId: row.guests[child]!, nights }] },
});
const ASKED = { http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: [SAT], children: [{ name: "Young Guest1", nights: [SAT] }] } } };

/**
 * Two writers in a fixed order. A third connection holds the global key, so the
 * first queues for it and then the second behind it, and both are let go.
 */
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

(RUN ? describe : describe.skip)("ALP-1385 confirming a booking with a child's night and no adult, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1385 confirming with no adult");
    process.env.DATABASE_URL = RACE_DB_URL;
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    const { declareEnvironmentRoleForSuite } = await import("./helpers/environment-role");
    role = declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    cron = await import("@/lib/cron-confirm-pending");
    owedReview = await import("@/lib/booking-review-waiting-notice");
    drain = await import("@/lib/owed-notice/drain");
    consent = await import("@/lib/member-guest-consent-service");
    draftRoute = await import("@/app/api/bookings/[id]/confirm-draft/route");
    payRoute = await import("@/app/api/payments/create-payment-intent/route");
    confirmRoute = await import("@/app/api/admin/bookings/[id]/confirm-pending-guests/route");
    chargeRoute = await import("@/app/api/payments/charge-saved-method/route");
    reviewRoute = await import("@/app/api/admin/bookings/[id]/review/route");
    queueRoute = await import("@/app/api/admin/booking-reviews/route");
    paidRoute = await import("@/app/api/bookings/[id]/confirm-payment/route");
    capacity = await import("@/lib/capacity");
    removeRoute = await import("@/app/api/bookings/[id]/guests/[guestId]/route");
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
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Confirm proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
  }, 120_000);
  beforeEach(async () => {
    vi.setSystemTime(NOW);
    stripe.install();
    stripe.allowSavedCards();
    await clean();
    await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: BEDS } });
  });
  afterEach(() => {
    lockout.mode = null;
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
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([holder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      vi.unstubAllEnvs();
      role?.restore();
    }
  });

  describe("a saved draft", () => {
    it("with a gap is not confirmed: the member is told the nights and nothing is written", async () => {
      const row = await draft(GAP, { free: true });
      const before = await read(row);
      expect(await confirmDraft(row)).toMatchObject(ASKED);
      expect(await read(row)).toEqual(before);
    });

    it.each([["an adult stays every night", COVERED, false], ["the lodge allows it", GAP, true]] as const)("is confirmed as before when %s", async (_, party, off) => {
      if (off) await choose("DISABLED");
      const row = await draft(party, { free: true });
      expect(await confirmDraft(row)).toMatchObject({ http: 200, body: { status: "PAID" } });
      expect(await read(row)).toMatchObject({ status: "PAID", ...NO_REVIEW });
    });

    it("sent to an officer, free: parked with its beds, one email, and booked once approved", async () => {
      const row = await draft(GAP, { free: true });
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { status: "AWAITING_REVIEW", sentForReview: true } });
      expect(await read(row)).toMatchObject({ status: "AWAITING_REVIEW", draftExpiresAt: null, payment: null, memberReviewJustification: REASON, ...openFor(row, [SAT]) });
      await vi.waitFor(async () => expect(await officerEmails()).toBe(1));
      expect(await approve(row)).toMatchObject({ http: 200, body: { booked: true } });
      expect(await read(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", payment: { amountCents: 0, status: "SUCCEEDED" } });
    });

    it("sent to an officer, priced: parked, then payable once approved, and never asked again", async () => {
      const row = await draft(GAP);
      expect(await confirmDraft(row)).toMatchObject({ http: 400 });
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { status: "AWAITING_REVIEW" } });
      await approve(row);
      expect(await read(row)).toMatchObject({ status: "PAYMENT_PENDING", adminReviewStatus: "APPROVED" });
      expect(await pay(row)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
    });

    it("sent to an officer with the lodge full: stays a draft, holds nothing and still expires", async () => {
      await fillLodge();
      const row = await draft(GAP, { free: true });
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { status: "DRAFT", sentForReview: true } });
      expect(await read(row)).toMatchObject({ status: "DRAFT", draftExpiresAt: day("2026-07-04"), ...openFor(row, [SAT]) });
      expect(await prisma.bedAllocation.count({ where: { bookingId: row.id } })).toBe(0);
    });

    it("confirmed by an officer for the member: asked for a reason, then approved with it", async () => {
      const row = await draft(GAP, { free: true });
      expect(await confirmDraft(row, {}, "OFFICER")).toMatchObject(ASKED);
      expect(await confirmDraft(row, APPROVES, "OFFICER")).toMatchObject({ http: 200, body: { status: "PAID" } });
      expect(await read(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adminReviewNotes: REASON, adminReviewedById: OFFICER, memberReviewJustification: null });
    });

    it("a priced one an officer approves stays a draft the member can then pay", async () => {
      const row = await draft(GAP);
      expect(await confirmDraft(row, APPROVES, "OFFICER")).toMatchObject({ http: 200, body: { status: "DRAFT", nightsApproved: true } });
      expect(await read(row)).toMatchObject({ status: "DRAFT", adminReviewStatus: "APPROVED", draftExpiresAt: day("2026-07-04") });
      expect(await pay(row)).toMatchObject({ http: 200 });
    });

    it("an officer's own draft goes to another officer, as a member's does", async () => {
      const row = await draft(GAP, { free: true });
      raceSession.current = { user: { id: row.ownerId, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
      expect(await answer(await draftRoute.POST(send("POST", { adultSupervisionReason: REASON }), params(row)))).toMatchObject({ http: 200, body: { status: "AWAITING_REVIEW" } });
      expect(await reviewOf(row)).toMatchObject({ adminReviewStatus: "PENDING", adminReviewedById: null });
    });

    it("an approval is not kept when the lodge turns out to be full", async () => {
      await fillLodge();
      const row = await draft(GAP, { free: true });
      expect(await confirmDraft(row, APPROVES, "OFFICER")).toMatchObject({ http: 409, body: { error: "Not enough beds available for your dates." } });
      expect(await read(row)).toMatchObject({ status: "DRAFT", ...NO_REVIEW });
    });

    it("a member blocked by an unpaid subscription can still send the priced draft they may pay, not confirm a free one", async () => {
      lockout.mode = "HARD_BLOCK";
      const body = { adultSupervisionReason: REASON };
      const [free, priced] = [await draft(GAP, { free: true }), await draft(GAP)];
      expect(await confirmDraft(free, body)).toMatchObject({ http: 403, body: { error: expect.stringMatching(/subscription/) } });
      expect(await confirmDraft(priced, body)).toMatchObject({ http: 200, body: { status: "AWAITING_REVIEW" } });
    });

    it.each([["free", true, /Press Confirm Booking/], ["priced", false, /go on to pay/]] as const)(
      "a %s one sent once every night has an adult is neither sent nor confirmed", async (_, free, next) => {
        const row = await draft(COVERED, { free });
        const before = await read(row);
        expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_NIGHTS_COVERED", error: expect.stringMatching(next) } });
        expect(await read(row)).toEqual(before);
        expect(await prisma.owedNotice.count({ where: { subjectId: row.id } })).toBe(0);
      });

    it("an officer whose reason arrives once every night has an adult confirms, as they asked", async () => {
      const row = await draft(COVERED, { free: true });
      expect(await confirmDraft(row, APPROVES, "OFFICER")).toMatchObject({ http: 200, body: { status: "PAID" } });
      expect(await read(row)).toMatchObject({ status: "PAID", ...NO_REVIEW });
    });
  });

  describe("paying for a draft by card", () => {
    it("with a gap is refused with the nights, before credit is spent or a card payment made", async () => {
      const row = await draft(GAP);
      await prisma.booking.update({ where: { id: row.id }, data: { creditElectionCents: 1_000 } });
      await prisma.memberCredit.create({ data: { memberId: row.ownerId, amountCents: 1_000, type: "ADMIN_ADJUSTMENT", description: "Credit" } });
      expect(await pay(row)).toMatchObject(ASKED);
      expect(await read(row)).toMatchObject({ status: "DRAFT", creditElectionCents: 1_000, payment: null });
      expect(await prisma.memberCredit.count({ where: { memberId: row.ownerId } })).toBe(1);
      expect(stripe.intents.size).toBe(0);
    });

    it.each([["an adult stays every night", COVERED, false], ["the lodge allows it", GAP, true]] as const)("starts as before when %s", async (_, party, off) => {
      if (off) await choose("DISABLED");
      expect(await pay(await draft(party))).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
    });
  });

  describe("a hold that reaches the pay step, its only outsiders gone", () => {
    const payable = (party: Party) => seed(party, { status: "PENDING", nonMemberHoldUntil: null, hasNonMembers: false });

    it("with a gap is refused with the nights, sent to an officer from there, and paid once approved", async () => {
      const row = await payable(GAP);
      const before = await read(row);
      expect(await pay(row)).toMatchObject(ASKED);
      expect(await read(row)).toEqual(before);
      expect(stripe.intents.size).toBe(0);
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { status: "PENDING", sentForReview: true } });
      expect(await read(row)).toMatchObject({ status: "PENDING", memberReviewJustification: REASON, ...openFor(row, [SAT]) });
      await vi.waitFor(async () => expect(await officerEmails()).toBe(1));
      expect(await pay(row)).toMatchObject({ http: 409, body: { error: expect.not.stringMatching(/Edit the booking/) } });
      await approve(row);
      expect(await pay(row)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
    });

    /** A hold for two members and one non-member, whose owner then takes the non-member off through the real route. */
    async function lastNonMemberLeaves(party: Party): Promise<Row> {
      const row = await seed([...party, ["ADULT", [FRI]]], { status: "PENDING", nonMemberHoldUntil: day("2026-08-28") });
      const memberId = await newMember("Anna");
      await prisma.bookingGuest.updateMany({ where: { id: { in: row.guests.slice(0, 2) } }, data: { isMember: true } });
      await prisma.bookingGuest.update({ where: { id: row.guests[0]! }, data: { memberId } });
      asMember(row.ownerId);
      const left = await answer(await removeRoute.DELETE(send("DELETE", {}), { params: Promise.resolve({ id: row.id, guestId: row.guests[2]! }) }));
      expect(left.http, JSON.stringify(left.body)).toBe(200);
      return row;
    }
    const paidFor = async (row: Row) => {
      const [intent, ...others] = [...stripe.intents.values()];
      expect(others).toEqual([]);
      stripe.capture(intent!.id);
      asMember(row.ownerId);
      return answer(await paidRoute.POST(send("POST", { paymentIntentId: intent!.id }), params(row)));
    };
    const bedsTaken = async () =>
      (await capacity.checkCapacityForGuestRanges(LODGE, day(FRI), day(after(SAT)), [], undefined, prisma)).nightDetails.map(({ occupiedBeds }) => occupiedBeds);

    it("from the last non-member leaving to paid: asked, sent, approved, then charged once with its beds", async () => {
      const row = await lastNonMemberLeaves(GAP);
      const { finalPriceCents, ...held } = await read(row);
      expect(held).toMatchObject({ status: "PENDING", hasNonMembers: false, nonMemberHoldUntil: null, ...NO_REVIEW });
      expect(finalPriceCents).toBe(3 * NIGHT_CENTS);
      expect(await pay(row)).toMatchObject(ASKED);
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 200, body: { status: "PENDING", sentForReview: true } });
      expect(await approve(row)).toMatchObject({ http: 200 });
      expect(await bedsTaken()).toEqual([0, 0]);
      expect(await pay(row)).toMatchObject({ http: 200, body: { chargedAmountCents: finalPriceCents } });
      expect(await paidFor(row)).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", payment: { status: "SUCCEEDED", amountCents: finalPriceCents } });
      expect(await bedsTaken()).toEqual([2, 1]);
      expect(await prisma.paymentTransaction.count({ where: { payment: { bookingId: row.id }, status: "SUCCEEDED" } })).toBe(1);
      expect([stripe.intents.size, stripe.charges, stripe.refunds.length]).toEqual([1, 0, 0]);
    });

    it("with every night covered once the last non-member leaves, goes straight to payment", async () => {
      const row = await lastNonMemberLeaves(COVERED);
      expect(await pay(row)).toMatchObject({ http: 200, body: { chargedAmountCents: 4 * NIGHT_CENTS } });
      expect(await paidFor(row)).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ status: "PAID", ...NO_REVIEW });
    });

    it("is not handed back a card payment it started before the lodge asked", async () => {
      await choose("DISABLED");
      const row = await payable(GAP);
      expect(await pay(row)).toMatchObject({ http: 200 });
      await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
      expect(await pay(row)).toMatchObject(ASKED);
    });

    it("starts its card payment as before when an adult stays every night, and has nothing to send", async () => {
      const row = await payable(COVERED);
      expect(await confirmDraft(row, { adultSupervisionReason: REASON })).toMatchObject({ http: 409, body: { code: "ADULT_SUPERVISION_NIGHTS_COVERED" } });
      expect(await pay(row)).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });
    });

    it("cannot be sent with no reason, by an officer, or while its card is only charged later", async () => {
      const [row, later] = [await payable(GAP), await held(GAP)];
      const body = { adultSupervisionReason: REASON };
      for (const refused of [await confirmDraft(row), await confirmDraft(row, APPROVES, "OFFICER"), await confirmDraft(later, body)]) {
        expect(refused).toMatchObject({ http: 400, body: { error: "Booking is not a draft" } });
      }
      expect(await reviewOf(row)).toMatchObject(NO_REVIEW);
    });
  });

  describe("the officers' email is owed until sent", () => {
    const owe = async (row: Row) => {
      await prisma.booking.update({ where: { id: row.id }, data: { requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: "Saturday." } });
      return prisma.$transaction((tx) => owedReview.recordReviewWaitingOwed(tx, { bookingId: row.id, cause: "hold-stopped" }));
    };
    const left = (row: Row) => prisma.owedNotice.count({ where: { subjectId: row.id } });

    it("a stop between the commit and the send is made good by the sweep, once", async () => {
      const row = await held(GAP);
      await owe(row);
      vi.setSystemTime(new Date(NOW.getTime() + 31 * 60_000));
      await drain.drainOwedNotices();
      expect([await officerEmails(), await left(row)]).toEqual([1, 0]);
      await drain.drainOwedNotices();
      expect(await officerEmails()).toBe(1);
    });

    it("nobody is emailed about a booking decided in the meantime", async () => {
      const row = await held(GAP);
      const owed = await owe(row);
      await prisma.booking.update({ where: { id: row.id }, data: { adminReviewStatus: "APPROVED" } });
      await owedReview.deliverReviewWaitingNotice(owed);
      vi.setSystemTime(new Date(NOW.getTime() + 31 * 60_000));
      await drain.drainOwedNotices();
      expect([await officerEmails(), await left(row)]).toEqual([0, 0]);
    });

    it("nobody is told nothing was charged about a booking paid in the meantime, which still waits in Approvals", async () => {
      const row = await held(GAP);
      const owed = await owe(row);
      await prisma.booking.update({ where: { id: row.id }, data: { status: "PAID" } });
      await owedReview.deliverReviewWaitingNotice(owed);
      vi.setSystemTime(new Date(NOW.getTime() + 31 * 60_000));
      await drain.drainOwedNotices();
      expect([await officerEmails(), await left(row)]).toEqual([0, 0]);
      expect((await card(row)).uncoveredNights).toEqual([{ name: "Young Guest1", nights: [SAT] }]);
    });

    it("says the hold was stopped and nothing charged, names the nights and links to Approvals, to an officer who muted new bookings", async () => {
      await prisma.notificationPreference.create({ data: { memberId: OFFICER, adminNewBooking: false, adminBookingReviewRequired: true } });
      await held(GAP);
      await runJob();
      await vi.waitFor(async () => expect(await officerEmails()).toBe(1));
      const { subject, htmlBody } = await prisma.emailLog.findFirstOrThrow({ where: { templateName: "admin-booking-review-waiting" } });
      expect(subject).toBe("Booking review required: Pat Owner");
      for (const said of ["nothing was charged", "5 Sept", "usually keeps no beds", "/booking-requests?tab=approvals"]) expect(htmlBody).toContain(said);
      expect(htmlBody).not.toMatch(/New Booking|Automatic:|Young/);
    });
  });

  describe("a hold that has run out", () => {
    it("with a gap opens one review: no charge, no link, no longer hold, one email over two runs", async () => {
      const row = await held(GAP);
      const first = await runJob();
      expect(first).toMatchObject({ confirmedBookingIds: [], cancelledBookingIds: [], bumpedBookingIds: [], failedBookingIds: [] });
      const opened = await read(row);
      expect(opened).toMatchObject({ ...HELD, ...openFor(row, [SAT]), memberReviewJustification: expect.stringMatching(/^Automatic: /) });
      await vi.waitFor(async () => expect(await officerEmails()).toBe(1));
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [], failedBookingIds: [] });
      expect(await read(row)).toEqual(opened);
      expect(await officerEmails()).toBe(1);
      expect(stripe.charges).toBe(0);
      expect(await prisma.paymentLink.count({ where: { bookingId: row.id } })).toBe(0);
    });

    it("is charged on the next run once an officer approves the nights", async () => {
      const row = await held(GAP);
      await runJob();
      expect(await approve(row)).toMatchObject({ http: 200 });
      expect((await read(row)).status).toBe("PENDING");
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [row.id] });
      expect(await read(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED" });
      expect(stripe.charges).toBe(1);
    });

    it.each([["an adult stays every night", COVERED, false, true], ["the lodge allows it", GAP, true, true], ["an adult stays and it is free", COVERED, false, false]] as const)(
      "is confirmed as before when %s", async (_, party, off, priced) => {
        if (off) await choose("DISABLED");
        const row = await held(party, { free: !priced });
        expect(await runJob()).toMatchObject({ confirmedBookingIds: [row.id] });
        expect(await read(row)).toMatchObject({ status: "PAID", ...NO_REVIEW });
      });

    it("with nothing to pay waits for an officer too", async () => {
      const row = await held(GAP, { free: true });
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [] });
      expect(await read(row)).toMatchObject({ status: "PENDING", payment: null, ...openFor(row, [SAT]) });
    });

    it("a real loss of beds still ends it, with no review", async () => {
      await fillLodge();
      const row = await held(GAP);
      expect(await runJob()).toMatchObject({ bumpedBookingIds: [row.id] });
      expect(await read(row)).toMatchObject({ status: "CANCELLED", ...NO_REVIEW });
    });

    it("a hold with a gap is never cancelled for it, on this run or a later one, or when its deadline passes with the officer undecided", async () => {
      const parent = await seed([["ADULT", [FRI]]], { status: "PAID" });
      await prisma.payment.create({ data: { bookingId: parent.id, amountCents: NIGHT_CENTS, status: "SUCCEEDED", source: "INTERNET_BANKING" } });
      const byLink = await seed(CHILDREN, { ...HELD, memberId: parent.ownerId, parentBookingId: parent.id });
      const byCard = await held(GAP);
      await runJob();
      const waiting = await Promise.all([read(byLink), read(byCard)]);
      expect(waiting).toEqual([expect.objectContaining({ status: "PENDING", adminReviewStatus: "PENDING" }), expect.objectContaining({ status: "PENDING", adminReviewStatus: "PENDING" })]);
      for (const at of ["2026-08-01", "2026-09-05", "2026-09-20"]) {
        vi.setSystemTime(day(at));
        expect(await runJob()).toMatchObject({ cancelledBookingIds: [], bumpedBookingIds: [], confirmedBookingIds: [] });
        expect(await Promise.all([read(byLink), read(byCard)])).toEqual(waiting);
      }
    });

    it("the run that ends an unpaid stay at the close of its check-in day opens no review first", async () => {
      const parent = await seed([["ADULT", [FRI]]], { status: "PAID" });
      const child = await seed(CHILDREN, { ...HELD, memberId: parent.ownerId, parentBookingId: parent.id });
      vi.setSystemTime(day("2026-09-20"));
      expect(await runJob()).toMatchObject({ cancelledBookingIds: [child.id] });
      expect(await read(child)).toMatchObject({ status: "CANCELLED", ...NO_REVIEW });
    });
  });

  describe("an officer confirms a hold", () => {
    it.each([
      ["with nothing to pay", { free: true, card: false }, "PAID"],
      ["with a saved card", { card: true }, "PAID"],
      ["with money owing and no card", { card: false }, "PAYMENT_PENDING"],
    ] as const)("%s: asked for a reason first, then it goes on", async (_, options, status) => {
      const row = await held(GAP, options);
      const before = await read(row);
      expect(await officerConfirms(row)).toMatchObject(ASKED);
      expect(await read(row)).toEqual(before);
      expect(stripe.charges).toBe(0);
      expect(await officerConfirms(row, APPROVES)).toMatchObject({ http: 200, body: { status } });
      expect(await read(row)).toMatchObject({ status, adminReviewStatus: "APPROVED", adminReviewNotes: REASON, adminReviewedById: OFFICER });
      expect(await approvalsLogged(row)).toEqual([{ actorMemberId: OFFICER, details: REASON }]);
    });

    it("an approval is not kept when the lodge turns out to be full", async () => {
      await fillLodge();
      const row = await held(GAP);
      expect(await officerConfirms(row, APPROVES)).toMatchObject({ http: 409, body: { error: "CAPACITY_EXCEEDED" } });
      expect(await read(row)).toMatchObject({ status: "PENDING", ...NO_REVIEW });
      expect(await approvalsLogged(row)).toEqual([]);
    });

    it.each([
      ["a member's free draft", () => draft(GAP, { free: true }), (row: Row, body: object) => confirmDraft(row, { ...body }, "OFFICER")],
      ["a hold", () => held(GAP), (row: Row, body: object) => officerConfirms(row, { ...body })],
      ["a saved-card charge", () => held(GAP), (row: Row, body: object) => charge(row, "OFFICER", { ...body })],
    ] as const)("a reason given for other nights approves nothing, on %s: the officer is shown the nights again", async (_, make, confirm) => {
      const row = await make();
      // The adult has gone since the officer was asked, so Friday is uncovered too.
      await prisma.bookingGuest.delete({ where: { id: row.guests[0]! } });
      const before = await read(row);
      const now = { http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", error: expect.stringMatching(/have changed/), adultSupervision: { nights: [FRI, SAT] } } };
      expect(await confirm(row, APPROVES)).toMatchObject(now);
      expect(await confirm(row, { adultSupervisionReason: REASON })).toMatchObject(now);
      expect(await read(row)).toEqual(before);
      expect(stripe.charges).toBe(0);
    });

    it.each([{ free: true, card: false }, { card: true }, { card: false }])("an open review is decided first: %o", async (options) => {
      const row = await held(GAP, options);
      await runJob();
      expect(await officerConfirms(row, APPROVES)).toMatchObject({ http: 409, body: { error: expect.stringMatching(/^An officer needs to look at this booking/) } });
      expect(await read(row)).toMatchObject({ status: "PENDING", adminReviewStatus: "PENDING" });
    });
  });

  describe("charging the saved card", () => {
    it("by an officer: asked for a reason first, then charged", async () => {
      const row = await held(GAP);
      expect(await charge(row, "OFFICER")).toMatchObject(ASKED);
      expect(stripe.charges).toBe(0);
      expect(await charge(row, "OFFICER", APPROVES)).toMatchObject({ http: 200 });
      expect(await read(row)).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adminReviewNotes: REASON });
    });

    it("by an outside job: told it waits, for a new gap and for an open review, with nothing written", async () => {
      const row = await held(GAP);
      const WAITS = { http: 409, body: { code: "WAITS_FOR_OFFICER" } };
      const before = await read(row);
      expect(await charge(row, "JOB", { adultSupervisionReason: REASON })).toMatchObject(WAITS);
      expect(await read(row)).toEqual(before);
      await runJob();
      const opened = await read(row);
      expect(await charge(row, "JOB")).toMatchObject(WAITS);
      expect(await read(row)).toEqual(opened);
      expect(stripe.charges).toBe(0);
    });
  });

  describe.each(APPROVALS)("a gap an officer has approved is never opened again, %s", (_, evidence) => {
    it.each([
      ["a free draft", () => draft(GAP, { free: true }), (row: Row) => confirmDraft(row), "PAID"],
      ["a card payment for a draft", () => draft(GAP), pay, "PAYMENT_PENDING"],
      ["the hold job", () => held(GAP), async () => { await runJob(); return { http: 200 }; }, "PAID"],
      ["an officer, nothing to pay", () => held(GAP, { free: true }), officerConfirms, "PAID"],
      ["an officer, saved card", () => held(GAP), officerConfirms, "PAID"],
      ["an officer, no card", () => held(GAP, { card: false }), officerConfirms, "PAYMENT_PENDING"],
      ["an outside job's charge", () => held(GAP), (row: Row) => charge(row, "JOB"), "PAID"],
    ] as const)("%s", async (_door, make, confirm, status) => {
      const row = await make();
      await approvedBefore(row, evidence);
      const before = await reviewOf(row);
      expect(await confirm(row)).toMatchObject({ http: 200 });
      expect((await read(row)).status).toBe(status);
      expect(await reviewOf(row)).toEqual(before);
    });
  });

  describe("a split booking", () => {
    it("an adult on the paid half covers the half on hold", async () => {
      const parent = await seed([["ADULT", [FRI, SAT]]], { status: "PAID" });
      const child = await seed(CHILDREN, { ...HELD, memberId: parent.ownerId, parentBookingId: parent.id });
      await savedCard(child);
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [child.id] });
      expect(await read(child)).toMatchObject({ status: "PAID", ...NO_REVIEW });
    });

    it("stopping the held half never writes the paid one, though it has a gap of its own", async () => {
      const parent = await seed(GAP, { status: "PAID" });
      const child = await seed(CHILDREN, { ...HELD, memberId: parent.ownerId, parentBookingId: parent.id });
      await savedCard(child);
      const before = await read(parent);
      await runJob();
      expect(await read(child)).toMatchObject({ status: "PENDING", ...openFor(child, [SAT], 0) });
      expect(await read(parent)).toEqual(before);
    });
  });

  describe("an invited adult agrees", () => {
    /** A booking whose review is open because its adult has not answered. */
    async function waiting(party: Party, data: Parameters<typeof seed>[1]) {
      const row = await seed(party, data);
      const anna = await invite(row.guests[0]!);
      await prisma.booking.update({ where: { id: row.id }, data: {
        requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: "No adult.", memberReviewJustification: REASON,
        adultSupervisionEvidence: { version: 1, uncovered: [{ guestId: row.guests.at(-1)!, nights: party.at(-1)![1] }], decided: [] },
      } });
      return { row, anna };
    }

    it.each([["paid", { status: "PAID" }], ["on hold", HELD]] as const)("on a booking %s: the review clears and nothing else moves", async (_, data) => {
      const { row, anna } = await waiting(COVERED, data);
      const { status, nonMemberHoldUntil } = await read(row);
      expect(await agree(row, row.guests[0]!, anna)).toMatchObject({ outcome: "APPROVED" });
      expect(await read(row)).toMatchObject({ status, nonMemberHoldUntil, ...NO_REVIEW });
    });

    it("for some of the nights: the review stays for the rest", async () => {
      const { row, anna } = await waiting(GAP, { status: "PAID" });
      await agree(row, row.guests[0]!, anna);
      expect(await read(row)).toMatchObject({ status: "PAID", ...openFor(row, [SAT]) });
    });

    it("on a booking parked for an officer: only the officer releases it, and the card shows no night left", async () => {
      const { row, anna } = await waiting(COVERED, { status: "AWAITING_REVIEW" });
      await agree(row, row.guests[0]!, anna);
      expect(await read(row)).toMatchObject({ status: "AWAITING_REVIEW", adminReviewStatus: "PENDING" });
      expect((await card(row)).uncoveredNights).toEqual([]);
      expect(await approve(row)).toMatchObject({ http: 200 });
      expect((await read(row)).status).toBe("PAYMENT_PENDING");
    });

    it("on one half clears the other half's review", async () => {
      const parent = await seed([["ADULT", [FRI, SAT]]], { status: "PAID" });
      const anna = await invite(parent.guests[0]!);
      const child = await seed(CHILDREN, { ...HELD, memberId: parent.ownerId, parentBookingId: parent.id });
      await savedCard(child);
      await runJob();
      expect(await read(child)).toMatchObject(openFor(child, [FRI, SAT], 0));
      await agree(parent, parent.guests[0]!, anna);
      expect(await read(child)).toMatchObject({ status: "PENDING", ...NO_REVIEW });
      expect(await runJob()).toMatchObject({ confirmedBookingIds: [child.id] });
    });

    it.each(["REJECTED", "APPROVED"] as const)("leaves a review an officer has decided as it is: %s, on both halves", async (adminReviewStatus) => {
      const { row, anna } = await waiting(COVERED, { status: "PAID" });
      const child = await seed(CHILDREN, { status: "PAID", memberId: row.ownerId, parentBookingId: row.id });
      await prisma.booking.updateMany({ where: { id: { in: [row.id, child.id] } }, data: { requiresAdminReview: true, adminReviewStatus, adminReviewedById: OFFICER, adminReviewNotes: "Decided." } });
      // Stored nights on the half with the child, or an old approval would be left alone anyway.
      await prisma.booking.update({ where: { id: child.id }, data: { adultSupervisionEvidence: { version: 1, uncovered: [{ guestId: child.guests[0]!, nights: [FRI, SAT] }], decided: [] } } });
      const before = await Promise.all([reviewOf(row), reviewOf(child)]);
      await agree(row, row.guests[0]!, anna);
      expect(await Promise.all([reviewOf(row), reviewOf(child)])).toEqual(before);
    });
  });

  describe("two at once", () => {
    const removeAdult = async (row: Row, adult: string) => {
      asMember(adult);
      return answer(await removeRoute.DELETE(send("DELETE", { settlementMethod: "credit" }), { params: Promise.resolve({ id: row.id, guestId: row.guests[0]! }) }));
    };
    const memberAdult = async (row: Row) => {
      const memberId = await newMember("Anna");
      await prisma.bookingGuest.update({ where: { id: row.guests[0]! }, data: { memberId, isMember: true } });
      return memberId;
    };

    it("the child's only adult leaves a free draft just before it is confirmed: never booked unreviewed", async () => {
      const row = await draft(COVERED, { free: true });
      const adult = await memberAdult(row);
      const [left, confirmed] = await inOrder(() => removeAdult(row, adult), () => confirmDraft(row));
      expect(left.http, JSON.stringify(left.body)).toBe(200);
      expect(confirmed.http).toBeGreaterThanOrEqual(400);
      expect(await read(row)).toMatchObject({ payment: null, adminReviewStatus: "PENDING" });
    });

    it("the adult's nights go off the row just before it is confirmed: judged on the party under the locks", async () => {
      const row = await draft(COVERED, { free: true });
      const shorten = () => prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        await tx.bookingGuestNight.deleteMany({ where: { bookingGuestId: row.guests[0]!, stayDate: day(SAT) } });
        await tx.bookingGuest.update({ where: { id: row.guests[0]! }, data: { stayEnd: day(SAT) } });
      });
      const [, confirmed] = await inOrder(shorten, () => confirmDraft(row));
      expect(confirmed).toMatchObject(ASKED);
      expect(await read(row)).toMatchObject({ status: "DRAFT", payment: null });
    });

    it("the hold job and the invited adult's yes, in either order, end with no review and one charge", async () => {
      for (const order of ["yes first", "job first"]) {
        const row = await held(COVERED);
        const anna = await invite(row.guests[0]!);
        const yes = () => agree(row, row.guests[0]!, anna);
        await (order === "yes first" ? inOrder(yes, runJob) : inOrder(runJob, yes));
        expect(await read(row), order).toMatchObject({ status: order === "yes first" ? "PAID" : "PENDING", ...NO_REVIEW });
        await runJob();
        expect((await read(row)).status, order).toBe("PAID");
      }
      expect(stripe.charges).toBe(2);
    });

    it("the hold job and an officer's approval, in either order, charge once and keep the approval", async () => {
      for (const order of ["approval first", "job first"]) {
        const row = await held(GAP);
        await runJob();
        const { key } = await card(row);
        const decide = () => approve(row, key);
        await (order === "approval first" ? inOrder(decide, runJob) : inOrder(runJob, decide));
        await runJob();
        expect(await read(row), order).toMatchObject({ status: "PAID", adminReviewStatus: "APPROVED", adminReviewedById: OFFICER });
      }
      expect(stripe.charges).toBe(2);
    });

    it("a yes that lands just before an officer's approval makes their card out of date", async () => {
      const row = await seed(GAP, { status: "PAID" });
      const anna = await invite(row.guests[0]!);
      await prisma.booking.update({ where: { id: row.id }, data: {
        requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewReason: "No adult.",
        adultSupervisionEvidence: { version: 1, uncovered: [{ guestId: row.guests[1]!, nights: [FRI, SAT] }], decided: [] },
      } });
      const { key } = await card(row);
      const [, decided] = await inOrder(() => agree(row, row.guests[0]!, anna), () => approve(row, key));
      expect(decided).toMatchObject({ http: 409, body: { error: expect.stringMatching(/^The nights on this review have changed/) } });
      expect(await read(row)).toMatchObject(openFor(row, [SAT]));
    });
  });
});
