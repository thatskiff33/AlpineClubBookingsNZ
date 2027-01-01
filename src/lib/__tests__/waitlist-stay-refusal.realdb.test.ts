import { CLUB_FORMAT_TEST as FORMAT } from "./support/club-format-fixture";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { Role, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { releaseBookingFinancialHistoryForTeardown, releaseMemberJournalsForTeardown } from "./support/booking-financial-history-teardown";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { raceSession } from "./support/race-session-double";

const lockout = vi.hoisted(() => ({ mode: null as string | null }));
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());
vi.mock("@/lib/stripe", async (o) => (await import("./support/stripe-race-double")).stripeRaceDouble(await o()));
vi.mock("@/lib/public-content-revalidation", async (o) => ({
  ...((await o()) as object),
  revalidatePublicPageContent: vi.fn(),
}));
vi.mock("@/lib/environment-delivery-policy", async (o) => ({
  ...((await o()) as object),
  resolveDeliveryPolicy: vi.fn(async () => ({ kind: "allow", grounds: "production", clearance: {} })),
}));
vi.mock("@/lib/email/internal", async (o) => ({
  ...((await o()) as object),
  getEmailTransporter: vi.fn(async () => ({
    transporter: { sendMail: async () => ({ messageId: "x" }) },
    modeLabel: "fake",
  })),
}));
vi.mock("@/lib/member-subscription-eligibility", async (o) => {
  const actual = (await o()) as typeof import("@/lib/member-subscription-eligibility");
  return {
    ...actual,
    resolveSubscriptionLockoutMode: async () => lockout.mode ?? actual.resolveSubscriptionLockoutMode(),
    peekSubscriptionLockoutMode: async () => lockout.mode ?? actual.peekSubscriptionLockoutMode(),
  };
});

const URL_ = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const P = "s1327";
const [A, B, OFF, SAM, PAT, FRED, GUS] = ["a", "b", "off", "sam", "pat", "fred", "gus"].map((x) => P + x) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
let prisma: PrismaClient;
let create: typeof import("@/app/api/bookings/route");
let cancel: typeof import("@/app/api/bookings/[id]/cancel/route");
let confirm: typeof import("@/app/api/bookings/[id]/waitlist-confirm/route");
let waitlist: typeof import("@/lib/waitlist");
let role: { restore(): void };

const FULL = {
  gender: "OTHER",
  phoneCountryCode: "64",
  phoneAreaCode: "27",
  phoneNumber: "4224115",
  streetAddressLine1: "1 Road",
  streetCity: "Town",
  streetRegion: "Region",
  streetPostalCode: "1234",
  streetCountry: "NZ",
  postalAddressLine1: "1 Road",
  postalCity: "Town",
  postalRegion: "Region",
  postalPostalCode: "1234",
  postalCountry: "NZ",
  detailsConfirmedAt: new Date("2026-06-01"),
  onboardingConfirmedAt: new Date("2026-06-01"),
} as const;
const as = (id: string) => {
  raceSession.current = {
    user:
      id === OFF
        ? { id, role: "ADMIN", accessRoles: [{ role: "ADMIN" }] }
        : { id, role: "USER", accessRoles: [{ role: "USER" }], canLogin: true },
  };
};
const req = (body: unknown) =>
  new NextRequest("http://localhost/api", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `2001:db8:${randomUUID().slice(9, 23).replaceAll("-", ":")}::1`,
    },
    body: JSON.stringify(body),
  });
const ans = async (r: Response) => ({ http: r.status, body: await r.json() });
const guest = (memberId: string, three = false) => ({
  firstName: memberId.slice(5),
  lastName: "Test",
  ageTier: "ADULT",
  isMember: true,
  memberId,
  stayStart: "2026-09-01",
  stayEnd: three ? "2026-09-04" : "2026-09-03",
  nights: ["2026-09-01", "2026-09-02", ...(three ? ["2026-09-03"] : [])],
});
const join = async (who: string, lodgeId: string, extra: object = {}, by = who) => {
  as(by);
  const r = await ans(
    await create.POST(
      req({
        checkIn: "2026-09-01",
        checkOut: "2026-09-03",
        lodgeId,
        guests: [guest(who, "checkOut" in extra)],
        ...extra,
      }),
    ),
  );
  expect(r.http, JSON.stringify(r.body)).toBe(201);
  return { ...r, id: (r.body.booking?.id ?? r.body.id) as string };
};
const cancelIt = async (who: string, id: string) => {
  as(who);
  return ans(await cancel.POST(req({ refundMethod: "card" }), { params: Promise.resolve({ id }) }));
};
const accept = async (who: string, id: string) => {
  as(who);
  return ans(await confirm.POST(req({ checkIn: "2026-09-01" }), { params: Promise.resolve({ id }) }));
};
const cap = (id: string, capacity: number) =>
  prisma.lodgeSettings.upsert({ where: { id }, create: { id, lodgeId: id, capacity }, update: { capacity } });
const minStay = (lodgeId: string) =>
  prisma.minimumStayPolicy.create({
    data: {
      name: "Three nights",
      startDate: day("2026-08-01"),
      endDate: day("2026-10-31"),
      triggerDays: [0, 1, 2, 3, 4, 5, 6],
      minimumNights: 3,
      active: true,
      lodgeId,
    },
  });
const pass = (lodgeId: string) =>
  waitlist.processWaitlistForDates({ checkIn: day("2026-09-01"), checkOut: day("2026-09-03"), lodgeId }, FORMAT);

/** As the card payment webhook leaves it: a paid booking holds its bed. */
const paid = (id: string) => prisma.booking.update({ where: { id }, data: { status: "PAID" } });
const fill = async () => {
  const g = await join(GUS, A);
  expect(g.http).toBe(201);
  await paid(g.id);
};

async function clean() {
  const mine = { startsWith: P };
  const id = {
    in: (await prisma.booking.findMany({ where: { lodgeId: mine }, select: { id: true } })).map((b) => b.id),
  };
  await releaseBookingFinancialHistoryForTeardown(prisma, id.in);
  await prisma.auditLog.deleteMany({
    where: { OR: [{ targetId: id }, { memberId: mine }, { subjectMemberId: mine }, { actorMemberId: mine }] },
  });
  await prisma.owedNotice.deleteMany({ where: { subjectId: id } });
  await prisma.emailLog.deleteMany({ where: { to: mine } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: id } });
  await prisma.bedAllocation.deleteMany({ where: { bookingId: id } });
  await prisma.hostingCoverageReevaluation.deleteMany({ where: { memberId: mine } });
  await prisma.bookingCreateRequest.deleteMany({ where: { bookingId: id } });
  await prisma.memberCredit.deleteMany({ where: { memberId: mine } });
  await prisma.payment.deleteMany({ where: { bookingId: id } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: id } });
  await prisma.bookingWaitlistAlternateLodge.deleteMany({ where: { bookingId: id } });
  await prisma.booking.deleteMany({ where: { id } });
  await prisma.minimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.waitlistMinimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.memberSubscription.deleteMany({ where: { memberId: mine } });
}

describe.runIf(process.env.RUN_CONCURRENCY_RACE_TESTS === "1")("waitlist stay refusals", { timeout: 60_000 }, () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL_, "waitlist stay refusals");
    process.env.DATABASE_URL = URL_;
    role = (await import("./helpers/environment-role")).declareEnvironmentRoleForSuite("non-production");
    ({ prisma } = await import("@/lib/prisma"));

    create = await import("@/app/api/bookings/route");
    cancel = await import("@/app/api/bookings/[id]/cancel/route");
    confirm = await import("@/app/api/bookings/[id]/waitlist-confirm/route");
    waitlist = await import("@/lib/waitlist");
    for (const id of [OFF, SAM, PAT, FRED, GUS]) {
      await prisma.member.upsert({
        where: { id },
        create: {
          id,
          email: `${id}@example.invalid`,
          passwordHash: "x",
          firstName: id.slice(5),
          lastName: "Test",
          ageTier: "ADULT",
          role: id === OFF ? Role.ADMIN : Role.USER,
          canLogin: true,
          dateOfBirth: day("1980-01-01"),
          emailVerified: true,
          ...FULL,
        },
        update: FULL,
      });
      await prisma.member.update({ where: { id }, data: { detailsConfirmedByMemberId: id } });
      await prisma.memberAccessRole.createMany({
        data: [{ memberId: id, role: id === OFF ? "ADMIN" : "USER" }],
        skipDuplicates: true,
      });
    }
    const types = await prisma.membershipType.findMany({ select: { id: true } });
    for (const id of [A, B]) {
      await prisma.lodge.upsert({
        where: { id },
        create: { id, name: id, slug: id, active: true },
        update: { active: true },
      });
      await prisma.season.deleteMany({ where: { lodgeId: id } });
      await prisma.season.create({
        data: {
          lodgeId: id,
          name: "W",
          type: "WINTER",
          startDate: day("2026-06-01"),
          endDate: day("2026-10-31"),
          active: true,
          membershipTypeRates: {
            create: types.map((t) => ({ membershipTypeId: t.id, ageTier: null, pricePerNightCents: 5000 })),
          },
        },
      });
    }
  }, 120_000);
  beforeEach(async () => {
    lockout.mode = null;
    await clean();
    await cap(A, 1);
    await cap(B, 1);
    await fill();
  });
  afterAll(async () => {
    raceSession.current = null;
    await clean();
    // The suites after this one share the database, and some count every member or lodge in it.
    const mine = { startsWith: P };
    await releaseMemberJournalsForTeardown(prisma, [OFF, SAM, PAT, FRED, GUS]);
    await prisma.season.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    role?.restore();
    await prisma.$disconnect();
  });

  const row = (id: string) => prisma.booking.findUniqueOrThrow({ where: { id } });
  async function notes(id: string) {
    const { waitlistOfferBlocked } = await import("@/lib/waitlist-offer-blocked");
    const entry = await prisma.booking.findUniqueOrThrow({
      where: { id },
      include: { guests: { include: { nights: { select: { stayDate: true } } } } },
    });
    return (await waitlistOfferBlocked([entry], day("2026-07-01"))).get(id);
  }
  async function subscriptions(byMember: Record<string, "PAID" | "UNPAID">) {
    const { seasonYearOfStoredDate } = await import("@/lib/financial-year");
    const { refreshFinancialYearConfig } = await import("@/lib/financial-year-server");
    const seasonYear = seasonYearOfStoredDate(day("2026-09-01"), await refreshFinancialYearConfig());
    await prisma.memberSubscription.createMany({
      data: Object.entries(byMember).map(([memberId, status]) => ({ memberId, seasonYear, status })),
    });
  }
  /** Counts each model's list reads inside the next transactions, and the age-tier reads on the shared client. */
  function countReads() {
    const reads = { inside: {} as Record<string, number>, tiers: { before: 0, during: 0, after: 0 } };
    let stage: keyof typeof reads.tiers = "before";
    const tiers = prisma.ageTierSetting.findMany.bind(prisma.ageTierSetting);
    vi.spyOn(prisma.ageTierSetting, "findMany").mockImplementation(((args: never) => {
      reads.tiers[stage] += 1;
      return tiers(args);
    }) as never);
    const begin = prisma.$transaction.bind(prisma) as (run: (tx: object) => Promise<unknown>, options?: object) => Promise<unknown>;
    vi.spyOn(prisma, "$transaction").mockImplementation((async (run: (tx: object) => Promise<unknown>, options?: object) => {
      stage = "during";
      const counted = (tx: object) => new Proxy(tx, {
        get(target, model) {
          const value = Reflect.get(target, model) as { findMany?: (args: unknown) => unknown } | undefined;
          if (typeof value === "function") return (value as (...args: unknown[]) => unknown).bind(target);
          if (!value?.findMany) return value;
          return new Proxy(value, {
            get: (delegate, method) => method !== "findMany" ? Reflect.get(delegate, method) : (args: unknown) => {
              reads.inside[String(model)] = (reads.inside[String(model)] ?? 0) + 1;
              return value.findMany!(args);
            },
          });
        },
      });
      return begin((tx) => run(counted(tx)), options).finally(() => { stage = "after"; });
    }) as never);
    return reads;
  }
  async function nextInLine() {
    const pat = await join(PAT, A, { waitlist: true, alternateLodgeIds: [B], checkOut: "2026-09-04" });
    await prisma.booking.update({ where: { id: pat.id }, data: { createdAt: new Date("2026-07-01T00:01:00Z") } });
    return pat.id;
  }
  it.each(["NIGHTS_ASKED_FOR", "NIGHTS_LEFT"] as const)("offers B to Pat instead of Sam under %s", async (basis) => {
    await minStay(B);
    const fred = await join(FRED, B, { checkOut: "2026-09-04" });
    await paid(fred.id);
    const sam = await join(SAM, A, { waitlist: true, alternateLodgeIds: [B] });
    const original = await row(sam.id);
    const pat = await nextInLine();
    expect(original.createdAt < (await row(pat)).createdAt).toBe(true);
    await prisma.waitlistMinimumStayPolicy.create({ data: { lodgeId: B, scopeKey: B, basis } });
    // The booking page says what the pass will do, and only for the lodge it will skip.
    expect(await notes(sam.id)).toEqual({ reasons: [expect.stringContaining(`${B}: this stay is shorter`)], otherLodgeOpen: true });
    expect(await notes(pat)).toBeUndefined();
    expect((await cancelIt(FRED, fred.id)).http).toBe(200);
    await vi.waitFor(async () =>
      expect([(await row(sam.id)).status, (await row(pat)).status]).toContain("WAITLIST_OFFERED"),
    );
    expect(await row(sam.id)).toEqual(original);
    expect(await row(pat)).toMatchObject({
      status: "WAITLIST_OFFERED",
      waitlistOfferedLodgeId: B,
      waitlistOfferMinimumStayBasis: basis,
    });
  });
  it("skips a new minimum at the original lodge", async () => {
    const sam = await join(SAM, A, { waitlist: true });
    const pat = await nextInLine();
    await minStay(A);
    await cap(A, 2);
    await pass(A);
    expect((await row(sam.id)).status).toBe("WAITLISTED");
    expect((await row(pat)).status).toBe("WAITLIST_OFFERED");
  });
  it("honours an officer's short stay only at the original lodge", async () => {
    await minStay(A);
    await minStay(B);
    const sam = await join(SAM, A, { waitlist: true, alternateLodgeIds: [B], forMemberId: SAM }, OFF);
    expect((await row(sam.id)).createdById).toBe(OFF);
    await pass(B);
    expect((await row(sam.id)).status).toBe("WAITLISTED");
    expect((await notes(sam.id))?.reasons).toEqual([expect.stringContaining(`${B}: `)]);
    await cap(A, 2);
    await pass(A);
    expect((await accept(SAM, sam.id)).http).toBe(200);
  });
  it.each([A, B])("keeps the original place when the minimum changes before accepting %s", async (lodge) => {
    const sam = await join(SAM, A, { waitlist: true, alternateLodgeIds: [B] });
    const { createdAt } = await row(sam.id);
    if (lodge === A) await cap(A, 2);
    await pass(lodge);
    expect((await row(sam.id)).status).toBe("WAITLIST_OFFERED");
    await minStay(lodge);
    expect((await accept(SAM, sam.id)).body.code).toBe("MINIMUM_STAY_VIOLATION");
    expect(await row(sam.id)).toMatchObject({ status: "WAITLISTED", createdAt });
  });
  it("reads the rules, who is paid up and the age tiers once for a search, never on a second connection", async () => {
    // Two families with nobody paid up, each judged at A and at B, then Pat.
    const waiting = [];
    for (const who of [SAM, FRED]) waiting.push((await join(who, A, { waitlist: true, alternateLodgeIds: [B] })).id);
    const pat = await nextInLine();
    await subscriptions({ [SAM]: "UNPAID", [FRED]: "UNPAID", [PAT]: "PAID" });
    lockout.mode = "NON_MEMBER_PRICING";
    await cap(A, 2);
    (await import("@/lib/age-tier")).invalidateAgeTierCache();
    const reads = countReads();
    try {
      await pass(B);
    } finally {
      vi.restoreAllMocks();
    }
    for (const id of waiting) expect((await row(id)).status).toBe("WAITLISTED");
    expect((await row(pat)).status).toBe("WAITLIST_OFFERED");
    // The second subscription read prices Pat's offer.
    expect(reads.inside).toMatchObject({ minimumStayPolicy: 1, waitlistMinimumStayPolicy: 1, memberSubscription: 2 });
    expect(reads.inside.ageTierSetting).toBeUndefined();
    expect(reads.tiers).toMatchObject({ before: 1, during: 0 }); // The offer's email may read them after.
  });
  it("offers nobody, and says the search failed, when the age tiers cannot be read", async () => {
    const sam = await join(SAM, A, { waitlist: true });
    await subscriptions({ [SAM]: "PAID" });
    lockout.mode = "NON_MEMBER_PRICING";
    await cap(A, 2);
    vi.spyOn(prisma.ageTierSetting, "findMany").mockRejectedValue(new Error("down"));
    try {
      expect(await pass(A)).toEqual({ offeredBookingId: null, failed: true });
    } finally {
      vi.restoreAllMocks();
    }
    expect((await row(sam.id)).status).toBe("WAITLISTED");
    expect((await pass(A)).offeredBookingId).toBe(sam.id);
  });
  it("does not waive the paid-up adult requirement even for an officer's entry", async () => {
    const sam = await join(SAM, A, { waitlist: true, forMemberId: SAM }, OFF);
    const pat = await nextInLine();
    await subscriptions({ [SAM]: "UNPAID", [PAT]: "PAID" });
    expect(await notes(sam.id)).toBeUndefined();
    lockout.mode = "NON_MEMBER_PRICING";
    expect(await notes(sam.id)).toEqual({ reasons: [expect.stringContaining(`${A}: this booking needs a paid-up adult`)], otherLodgeOpen: false });
    await cap(A, 2);
    await pass(A);
    expect((await row(sam.id)).status).toBe("WAITLISTED");
    expect((await row(pat)).status).toBe("WAITLIST_OFFERED");
  });
});
