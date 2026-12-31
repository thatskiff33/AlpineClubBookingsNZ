/** ALP-1374 spike: a request approved on beds it already holds. Real PostgreSQL, real doors. */
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type BookingStatus, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

const { sendMail } = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/environment-delivery-policy", async (o) => ({ ...((await o()) as object), resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })) }));
vi.mock("@/lib/email/internal", async (o) => ({ ...((await o()) as object), getEmailTransporter: vi.fn(async () => ({ transporter: { sendMail }, modeLabel: "alp1374" })) }));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL_ = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "ha1374";
const OFFICER = `${P}officer`;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const IN = day("2026-09-01"), OUT = day("2026-09-04");
const NIGHTS = ["2026-09-01", "2026-09-02", "2026-09-03"];
let prisma: PrismaClient, role: SuiteEnvironmentRoleDeclaration | undefined;
let quotes: typeof import("@/lib/booking-request-quotes"), requests: typeof import("@/lib/booking-request");
let approveRoute: typeof import("@/app/api/admin/booking-requests/[id]/approve/route");
let holdRoute: typeof import("@/app/api/admin/bookings/[id]/capacity-hold/route");
let wholeRoute: typeof import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
let lodge = "";

const send = (body: unknown) => new NextRequest("http://localhost/api", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1` }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const member = async () => (await prisma.member.create({ data: { email: `${P}${randomUUID()}@example.invalid`, passwordHash: "x", firstName: "Cus", lastName: "Todian", ageTier: "ADULT", role: Role.USER, canLogin: true } })).id;

/** Another party, let in by the officer's own Hold capacity, over capacity if need be. */
async function letIn(guests: number, status: BookingStatus = "PAYMENT_PENDING", nights = NIGHTS) {
  const from = day(nights[0]!), to = new Date(day(nights.at(-1)!).getTime() + 86_400_000);
  const b = await prisma.booking.create({ data: { memberId: await member(), lodgeId: lodge, checkIn: from, checkOut: to, status, hasNonMembers: true, totalPriceCents: 100, finalPriceCents: 100,
    guests: { create: Array.from({ length: guests }, (_, i) => ({ firstName: "G", lastName: `O${i}`, ageTier: "ADULT" as const, isMember: false, stayStart: from, stayEnd: to, priceCents: 100, nights: { create: nights.map((n) => ({ stayDate: day(n), priceCents: 1, priceSource: "SOLD" as const })) } })) } } });
  const r = await holdRoute.POST(send({ allowOverbook: true }), params(b.id));
  expect(r.status, JSON.stringify(await r.clone().json())).toBe(200);
  return b.id;
}
async function wholeLodge(id: string) { const r = await wholeRoute.POST(send({ hold: true }), params(id)); expect(r.status).toBe(200); }

const teacher = { firstName: "Tess", lastName: "Teacher", email: null };
async function request(type: "GENERAL" | "SCHOOL", children = 1) {
  const id = `${P}${randomUUID()}`;
  const adults = type === "SCHOOL" ? [{ firstName: "Tess", lastName: "Teacher", ageTier: "ADULT" }] : [{ firstName: "Jon", lastName: "One", ageTier: "ADULT" }];
  const rest = type === "SCHOOL" ? Array.from({ length: children }, (_, i) => ({ firstName: "Child", lastName: String(i + 1), ageTier: "CHILD" })) : [{ firstName: "Ann", lastName: "Two", ageTier: "ADULT" }];
  await prisma.bookingRequest.create({ data: { id, type, status: "VERIFIED", lodgeId: lodge, version: 1, contactFirstName: "Re", contactLastName: "Quest", contactEmail: `${id}@example.invalid`, checkIn: IN, checkOut: OUT, guests: [...adults, ...rest], ...(type === "SCHOOL" ? { schoolName: `School ${id.slice(-6)}`, teachers: [teacher] } : {}) } });
  return id;
}
/** Save quote, send it (which holds the beds) and return the requester's link token. */
async function quoteAndSend(id: string, linked: Array<{ guestIndex: number; memberId: string }> = []) {
  const { type } = await prisma.bookingRequest.findUniqueOrThrow({ where: { id } });
  await quotes.createBookingRequestQuote({ requestId: id, adminMemberId: OFFICER, quote: { pricingMode: "OVERALL_TOTAL", options: [{ label: "Quoted", totalCents: 30_000, ...(type === "SCHOOL" ? { cateringOption: "CATERED" } : {}) }], linkedGuestMembers: linked } as never });
  sendMail.mockClear();
  await quotes.sendBookingRequestQuote({ requestId: id, adminMemberId: OFFICER } as never);
  await vi.waitFor(() => expect(sendMail).toHaveBeenCalled());
  const mail = JSON.stringify(sendMail.mock.calls);
  return /respond\/([A-Za-z0-9_-]{20,})/.exec(mail)?.[1] ?? /([a-f0-9]{64})/.exec(mail)![1]!;
}
const accept = (token: string) => quotes.respondToBookingRequestQuote({ token, action: "ACCEPT" });
async function approve(id: string, body = {}) {
  const r = await approveRoute.POST(send(body), params(id));
  const after = await prisma.bookingRequest.findUniqueOrThrow({ where: { id }, include: { heldBooking: { include: { guests: true } }, convertedBooking: { include: { guests: true } } } });
  const booking = after.convertedBooking ?? after.heldBooking;
  const json = (await r.json()) as Record<string, unknown>;
  return { http: r.status, error: json.error, fullNights: json.fullNights, request: after.status, booking: booking?.status, guests: booking?.guests.length };
}
const REFUSED = (guests: number, request = "ACCEPTED", fullNights = NIGHTS) => ({ http: 409, error: "The lodge is at capacity for one or more of the requested nights", fullNights, request, booking: "AWAITING_REVIEW", guests });

(RUN ? describe : describe.skip)("ALP-1374 approval on beds already held, real PostgreSQL", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL_, "ALP-1374");
    process.env.DATABASE_URL = URL_;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));
    quotes = await import("@/lib/booking-request-quotes"); requests = await import("@/lib/booking-request");
    approveRoute = await import("@/app/api/admin/booking-requests/[id]/approve/route");
    holdRoute = await import("@/app/api/admin/bookings/[id]/capacity-hold/route");
    wholeRoute = await import("@/app/api/admin/bookings/[id]/exclusive-hold/route");
    await prisma.member.upsert({ where: { id: OFFICER }, create: { id: OFFICER, email: `${OFFICER}@example.invalid`, passwordHash: "x", firstName: "Cap", lastName: "Officer", ageTier: "ADULT", role: Role.ADMIN, canLogin: true }, update: {} });
    await prisma.memberAccessRole.upsert({ where: { memberId_role: { memberId: OFFICER, role: "ADMIN" } }, create: { memberId: OFFICER, role: "ADMIN" }, update: {} });
  }, 120_000);
  beforeEach(async () => {
    sendMail.mockReset().mockResolvedValue({ messageId: "m" });
    raceSession.current = { user: { id: OFFICER, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } } as never;
    lodge = `${P}${randomUUID()}`;
    await prisma.lodge.create({ data: { id: lodge, name: lodge, slug: lodge } });
    await prisma.lodgeSettings.create({ data: { id: lodge, lodgeId: lodge, capacity: 4 } });
  });
  afterAll(() => role?.restore());

  describe.each(["GENERAL", "SCHOOL"] as const)("%s", (type) => {
    const done = { http: 200, error: undefined, fullNights: undefined, request: "CONVERTED", booking: type === "SCHOOL" ? "CONFIRMED" : "PENDING", guests: 2 };
    it("quote accepted, nobody overbooked: approved", async () => {
      const id = await request(type); await accept(await quoteAndSend(id));
      expect(await approve(id)).toEqual(done);
    });
    it("SAME party, four overbooked after the quote was sent", async () => {
      const id = await request(type); const token = await quoteAndSend(id); await letIn(4); await accept(token);
      expect(await approve(id)).toEqual(done);
    });
    it("SAME party, another party's whole-lodge hold set after the quote was sent", async () => {
      const id = await request(type); const token = await quoteAndSend(id); await wholeLodge(await letIn(2)); await accept(token);
      expect(await approve(id)).toEqual(REFUSED(2));
    });
    it("no hold of its own on a full lodge: refused", async () => {
      const id = await request(type); await requests.priceBookingRequest({ requestId: id, adminMemberId: OFFICER, priceCents: 30_000 }); await letIn(4);
      expect(await approve(id)).toMatchObject({ http: 409, fullNights: NIGHTS, request: "PRICED" });
    });
    it("SAME party after the lodge's own capacity was cut to 1", async () => {
      const id = await request(type); await accept(await quoteAndSend(id));
      await prisma.lodgeSettings.update({ where: { id: lodge }, data: { capacity: 1 } });
      expect(await approve(id)).toEqual(done);
    });
  });

  describe("school, numbers changed at approval (priced, beds held, no quote)", () => {
    async function held(children: number) {
      const id = await request("SCHOOL", children);
      await requests.priceBookingRequest({ requestId: id, adminMemberId: OFFICER, priceCents: 30_000 });
      expect((await quotes.holdBookingRequestSlots({ requestId: id, adminMemberId: OFFICER } as never)).type).toBe("held");
      return id;
    }
    it("SMALLER party", async () => { const id = await held(2); await letIn(4); expect(await approve(id, { childCounts: { CHILD: 1 } })).toMatchObject({ http: 200, booking: "CONFIRMED", guests: 2 }); });
    it("LARGER party", async () => { const id = await held(1); await letIn(4); expect(await approve(id, { childCounts: { CHILD: 2 } })).toEqual(REFUSED(2, "PRICED")); });
    it("LARGER party, one night overbooked: only that night is named", async () => { const id = await held(1); await letIn(4, "PAYMENT_PENDING", [NIGHTS[1]!]); expect(await approve(id, { childCounts: { CHILD: 2 } })).toEqual(REFUSED(2, "PRICED", [NIGHTS[1]!])); });
    it("LARGER party with room for the extra", async () => { const id = await held(1); await letIn(1); expect(await approve(id, { childCounts: { CHILD: 2 } })).toMatchObject({ http: 200, guests: 3 }); });
    it("SAME numbers re-sent", async () => { const id = await held(1); await letIn(4); expect(await approve(id, { childCounts: { CHILD: 1 } })).toMatchObject({ http: 200, guests: 2 }); });
  });

  describe("a member link moved off a ticked custodian after the hold", () => {
    it.each([["full lodge", 2], ["overbooked lodge", 4]] as const)("adds a person, so refused: %s", async (_n, others) => {
      const m = await member();
      await prisma.hutLeaderAssignment.create({ data: { memberId: m, lodgeId: lodge, startDate: IN, endDate: day("2026-09-03"), isCustodian: true } as never });
      const id = await request("GENERAL"); await quoteAndSend(id, [{ guestIndex: 0, memberId: m }]);
      await letIn(others);
      const token = await quoteAndSend(id);
      await accept(token);
      expect(await approve(id)).toEqual(REFUSED(2));
    });
    it("link kept, lodge overbooked: approved", async () => {
      const m = await member();
      await prisma.hutLeaderAssignment.create({ data: { memberId: m, lodgeId: lodge, startDate: IN, endDate: day("2026-09-03"), isCustodian: true } as never });
      const id = await request("GENERAL"); const token = await quoteAndSend(id, [{ guestIndex: 0, memberId: m }]);
      await letIn(4); await accept(token);
      expect(await approve(id)).toMatchObject({ http: 200, booking: "PENDING", guests: 2 });
    });
  });
});
