/**
 * ALP-1436 (`INV-HOST-061`): an officer approves a public request or a school request
 * with a child's night and no adult. Through the real approve and correct doors against
 * real PostgreSQL.
 *
 * What only a database can show: that a question leaves no booking, payment, link or
 * contact behind, and the request and its held beds as they were; that an approval
 * commits with its reason; and two writers meeting on one request.
 *
 * Only the session, Stripe, the delivery policy and the mail transport are doubles.
 * Runs only against the guarded, disposable realdb database.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type AgeTier, type Prisma, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { requireCalendarDate } from "@/lib/club-time";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, untilBlockedBy } from "./support/race-lock-waits";
import { raceSession } from "./support/race-session-double";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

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
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1436 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "cnr1436";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const [FRI, SAT, SUN] = ["2026-09-04", "2026-09-05", "2026-09-06"] as const;
const PRICE_CENTS = 30_000;
const FINE = "I rang their aunt, who has the next room.";
type Guest = { firstName: string; lastName: string; ageTier: AgeTier };
const KID: Guest = { firstName: "Mia", lastName: "Reid", ageTier: "CHILD" };
const SIB: Guest = { firstName: "Ben", lastName: "Reid", ageTier: "YOUTH" };
const DAD: Guest = { firstName: "Tom", lastName: "Reid", ageTier: "ADULT" };
/** Linked to a member whose own age is not the one typed. */
const LIN = { firstName: "Lin", lastName: "Ked" };
const shown = (...names: string[]) => names.map((name) => ({ name, nights: [FRI, SAT] }));
const reasonFor = (...names: string[]) => ({ adultSupervisionReason: FINE, adultSupervisionShown: shown(...names) });
const asks = (...names: string[]) => ({
  http: 409, body: { code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: [FRI, SAT], children: shown(...names) } },
});

let prisma: PrismaClient;
let holder: PrismaClient;
let observer: PrismaClient;
let quotes: typeof import("@/lib/booking-request-quotes");
let batches: typeof import("@/lib/booking-batch-modification-service");
let cards: typeof import("@/lib/adult-supervision-card");
let cron: typeof import("@/lib/cron-confirm-pending");
let approveRoute: typeof import("@/app/api/admin/booking-requests/[id]/approve/route");
let correctRoute: typeof import("@/app/api/admin/booking-requests/[id]/correct/route");
let payRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;
const stripe = inMemoryStripe(PREFIX);

async function clean(): Promise<void> {
  const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true, memberId: true, organisationId: true } });
  const ids = bookings.map(({ id }) => id);
  const bookingId = { in: ids };
  const named = await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const people = [...named.map(({ id }) => id), ...bookings.flatMap(({ memberId }) => memberId ?? [])].filter((id) => id !== OFFICER);
  const memberId = { in: people };
  const payments = (await prisma.payment.findMany({ where: { bookingId }, select: { id: true } })).map(({ id }) => id);
  await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: [...ids, ...payments] } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { targetId: { startsWith: PREFIX } }, { memberId: { in: [...people, OFFICER] } }, { actorMemberId: { in: [...people, OFFICER] } }, { subjectMemberId: memberId }] } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: bookingId } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.bookingModification.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId: { in: payments } } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.hutLeaderAssignment.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.organisation.deleteMany({ where: { id: { in: bookings.flatMap(({ organisationId }) => organisationId ?? []) } } });
  await prisma.member.deleteMany({ where: { id: memberId } });
  await prisma.adultMemberHostingPolicy.deleteMany({ where: { OR: [{ lodgeId: LODGE }, { lodgeId: null }] } });
}

const send = (body: unknown) =>
  new NextRequest("http://localhost/api", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const answer = async (response: Response) => ({ http: response.status, body: (await response.json()) as Record<string, any> });
const choose = (supervisionMode: "DISABLED" | "ADMIN_REVIEW_REQUIRED") =>
  prisma.adultMemberHostingPolicy.create({ data: { scopeKey: "club-wide", mode: "DISABLED", capacityMode: "NO_HOLD", supervisionMode } });

type Links = Array<{ guestIndex: number; memberId: string }>;
/** A member of the age given, linked by the officer to the request's first guest. */
async function linkedTo(ageTier: AgeTier): Promise<Links> {
  const { id } = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Lin", lastName: "Ked", ageTier, role: Role.USER, canLogin: false,
  } });
  return [{ guestIndex: 0, memberId: id }];
}

/** A priced request for Friday and Saturday night, holding no beds. */
async function request(guests: Guest[], links: Links = [], over: Partial<Prisma.BookingRequestUncheckedCreateInput> = {}): Promise<string> {
  const id = `${PREFIX}${randomUUID()}`;
  await prisma.bookingRequest.create({ data: {
    id, type: "GENERAL", status: "PRICED", lodgeId: LODGE, version: 1, contactFirstName: "Request", contactLastName: "Proof",
    contactEmail: `${id}@example.invalid`, checkIn: day(FRI), checkOut: day(SUN), priceCents: PRICE_CENTS, pricedByMemberId: OFFICER, guests, linkedGuestMembers: links, ...over,
  } });
  return id;
}
/** The same, quoted and accepted by the requester, which holds its beds. */
async function heldRequest(guests: Guest[], links: Links = []): Promise<string> {
  const id = await request(guests, [], { status: "VERIFIED", priceCents: null, pricedByMemberId: null });
  await quotes.createBookingRequestQuote({ requestId: id, adminMemberId: OFFICER, quote: { pricingMode: "OVERALL_TOTAL", options: [{ label: "Quoted", totalCents: PRICE_CENTS }], linkedGuestMembers: links } as never });
  await quotes.sendBookingRequestQuote({ requestId: id, adminMemberId: OFFICER } as never);
  const token = await vi.waitFor(() => {
    const found = /\/respond\/([A-Za-z0-9_-]{20,})/.exec(JSON.stringify(sendMail.mock.calls));
    if (!found) throw new Error("no quote emailed yet");
    return found[1]!;
  }, { timeout: 15_000 });
  await quotes.respondToBookingRequestQuote({ token, action: "ACCEPT" });
  sendMail.mockClear();
  return id;
}
const approve = async (id: string, body: object = {}) => answer(await approveRoute.POST(send(body), { params: Promise.resolve({ id }) }));
const correct = async (id: string, guests: Guest[]) =>
  answer(await correctRoute.POST(send({
    expectedVersion: 1, reason: "They rang to change who is coming.", checkIn: FRI, checkOut: SUN,
    contactFirstName: "Request", contactLastName: "Proof", contactEmail: `${id}@example.invalid`, guests,
  }), { params: Promise.resolve({ id }) }));
const read = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id }, include: { payment: true, paymentLinks: true, guests: { orderBy: { firstName: "asc" } } } });
const stored = (id: string) => prisma.bookingRequest.findUniqueOrThrow({ where: { id } });
const approvalsLogged = (bookingId: string) =>
  prisma.auditLog.findMany({ where: { targetId: bookingId, action: "booking.review.approve" }, select: { actorMemberId: true, details: true } });
/** Everything an approval could leave behind at this lodge. */
const everything = async () => ({
  bookings: await prisma.booking.count({ where: { lodgeId: LODGE } }),
  payments: await prisma.payment.count({ where: { booking: { lodgeId: LODGE } } }),
  links: await prisma.paymentLink.count({ where: { booking: { lodgeId: LODGE } } }),
  contacts: await prisma.member.count({ where: { email: { startsWith: PREFIX } } }),
  approvals: await prisma.auditLog.count({ where: { action: "booking.review.approve", memberId: OFFICER } }),
  mail: sendMail.mock.calls.length,
});
const NO_REVIEW = { requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null };
const APPROVED = { requiresAdminReview: true, adminReviewStatus: "APPROVED", adminReviewNotes: FINE, adminReviewedById: OFFICER };

/** Two writers in a fixed order: a third connection holds the global key both need, and lets them go. */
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

(RUN ? describe : describe.skip)("ALP-1436 approving a request with a child's night and no adult, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1436 requests with no adult");
    process.env.DATABASE_URL = RACE_DB_URL;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    quotes = await import("@/lib/booking-request-quotes");
    cron = await import("@/lib/cron-confirm-pending");
    batches = await import("@/lib/booking-batch-modification-service");
    cards = await import("@/lib/adult-supervision-card");
    approveRoute = await import("@/app/api/admin/booking-requests/[id]/approve/route");
    correctRoute = await import("@/app/api/admin/booking-requests/[id]/correct/route");
    payRoute = await import("@/app/api/pay/[token]/payment-intent/route");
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
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Request", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Request proof", slug: LODGE }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 20 }, update: { capacity: 20 } });
  }, 120_000);
  beforeEach(async () => {
    sendMail.mockReset().mockResolvedValue({ messageId: `${PREFIX}-message` });
    stripe.install();
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    await clean();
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
      await prisma.member.deleteMany({ where: { id: OFFICER } });
      await Promise.all([holder?.$disconnect(), observer?.$disconnect()]);
    } finally {
      role?.restore();
    }
  });

  describe.each([["a request with no beds held", request], ["a request whose quote held its beds", heldRequest]] as const)("%s", (_kind, make) => {
    it("is asked about and left exactly as it was, then approved with the reason", async () => {
      const id = await make([KID, SIB]);
      const [before, requestBefore] = [await everything(), await stored(id)];
      const heldBefore = requestBefore.heldBookingId && (await read(requestBefore.heldBookingId));
      for (const [body, asked] of [[{}, "Give a reason"], [reasonFor("Mia Reid"), "have changed"], [{ adultSupervisionReason: FINE }, "have changed"]] as const) {
        expect(await approve(id, body)).toMatchObject({ ...asks("Mia Reid", "Ben Reid"), body: { error: expect.stringContaining(asked) } });
      }
      expect(await everything()).toEqual(before);
      expect(await stored(id)).toEqual(requestBefore);
      if (heldBefore) expect(await read(heldBefore.id)).toEqual(heldBefore);

      const reply = await approve(id, reasonFor("Mia Reid", "Ben Reid"));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200, body: { type: "GENERAL", priceCents: PRICE_CENTS } });
      const booking = await read(reply.body.bookingId);
      expect(booking).toMatchObject({ status: "PENDING", ...APPROVED, payment: { amountCents: PRICE_CENTS, status: "PENDING" }, paymentLinks: [{ revokedAt: null }] });
      const decided = (booking.adultSupervisionEvidence as { decided: Array<{ nights: string[] }> }).decided;
      expect(decided.map(({ nights }) => nights)).toEqual([[FRI, SAT], [FRI, SAT]]);
      expect(await approvalsLogged(booking.id)).toEqual([{ actorMemberId: OFFICER, details: FINE }]);
      if (requestBefore.heldBookingId) expect(booking.id).toBe(requestBefore.heldBookingId);
    });

    it.each([["an adult is staying too", [DAD, KID], false], ["the lodge allows it", [KID], true]] as const)("is approved with no question when %s", async (_why, guests, allowed) => {
      if (allowed) await choose("DISABLED");
      const reply = await approve(await make([...guests]), reasonFor("Mia Reid"));
      expect(reply).toMatchObject({ http: 200 });
      expect(await read(reply.body.bookingId)).toMatchObject({ status: "PENDING", ...NO_REVIEW, paymentLinks: [{ revokedAt: null }] });
      expect(await approvalsLogged(reply.body.bookingId)).toEqual([]);
    });
  });

  describe.each([["a request with no beds held", request], ["a request whose quote held its beds", heldRequest]] as const)("a guest linked to a member, on %s", (_kind, make) => {
    /** The hold job at its deadline, and an officer correcting a name: both judge the saved booking again. */
    async function expectStillAfterJudgedAgain(bookingId: string, review: object) {
      await prisma.booking.update({ where: { id: bookingId }, data: { nonMemberHoldUntil: day("2026-06-30") } });
      await cron.confirmPendingBookings();
      // Looked at between the two: the edit would clear a review the job had wrongly opened.
      const afterTheJob = await read(bookingId);
      expect(afterTheJob).toMatchObject({ status: "PENDING", ...review });
      const kid = afterTheJob.guests.find(({ firstName }) => firstName === "Mia")!;
      await batches.modifyBookingBatch({
        bookingId, actor: { id: OFFICER, role: Role.ADMIN }, input: { guestUpdates: [{ guestId: kid.id, firstName: "Maia", lastName: "Reid" }] },
        ipAddress: "127.0.0.1", todayAtClub: requireCalendarDate("2026-07-01"), format: CLUB_FORMAT_TEST,
      });
      expect(await read(bookingId)).toMatchObject({ status: "PENDING", ...review });
    }

    it("who is a young member typed as an adult is asked about, and the approval stands afterwards", async () => {
      const id = await make([{ ...LIN, ageTier: "ADULT" }, KID], await linkedTo("YOUTH"));
      expect(await approve(id)).toMatchObject(asks("Lin Ked", "Mia Reid"));
      const reply = await approve(id, reasonFor("Lin Ked", "Mia Reid"));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200, body: { priceCents: PRICE_CENTS } });
      // The age on the row, and the price, are the request's own: only the rule reads the member's.
      expect(await read(reply.body.bookingId)).toMatchObject({
        ...APPROVED, finalPriceCents: PRICE_CENTS, guests: [{ firstName: "Lin", ageTier: "ADULT", priceCents: PRICE_CENTS / 2 }, { firstName: "Mia", priceCents: PRICE_CENTS / 2 }],
      });
      await expectStillAfterJudgedAgain(reply.body.bookingId, APPROVED);
    });

    it("who is an adult member typed as a child is the adult, and no review opens afterwards", async () => {
      const reply = await approve(await make([{ ...LIN, ageTier: "CHILD" }, KID], await linkedTo("ADULT")));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200 });
      expect(await read(reply.body.bookingId)).toMatchObject({ ...NO_REVIEW, guests: [{ firstName: "Lin", ageTier: "CHILD" }, {}] });
      await expectStillAfterJudgedAgain(reply.body.bookingId, NO_REVIEW);
    });

    it("is not asked about where the lodge allows it", async () => {
      await choose("DISABLED");
      const reply = await approve(await make([{ ...LIN, ageTier: "ADULT" }, KID], await linkedTo("YOUTH")));
      expect(reply).toMatchObject({ http: 200 });
      expect(await read(reply.body.bookingId)).toMatchObject(NO_REVIEW);
    });
  });

  it("the payment link of an approved one takes a card, and the hold job accepts the approval at its deadline", async () => {
    const { body } = await approve(await request([KID]), reasonFor("Mia Reid"));
    const token = await vi.waitFor(() => {
      const found = /\/pay\/([A-Za-z0-9_-]{20,})/.exec(JSON.stringify(sendMail.mock.calls));
      if (!found) throw new Error("no payment link emailed yet");
      return found[1]!;
    }, { timeout: 15_000 });
    expect(await answer(await payRoute.POST(send({}), { params: Promise.resolve({ token }) }))).toMatchObject({ http: 200, body: { clientSecret: expect.any(String) } });

    await prisma.booking.update({ where: { id: body.bookingId }, data: { nonMemberHoldUntil: day("2026-06-30") } });
    await cron.confirmPendingBookings();
    const after = await read(body.bookingId);
    // Nothing is asked again: the officer's approval stands, and the booking keeps its beds.
    expect(after).toMatchObject({ status: "PENDING", ...APPROVED });
    expect(after.nonMemberHoldUntil!.getTime()).toBeGreaterThan(day("2026-06-30").getTime());
    expect(await prisma.emailLog.count({ where: { templateName: "admin-booking-review-waiting", to: `${OFFICER}@example.invalid` } })).toBe(0);
  });

  it("a request approved before the upgrade is not judged when it is approved again", async () => {
    await choose("DISABLED");
    const id = await request([KID]);
    const first = await approve(id);
    await prisma.adultMemberHostingPolicy.deleteMany({ where: { scopeKey: "club-wide" } });
    await prisma.bookingRequest.update({ where: { id }, data: { status: "PRICED" } });
    const before = await read(first.body.bookingId);
    expect(await approve(id)).toMatchObject({ http: 200, body: { bookingId: first.body.bookingId } });
    expect(await read(first.body.bookingId)).toEqual(before);
  });

  describe("a school request", () => {
    const school = (guests: Guest[], links: Links = []) =>
      request(guests, links, { type: "SCHOOL", schoolName: `${PREFIX} School ${randomUUID()}`, teachers: [{ firstName: "Tess", lastName: "Teacher", email: null }] });

    it("whose saved party was edited by hand goes through, and its review opens by itself", async () => {
      // A reason sent by an AI app is not part of a school approval, and is not recorded.
      const reply = await approve(await school([KID]), reasonFor("Mia Reid"));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200, body: { type: "SCHOOL", adultSupervisionReviewNights: [FRI, SAT] } });
      const booking = await read(reply.body.bookingId);
      expect(booking).toMatchObject({
        status: "CONFIRMED", requiresAdminReview: true, adminReviewStatus: "PENDING", adminReviewNotes: null,
        memberReviewJustification: expect.stringMatching(/^Automatic: this school request/), payment: { amountCents: PRICE_CENTS },
        adultSupervisionEvidence: { uncovered: [{ guestId: booking.guests[0]!.id, nights: [FRI, SAT] }] },
      });
      expect(await approvalsLogged(booking.id)).toEqual([]);
    });

    it.each([["officer approval", false], ["allowed", true]] as const)("whose teacher is linked to a young member is judged by that member, with the lodge set to %s", async (_choice, allowed) => {
      if (allowed) await choose("DISABLED");
      const reply = await approve(await school([{ ...LIN, ageTier: "ADULT" }, KID], await linkedTo("YOUTH")));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200, body: { adultSupervisionReviewNights: allowed ? [] : [FRI, SAT] } });
      const { bookingId } = reply.body;
      expect(await read(bookingId)).toMatchObject({ status: "CONFIRMED", ...(allowed ? NO_REVIEW : { requiresAdminReview: true, adminReviewStatus: "PENDING" }) });
      if (allowed) return;
      // The review's own card reads the saved booking again, and lists the same people.
      const card = (await cards.loadSupervisionReviewCards(prisma, [bookingId])).get(bookingId)!;
      expect(card.uncoveredNights).toEqual(shown("Lin Ked", "Mia Reid"));
    });

    it("whose only adult is typed as a child but linked to an adult member opens nothing", async () => {
      const reply = await approve(await school([{ ...LIN, ageTier: "CHILD" }, KID], await linkedTo("ADULT")));
      expect(reply, JSON.stringify(reply.body)).toMatchObject({ http: 200, body: { adultSupervisionReviewNights: [] } });
      expect(await read(reply.body.bookingId)).toMatchObject({ status: "CONFIRMED", ...NO_REVIEW });
    });

    it("with its teacher opens nothing", async () => {
      const reply = await approve(await school([{ firstName: "Tess", lastName: "Teacher", ageTier: "ADULT" }, KID]));
      expect(reply).toMatchObject({ http: 200, body: { adultSupervisionReviewNights: [] } });
      expect(await read(reply.body.bookingId)).toMatchObject({ status: "CONFIRMED", ...NO_REVIEW });
    });
  });

  describe("two writers on one request", () => {
    it("two officers approving together make one booking, with one payment, link and recorded reason", async () => {
      const id = await request([KID]);
      const replies = await inOrder(() => approve(id, reasonFor("Mia Reid")), () => approve(id, reasonFor("Mia Reid")));
      expect(replies[0]).toMatchObject({ http: 200 });
      expect([200, 409]).toContain(replies[1].http);
      expect(await everything()).toMatchObject({ bookings: 1, payments: 1, links: 1, approvals: 1 });
    });

    it("a correction that lands first refuses an approval given for the old party, and nothing is booked", async () => {
      const id = await request([DAD, KID]);
      const [corrected, approval] = await inOrder(() => correct(id, [KID]), () => approve(id));
      expect(corrected, JSON.stringify(corrected.body)).toMatchObject({ http: 200 });
      expect(approval).toMatchObject({ http: 409 });
      expect(await everything()).toMatchObject({ bookings: 0, payments: 0, links: 0, approvals: 0 });
    });

    it("an approval that lands first keeps the party it was given for, and the correction is refused", async () => {
      const id = await request([KID]);
      const [approval, corrected] = await inOrder(() => approve(id, reasonFor("Mia Reid")), () => correct(id, [KID, SIB]));
      expect(approval).toMatchObject({ http: 200 });
      expect(corrected).toMatchObject({ http: 409 });
      expect((await read(approval.body.bookingId)).guests.map(({ firstName }) => firstName)).toEqual(["Mia"]);
    });

    it("an approval that only asked leaves the request free to be corrected", async () => {
      const id = await request([KID]);
      const [approval, corrected] = await inOrder(() => approve(id), () => correct(id, [DAD, KID]));
      expect(approval).toMatchObject(asks("Mia Reid"));
      expect(corrected, JSON.stringify(corrected.body)).toMatchObject({ http: 200 });
      expect(await everything()).toMatchObject({ bookings: 0, payments: 0, links: 0, approvals: 0 });
    });
  });
});
