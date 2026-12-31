/**
 * ALP-1374 (`INV-ADDPAY-008`): a request approved on beds it already holds,
 * though another party was let in over capacity, or given the whole lodge, after
 * those beds were held. A party that does not grow goes through; one that needs
 * more beds has to find room for them. Against real PostgreSQL.
 *
 * What only a database can show: which bookings hold a bed is a database filter,
 * and both counts behind the answer are queries over everyone's nights.
 *
 * The doors are real: the quote, the requester's answer, the officer's Hold
 * capacity, the whole-lodge hold, approval and the payment link. Only Stripe, the
 * session, the delivery policy (a harness is never the club's live site) and the
 * mail transport are doubles. Runs only against the guarded, disposable realdb
 * database, with this suite's own lodge of four beds.
 */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { releaseBookingFinancialHistoryForTeardown } from "./support/booking-financial-history-teardown";
import { inMemoryStripe } from "./support/in-memory-stripe";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";
import { resetStripeRaceHooks } from "./support/stripe-race-double";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));

// A page cache only a running server has.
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
  getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1374 fake transport" })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "ha1374";
const OFFICER = `${PREFIX}officer`;
const LODGE = `${PREFIX}lodge`;
const BEDS = 4;
const QUOTED_CENTS = 30_000;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const CHECK_IN = day("2026-09-01");
const CHECK_OUT = day("2026-09-04");
const NIGHTS = ["2026-09-01", "2026-09-02", "2026-09-03"];

let prisma: PrismaClient;
let quotes: typeof import("@/lib/booking-request-quotes");
let requests: typeof import("@/lib/booking-request");
let approveRoute: typeof import("@/app/api/admin/booking-requests/[id]/approve/route");
let holdRoute: typeof import("@/app/api/admin/bookings/[id]/capacity-hold/route");
let wholeLodgeRoute: typeof import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
let linkRoute: typeof import("@/app/api/pay/[token]/payment-intent/route");
let role: SuiteEnvironmentRoleDeclaration | undefined;

const stripe = inMemoryStripe(PREFIX);

async function clean(): Promise<void> {
  const bookings = await prisma.booking.findMany({ where: { lodgeId: LODGE }, select: { id: true, memberId: true, organisationId: true } });
  const ids = bookings.map((row) => row.id);
  const bookingId = { in: ids };
  const roster = await prisma.hutLeaderAssignment.findMany({ where: { lodgeId: LODGE }, select: { memberId: true } });
  const named = await prisma.member.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const people = [...named.map((row) => row.id), ...roster.map((row) => row.memberId), ...bookings.flatMap((row) => row.memberId ?? [])].filter((id) => id !== OFFICER);
  const memberId = { in: people };
  const payments = await prisma.payment.findMany({ where: { bookingId }, select: { id: true } });
  const paymentId = { in: payments.map((row) => row.id) };
  const localId = { in: [...ids, ...payments.map((row) => row.id)] };
  await prisma.xeroSyncOperation.deleteMany({ where: { localId } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ targetId: bookingId }, { targetId: { startsWith: PREFIX } }, { memberId: { in: [...people, OFFICER] } }, { actorMemberId: { in: [...people, OFFICER] } }, { subjectMemberId: memberId }] } });
  await prisma.emailLog.deleteMany({ where: { OR: [{ bookingId }, { to: { startsWith: PREFIX } }] } });
  await prisma.paymentLink.deleteMany({ where: { bookingId } });
  await releaseBookingFinancialHistoryForTeardown(prisma, ids);
  await prisma.paymentRecoveryOperation.deleteMany({ where: { bookingId } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId } });
  await prisma.hostingCoverageIncident.deleteMany({ where: { bookingId } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId } });
  await prisma.payment.updateMany({ where: { bookingId }, data: { settledByTransactionId: null } });
  await prisma.paymentTransaction.deleteMany({ where: { paymentId } });
  await prisma.payment.deleteMany({ where: { bookingId } });
  await prisma.hutLeaderAssignment.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId } });
  await prisma.bookingRequest.deleteMany({ where: { lodgeId: LODGE } });
  await prisma.booking.deleteMany({ where: { id: bookingId } });
  await prisma.organisation.deleteMany({ where: { id: { in: bookings.flatMap((row) => row.organisationId ?? []) } } });
  await prisma.member.deleteMany({ where: { id: memberId } });
}

/** An address of its own per request: the rate limiter counts across runs on one database. */
const send = (body: unknown) =>
  new NextRequest("http://localhost/api", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function member(): Promise<string> {
  const created = await prisma.member.create({ data: {
    email: `${PREFIX}${randomUUID()}@example.invalid`, passwordHash: "not-a-password", firstName: "Other", lastName: "Member", ageTier: "ADULT", role: Role.USER, canLogin: true,
  } });
  return created.id;
}

/** Another party, let in by the officer's own Hold capacity, over capacity if need be. */
async function letIn(guests: number, nights = NIGHTS): Promise<string> {
  const from = day(nights[0]!);
  const to = new Date(day(nights.at(-1)!).getTime() + 86_400_000);
  const booking = await prisma.booking.create({ data: {
    memberId: await member(), lodgeId: LODGE, checkIn: from, checkOut: to, status: "PAYMENT_PENDING", hasNonMembers: true, totalPriceCents: 100 * guests, finalPriceCents: 100 * guests,
    guests: { create: Array.from({ length: guests }, (_, index) => ({
      firstName: "Grown", lastName: `Guest${index}`, ageTier: "ADULT" as const, isMember: false, stayStart: from, stayEnd: to, priceCents: 100,
      nights: { create: nights.map((night) => ({ stayDate: day(night), priceCents: 1, priceSource: "SOLD" as const })) },
    })) },
  } });
  const answer = await holdRoute.POST(send({ allowOverbook: true }), params(booking.id));
  expect(answer.status, JSON.stringify(await answer.json())).toBe(200);
  return booking.id;
}
/** The officer gives that party the whole lodge. */
async function giveWholeLodge(bookingId: string): Promise<void> {
  const answer = await wholeLodgeRoute.POST(send({ hold: true }), params(bookingId));
  expect(answer.status, JSON.stringify(await answer.json())).toBe(200);
}

type RequestType = "GENERAL" | "SCHOOL";
/** Two adults, or one teacher and `children`. */
async function request(type: RequestType, children = 1): Promise<string> {
  const id = `${PREFIX}${randomUUID()}`;
  const school = type === "SCHOOL";
  const guests = school
    ? [{ firstName: "Tess", lastName: "Teacher", ageTier: "ADULT" }, ...Array.from({ length: children }, (_, index) => ({ firstName: "Child", lastName: String(index + 1), ageTier: "CHILD" }))]
    : [{ firstName: "Jon", lastName: "One", ageTier: "ADULT" }, { firstName: "Ann", lastName: "Two", ageTier: "ADULT" }];
  await prisma.bookingRequest.create({ data: {
    id, type, status: "VERIFIED", lodgeId: LODGE, version: 1, contactFirstName: "Request", contactLastName: "Proof", contactEmail: `${id}@example.invalid`,
    checkIn: CHECK_IN, checkOut: CHECK_OUT, guests,
    ...(school ? { schoolName: `School ${id}`, teachers: [{ firstName: "Tess", lastName: "Teacher", email: null }] } : {}),
  } });
  return id;
}

/** The link in the last email of its kind: `/booking-requests/respond/…` or `/pay/…`. */
async function emailedToken(path: "respond" | "pay"): Promise<string> {
  return vi.waitFor(() => {
    const found = new RegExp(`/${path}/([A-Za-z0-9_-]{20,})`).exec(JSON.stringify(sendMail.mock.calls));
    if (!found) throw new Error(`no /${path}/ link emailed yet`);
    return found[1]!;
  });
}
/** Save a quote and send it, which holds the beds; the requester's link token. */
async function quoteAndSend(id: string, linkedGuestMembers: Array<{ guestIndex: number; memberId: string }> = []): Promise<string> {
  const { type } = await prisma.bookingRequest.findUniqueOrThrow({ where: { id } });
  await quotes.createBookingRequestQuote({ requestId: id, adminMemberId: OFFICER, quote: {
    pricingMode: "OVERALL_TOTAL", options: [{ label: "Quoted", totalCents: QUOTED_CENTS, ...(type === "SCHOOL" ? { cateringOption: "CATERED" } : {}) }], linkedGuestMembers,
  } as never });
  sendMail.mockClear();
  await quotes.sendBookingRequestQuote({ requestId: id, adminMemberId: OFFICER } as never);
  return emailedToken("respond");
}
const accept = (token: string) => quotes.respondToBookingRequestQuote({ token, action: "ACCEPT" });

/** What the officer's Approve answers, and where the request and its booking end. */
async function approve(id: string, body = {}) {
  const response = await approveRoute.POST(send(body), params(id));
  const json = (await response.json()) as Record<string, unknown>;
  const after = await prisma.bookingRequest.findUniqueOrThrow({ where: { id }, include: {
    heldBooking: { include: { guests: true } }, convertedBooking: { include: { guests: true } },
  } });
  const booking = after.convertedBooking ?? after.heldBooking;
  return { http: response.status, error: json.error, fullNights: json.fullNights, request: after.status, booking: booking?.status, guests: booking?.guests.length };
}
/** Refused, with the request and its held party exactly as they were. */
const refused = (guests: number, request: "ACCEPTED" | "PRICED", fullNights = NIGHTS) => ({
  http: 409, error: "The lodge is at capacity for one or more of the requested nights", fullNights, request, booking: "AWAITING_REVIEW", guests,
});
const approved = (type: RequestType, guests: number) => ({
  http: 200, error: undefined, fullNights: undefined, request: "CONVERTED", booking: type === "SCHOOL" ? "CONFIRMED" : "PENDING", guests,
});

(RUN ? describe : describe.skip)("ALP-1374 a request approved on beds it already holds, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "ALP-1374 held request approval");
    process.env.DATABASE_URL = RACE_DB_URL;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    quotes = await import("@/lib/booking-request-quotes");
    requests = await import("@/lib/booking-request");
    approveRoute = await import("@/app/api/admin/booking-requests/[id]/approve/route");
    holdRoute = await import("@/app/api/admin/bookings/[id]/capacity-hold/route");
    wholeLodgeRoute = await import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
    linkRoute = await import("@/app/api/pay/[token]/payment-intent/route");
    await prisma.member.upsert({ where: { id: OFFICER }, create: {
      id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "not-a-password", firstName: "Capacity", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true,
    }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: "Held request proof", slug: LODGE }, update: { active: true } });
    await clean();
  }, 120_000);

  beforeEach(async () => {
    sendMail.mockReset().mockResolvedValue({ messageId: `${PREFIX}-message` });
    stripe.install();
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: BEDS }, update: { capacity: BEDS } });
  });

  afterEach(async () => {
    resetStripeRaceHooks();
    raceSession.current = null;
    await clean();
  });

  afterAll(async () => {
    try {
      if (!prisma) return;
      await prisma.lodgeSettings.deleteMany({ where: { id: LODGE } });
      await prisma.lodge.deleteMany({ where: { id: LODGE } });
      await prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER } });
      await prisma.member.deleteMany({ where: { id: OFFICER } });
    } finally {
      role?.restore();
    }
  });

  describe.each<RequestType>(["GENERAL", "SCHOOL"])("%s, the same party as was quoted", (type) => {
    it("is approved when nobody else was overbooked", async () => {
      const id = await request(type);
      await accept(await quoteAndSend(id));
      expect(await approve(id)).toEqual(approved(type, 2));
    });

    it("is approved though four others were overbooked after the quote was sent", async () => {
      const id = await request(type);
      const token = await quoteAndSend(id);
      await letIn(4);
      await accept(token);
      expect(await approve(id)).toEqual(approved(type, 2));
    });

    it("is approved though another party was given the whole lodge after the quote was sent", async () => {
      const id = await request(type);
      const token = await quoteAndSend(id);
      await giveWholeLodge(await letIn(2));
      await accept(token);
      expect(await approve(id)).toEqual(approved(type, 2));
    });

    it("is approved though the lodge's own bed count was cut to one", async () => {
      const id = await request(type);
      await accept(await quoteAndSend(id));
      await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 1 } });
      expect(await approve(id)).toEqual(approved(type, 2));
    });

    it("is refused on a full lodge when no beds were ever held for it", async () => {
      const id = await request(type);
      await requests.priceBookingRequest({ requestId: id, adminMemberId: OFFICER, priceCents: QUOTED_CENTS });
      await letIn(4);
      expect(await approve(id)).toMatchObject({ http: 409, fullNights: NIGHTS, request: "PRICED", booking: undefined });
    });
  });

  it("GENERAL: once approved on the overbooked lodge, its payment link opens a card payment", async () => {
    const id = await request("GENERAL");
    const quoteToken = await quoteAndSend(id);
    await letIn(4);
    await accept(quoteToken);
    sendMail.mockClear();
    expect(await approve(id)).toEqual(approved("GENERAL", 2));
    const token = await emailedToken("pay");
    const offer = await linkRoute.POST(send({}), { params: Promise.resolve({ token }) });
    expect({ http: offer.status, body: await offer.json() }).toMatchObject({ http: 200, body: { paymentIntentId: expect.any(String) } });
  });

  describe("SCHOOL, the numbers changed as it is approved", () => {
    /** Priced with its beds held for a teacher and `children`, and no quote sent. */
    async function held(children: number): Promise<string> {
      const id = await request("SCHOOL", children);
      await requests.priceBookingRequest({ requestId: id, adminMemberId: OFFICER, priceCents: QUOTED_CENTS });
      expect((await quotes.holdBookingRequestSlots({ requestId: id, adminMemberId: OFFICER } as never)).type).toBe("held");
      return id;
    }
    const withChildren = (count: number) => ({ childCounts: { CHILD: count } });

    it("a smaller party is approved on an overbooked lodge", async () => {
      const id = await held(2);
      await letIn(4);
      expect(await approve(id, withChildren(1))).toEqual(approved("SCHOOL", 2));
    });

    it("the same numbers sent again are approved on an overbooked lodge", async () => {
      const id = await held(1);
      await letIn(4);
      expect(await approve(id, withChildren(1))).toEqual(approved("SCHOOL", 2));
    });

    it.each([["a smaller", 2, 1], ["the same", 1, 1]] as const)("%s party is approved though the lodge's own bed count was cut to one", async (_size, before, now) => {
      const id = await held(before);
      await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 1 } });
      expect(await approve(id, withChildren(now))).toEqual(approved("SCHOOL", 2));
    });

    it("a larger party is refused after that cut", async () => {
      const id = await held(1);
      await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 1 } });
      expect(await approve(id, withChildren(2))).toEqual(refused(2, "PRICED"));
    });

    it("a larger party is refused on an overbooked lodge", async () => {
      const id = await held(1);
      await letIn(4);
      expect(await approve(id, withChildren(2))).toEqual(refused(2, "PRICED"));
    });

    it("a larger party is refused for the one overbooked night, and only that night is named", async () => {
      const id = await held(1);
      await letIn(4, [NIGHTS[1]!]);
      expect(await approve(id, withChildren(2))).toEqual(refused(2, "PRICED", [NIGHTS[1]!]));
    });

    it("a larger party is approved when there is room for the extra bed", async () => {
      const id = await held(1);
      await letIn(1);
      expect(await approve(id, withChildren(2))).toEqual(approved("SCHOOL", 3));
    });

    it("a larger party is refused, room or not, while another party holds the whole lodge", async () => {
      const id = await held(1);
      await giveWholeLodge(await letIn(1));
      expect(await approve(id, withChildren(2))).toEqual(refused(2, "PRICED"));
    });

    it("a smaller party is approved while another party holds the whole lodge", async () => {
      const id = await held(2);
      await giveWholeLodge(await letIn(1));
      expect(await approve(id, withChildren(1))).toEqual(approved("SCHOOL", 2));
    });
  });

  describe("GENERAL, a guest linked to the custodian who lives on site and is already counted", () => {
    /** The first guest is the custodian, so the party of two takes one bed more. */
    async function linkedToCustodian() {
      const custodian = await member();
      await prisma.hutLeaderAssignment.create({ data: { memberId: custodian, lodgeId: LODGE, startDate: CHECK_IN, endDate: day("2026-09-03"), isCustodian: true } as never });
      const id = await request("GENERAL");
      return { id, token: await quoteAndSend(id, [{ guestIndex: 0, memberId: custodian }]) };
    }

    it("is approved with the link kept, though others were overbooked", async () => {
      const { id, token } = await linkedToCustodian();
      await letIn(4);
      await accept(token);
      expect(await approve(id)).toEqual(approved("GENERAL", 2));
    });

    it.each([["full", 2], ["overbooked", 4]] as const)("is refused on a lodge that is %s once a new quote drops the link, which adds a person", async (_lodge, others) => {
      const { id } = await linkedToCustodian();
      await letIn(others);
      await accept(await quoteAndSend(id));
      expect(await approve(id)).toEqual(refused(2, "ACCEPTED"));
    });

    it("is refused, room or not, once the link is dropped while another party holds the whole lodge", async () => {
      const { id } = await linkedToCustodian();
      await giveWholeLodge(await letIn(1));
      await accept(await quoteAndSend(id));
      expect(await approve(id)).toEqual(refused(2, "ACCEPTED"));
    });
  });
});
