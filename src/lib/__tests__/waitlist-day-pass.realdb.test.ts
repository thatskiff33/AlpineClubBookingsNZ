/**
 * ALP-1325 (`INV-CAP-045`): a night passing frees no bed, so nothing used to
 * offer the nights left to somebody whose only full night had gone. The waitlist
 * job now makes one offer pass per lodge per club day for them. Driven through
 * the job itself, against real PostgreSQL, because what matters is what COMMITS:
 * the claim on the day and the offer stand or fall together.
 *
 * Every night is $50.00 and Sam asks for 1 to 4 September 2026. New Zealand is
 * UTC+12 until 27 September 2026, so `2026-09-01T12:00Z` is midnight at the
 * start of 2 September at the club.
 *
 * The job works across the whole database, so nothing here asserts its counts.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, RACE_TRANSACTION_BUDGET, untilBlockedBy, untilBlockedChain } from "./support/race-lock-waits";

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

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "alp1325";
const LODGE_A = `${PREFIX}lodgea`;
const LODGE_B = `${PREFIX}lodgeb`;
const SAM = `${PREFIX}sam`;
const TIM = `${PREFIX}tim`;
const FULL = `${PREFIX}full`;
const NIGHT_CENTS = 5000;

const FIRST_LATE_EVENING = "2026-09-01T11:30:00Z";
const SECOND_JUST_BEGUN = "2026-09-01T12:00:05Z";
const SECOND_MORNING = "2026-09-01T22:00:00Z";
const THIRD_MORNING = "2026-09-02T22:00:00Z";

let prisma: PrismaClient;
let runWaitlistProcessorCron: (typeof import("@/lib/cron-waitlist"))["runWaitlistProcessorCron"];
let acquireLodgeCapacityLock: (typeof import("@/lib/capacity"))["acquireLodgeCapacityLock"];
let clubTime: { timeZone: string } | null = null;
let crossLodgeOrder: { waitlistCrossLodgeOrder: "OWN_LODGE_FIRST" | "MERGED" } | null = null;

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const at = (instant: string) => vi.setSystemTime(new Date(instant));
const job = (moduleOn = true) => runWaitlistProcessorCron({ isModuleEnabled: () => moduleOn });

async function booking(
  id: string,
  over: {
    checkIn?: string;
    checkOut?: string;
    /** The guest's own last night ends here, when that is before the check-out. */
    guestLeaves?: string;
    status?: "WAITLISTED" | "PAID";
    lodgeId?: string;
    alternate?: string;
    minute?: number;
    /** An offer on these nights, at its own lodge, whose window has already closed. */
    lapsed?: true;
  } = {},
) {
  const checkIn = day(over.checkIn ?? "2026-09-01");
  const checkOut = day(over.checkOut ?? "2026-09-04");
  const guestLeaves = over.guestLeaves ? day(over.guestLeaves) : checkOut;
  const nights: Date[] = [];
  for (let night = checkIn; night < guestLeaves; night = new Date(night.getTime() + 86_400_000)) nights.push(night);
  const total = NIGHT_CENTS * nights.length;
  await prisma.member.upsert({
    where: { id: `${id}m` },
    create: { id: `${id}m`, email: `${id}@example.invalid`, passwordHash: "x", firstName: id, lastName: "Test", ageTier: "ADULT" },
    update: {},
  });
  await prisma.booking.create({
    data: {
      id,
      memberId: `${id}m`,
      lodgeId: over.lodgeId ?? LODGE_A,
      checkIn,
      checkOut,
      status: over.status ?? "WAITLISTED",
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, over.minute ?? 1)),
      ...(over.lapsed
        ? {
            status: "WAITLIST_OFFERED" as const,
            waitlistOfferedAt: new Date("2026-08-30T00:00:00Z"),
            waitlistOfferExpiresAt: new Date("2026-09-01T00:00:00Z"),
          }
        : {}),
      totalPriceCents: total,
      finalPriceCents: total,
      guests: {
        create: [{
          firstName: "Guest", lastName: "Test", ageTier: "ADULT", isMember: false,
          stayStart: checkIn, stayEnd: guestLeaves, priceCents: total,
          nights: { create: nights.map((stayDate) => ({ stayDate, priceCents: NIGHT_CENTS, priceSource: "SOLD" as const })) },
        }],
      },
      waitlistAlternateLodges: over.alternate ? { create: [{ lodgeId: over.alternate }] } : undefined,
    },
  });
}

/** What the database holds, in the words a failure should read. */
async function stored(id: string) {
  const row = await prisma.booking.findUniqueOrThrow({ where: { id } });
  const date = (value: Date) => value.toISOString().slice(0, 10);
  return `${row.status} ${date(row.checkIn)} to ${date(row.checkOut)} $${row.finalPriceCents / 100}`;
}
const WAITING = "WAITLISTED 2026-09-01 to 2026-09-04 $150";
const OFFERED_FROM_2ND = "WAITLIST_OFFERED 2026-09-02 to 2026-09-04 $100";
const OFFERED_FROM_3RD = "WAITLIST_OFFERED 2026-09-03 to 2026-09-04 $50";

/** The club day a lodge's pass last ran for, or null when none has. */
const passedOn = async (lodgeId = LODGE_A) =>
  (await prisma.waitlistDayPass.findUnique({ where: { lodgeId } }))?.clubDay.toISOString().slice(0, 10) ?? null;

/** Which lodge's place an entry has been offered: null for its own. */
const offeredElsewhere = async (id: string) =>
  (await prisma.booking.findUniqueOrThrow({ where: { id } })).waitlistOfferedLodgeId;

const setCrossLodgeOrder = (waitlistCrossLodgeOrder: "OWN_LODGE_FIRST" | "MERGED") =>
  prisma.bookingDefaults.upsert({
    where: { id: "default" }, create: { id: "default", waitlistCrossLodgeOrder }, update: { waitlistCrossLodgeOrder },
  });
const setNightPrice = (lodgeId: string, pricePerNightCents: number) =>
  prisma.membershipTypeSeasonRate.updateMany({ where: { season: { lodgeId } }, data: { pricePerNightCents } });

const setCapacity = (lodgeId: string, capacity: number) =>
  prisma.lodgeSettings.upsert({ where: { id: lodgeId }, create: { id: lodgeId, lodgeId, capacity }, update: { capacity } });

async function clean() {
  const mine = { startsWith: PREFIX };
  const ids = { in: (await prisma.booking.findMany({ where: { memberId: mine }, select: { id: true } })).map(({ id }) => id) };
  await prisma.auditLog.deleteMany({ where: { targetId: ids } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: ids } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingWaitlistAlternateLodge.deleteMany({ where: { bookingId: ids } });
  await prisma.booking.deleteMany({ where: { id: ids } });
  await prisma.minimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.waitlistMinimumStayPolicy.deleteMany({ where: { lodgeId: mine } });
  await prisma.waitlistDayPass.deleteMany({ where: { lodgeId: mine } });
  await dropOfferFault();
}

/** Make the write that offers Sam a place fail, as a real database fault would. */
async function failSamsOffer() {
  await prisma.$executeRawUnsafe(
    `CREATE FUNCTION alp1325_fault() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'offer refused by the test'; END $$ LANGUAGE plpgsql`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE TRIGGER alp1325_fault BEFORE UPDATE ON "Booking" FOR EACH ROW
     WHEN (NEW.id = '${SAM}' AND NEW.status = 'WAITLIST_OFFERED') EXECUTE FUNCTION alp1325_fault()`,
  );
}
async function dropOfferFault() {
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS alp1325_fault ON "Booking"`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS alp1325_fault()`);
}

/** Every lock a case still holds: one that failed part-way must not leave the clean-up waiting for it. */
const stillHeld: Array<() => Promise<unknown>> = [];

/** A transaction that takes some lock, then keeps it until `release`. */
async function holding(take: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held!: (pid: number) => void;
  const pid = new Promise<number>((resolve) => { held = resolve; });
  const done = prisma.$transaction(async (tx) => {
    await take(tx);
    held(await backendPid(tx));
    await released;
  }, RACE_TRANSACTION_BUDGET);
  // A failed `take` rejects here instead of leaving the case waiting for a pid.
  const letGo = () => { release(); return done; };
  stillHeld.push(letGo);
  return { pid: await Promise.race([pid, done.then(() => pid)]), release: letGo };
}

(RUN ? describe : describe.skip)("the daily waitlist pass for nights left (real PostgreSQL)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "waitlist-day-pass.realdb.test.ts");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("@/lib/prisma"));
    ({ runWaitlistProcessorCron } = await import("@/lib/cron-waitlist"));
    ({ acquireLodgeCapacityLock } = await import("@/lib/capacity"));
    clubTime = await prisma.clubTimeSettings.findUnique({ where: { id: "default" }, select: { timeZone: true } });
    crossLodgeOrder = await prisma.bookingDefaults.findUnique({ where: { id: "default" }, select: { waitlistCrossLodgeOrder: true } });
    await clean();
    const nonMember = await prisma.membershipType.findUniqueOrThrow({ where: { key: "NON_MEMBER" } });
    for (const id of [LODGE_A, LODGE_B]) {
      await prisma.lodge.upsert({ where: { id }, create: { id, name: id, slug: id, active: true }, update: { active: true } });
      await prisma.season.deleteMany({ where: { lodgeId: id } });
      await prisma.season.create({
        data: {
          id: `${id}season`, name: "Winter", type: "WINTER", active: true, lodgeId: id,
          startDate: day("2026-08-01"), endDate: day("2026-09-30"),
          membershipTypeRates: {
            create: [
              { membershipTypeId: nonMember.id, ageTier: "ADULT", pricePerNightCents: NIGHT_CENTS },
              { membershipTypeId: nonMember.id, ageTier: null, pricePerNightCents: NIGHT_CENTS },
            ],
          },
        },
      });
    }
  }, 120_000);

  beforeEach(async () => {
    await clean();
    await prisma.lodge.updateMany({ where: { id: { in: [LODGE_A, LODGE_B] } }, data: { active: true } });
    await clubZone("Pacific/Auckland");
    await setCapacity(LODGE_A, 1);
    await setCapacity(LODGE_B, 0);
    await setCrossLodgeOrder("OWN_LODGE_FIRST");
    for (const id of [LODGE_A, LODGE_B]) await setNightPrice(id, NIGHT_CENTS);
  });

  afterEach(async () => {
    await Promise.allSettled(stillHeld.splice(0).map((letGo) => letGo()));
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    if (clubTime) await clubZone(clubTime.timeZone);
    else await prisma.clubTimeSettings.deleteMany({ where: { id: "default" } });
    if (crossLodgeOrder) await setCrossLodgeOrder(crossLodgeOrder.waitlistCrossLodgeOrder);
    else await prisma.bookingDefaults.deleteMany({ where: { id: "default" } });
    // The suites after this one share the database, and some count every member or lodge in it.
    const mine = { startsWith: PREFIX };
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: mine }, { subjectMemberId: mine }] } });
    await prisma.season.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    await prisma.$disconnect();
  });

  const clubZone = (timeZone: string) =>
    prisma.clubTimeSettings.upsert({ where: { id: "default" }, create: { id: "default", timeZone }, update: { timeZone } });

  /** The night of the 1st is taken, and the nights after it are free. */
  async function samWaitsBehindTheFirstNight(over: Parameters<typeof booking>[1] = {}) {
    await booking(SAM, over);
    await booking(FULL, { checkOut: "2026-09-02", status: "PAID" });
  }

  it("offers the nights left once the club's day has changed, and not at 11:30pm", async () => {
    await samWaitsBehindTheFirstNight();
    at(FIRST_LATE_EVENING);
    await job();
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBeNull();

    at(SECOND_JUST_BEGUN);
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
    expect(await passedOn()).toBe("2026-09-02");
  });

  it("makes one pass a day, so the next party waits for the next day", async () => {
    await setCapacity(LODGE_A, 2);
    await booking(SAM);
    await booking(TIM, { minute: 2 });
    at(SECOND_MORNING);
    await job();
    await job();
    expect([await stored(SAM), await stored(TIM)]).toEqual([OFFERED_FROM_2ND, WAITING]);

    at(THIRD_MORNING);
    await job();
    expect(await stored(TIM)).toBe(OFFERED_FROM_3RD);
  });

  it("tries again on each morning, so a stay with two full nights is offered on the third day", async () => {
    await booking(SAM);
    await booking(FULL, { checkOut: "2026-09-03", status: "PAID" });
    at(SECOND_MORNING);
    await job();
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBe("2026-09-02");

    at(THIRD_MORNING);
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_3RD);
  });

  it("makes one pass, not one for each day, after a day on which the job never ran", async () => {
    await setCapacity(LODGE_A, 2);
    await prisma.waitlistDayPass.create({ data: { lodgeId: LODGE_A, clubDay: day("2026-09-01") } });
    await booking(SAM);
    await booking(TIM, { minute: 2 });
    at(THIRD_MORNING);
    await job();
    await job();
    expect([await stored(SAM), await stored(TIM)]).toEqual([OFFERED_FROM_3RD, WAITING]);
    expect(await passedOn()).toBe("2026-09-03");
  });

  it("keeps to the minimum stay where the lodge counts only the nights left", async () => {
    await prisma.minimumStayPolicy.create({
      data: {
        id: `${LODGE_A}min`, name: "Three nights", startDate: day("2026-08-01"), endDate: day("2026-09-30"),
        triggerDays: [0, 1, 2, 3, 4, 5, 6], minimumNights: 3, active: true, lodgeId: LODGE_A,
      },
    });
    await prisma.waitlistMinimumStayPolicy.create({ data: { lodgeId: LODGE_A, scopeKey: LODGE_A, basis: "NIGHTS_LEFT" } });
    await samWaitsBehindTheFirstNight();
    at(SECOND_MORNING);
    await job();
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBe("2026-09-02");
  });

  it("passes over a party whose own nights have all gone, and offers the next one", async () => {
    await booking(SAM, { guestLeaves: "2026-09-02" });
    await booking(TIM, { minute: 2 });
    at(SECOND_MORNING);
    await job();
    expect(await stored(SAM)).toContain("WAITLISTED 2026-09-01");
    expect(await stored(TIM)).toBe(OFFERED_FROM_2ND);
  });

  it("makes no pass when nobody has both a passed night and a night left", async () => {
    await booking(SAM, { checkOut: "2026-09-02" });
    await booking(TIM, { checkIn: "2026-09-02", checkOut: "2026-09-04" });
    at(SECOND_MORNING);
    await job();
    expect(await stored(SAM)).toContain("CANCELLED");
    expect(await stored(TIM)).toContain("WAITLISTED");
    expect(await passedOn()).toBeNull();
  });

  it("offers a place at another lodge the member would also accept", async () => {
    await setCapacity(LODGE_A, 0);
    await setCapacity(LODGE_B, 1);
    await booking(SAM, { alternate: LODGE_B });
    at(SECOND_MORNING);
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
    expect(await prisma.booking.findUniqueOrThrow({ where: { id: SAM } })).toMatchObject({ waitlistOfferedLodgeId: LODGE_B });
  });

  it("gives each lodge its own offer, whoever has waited longest", async () => {
    await setCapacity(LODGE_B, 1);
    const [first, second] = [`${PREFIX}b1`, `${PREFIX}b2`];
    await booking(first, { lodgeId: LODGE_B, minute: 1 });
    await booking(second, { lodgeId: LODGE_B, minute: 2 });
    await booking(SAM, { minute: 3 });
    at(SECOND_MORNING);
    await job();
    expect([await stored(first), await stored(second), await stored(SAM)]).toEqual([OFFERED_FROM_2ND, WAITING, OFFERED_FROM_2ND]);
  });

  describe.each(["OWN_LODGE_FIRST", "MERGED"] as const)("with the cross-lodge order %s", (order) => {
    beforeEach(async () => {
      await setCrossLodgeOrder(order);
    });

    it.each([
      { own: LODGE_B, other: LODGE_A, first: "the other lodge" },
      { own: LODGE_A, other: LODGE_B, first: "their own lodge" },
    ])("offers a member their own lodge when both have room and $first is searched first", async ({ own, other }) => {
      await setNightPrice(other, 8000);
      await setCapacity(own, 1);
      await setCapacity(other, 1);
      await booking(SAM, { lodgeId: own, alternate: other });
      await booking(FULL, { lodgeId: own, checkOut: "2026-09-02", status: "PAID" });
      at(SECOND_MORNING);
      await job();
      expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
      expect(await offeredElsewhere(SAM)).toBeNull();
      expect([await passedOn(own), await passedOn(other)]).toEqual(["2026-09-02", "2026-09-02"]);
    });

    it("offers the other lodge when the member's own has no room", async () => {
      await setCapacity(LODGE_A, 1);
      await setCapacity(LODGE_B, 1);
      await booking(SAM, { lodgeId: LODGE_B, alternate: LODGE_A });
      await booking(FULL, { lodgeId: LODGE_B, status: "PAID" });
      at(SECOND_MORNING);
      await job();
      expect(await stored(SAM)).toContain("WAITLIST_OFFERED 2026-09-02");
      expect(await offeredElsewhere(SAM)).toBe(LODGE_A);
    });

    it("spends a lodge's search on a member it sent home, unless somebody of its own comes first", async () => {
      await setCapacity(LODGE_B, 1);
      await booking(SAM, { lodgeId: LODGE_B, alternate: LODGE_A });
      await booking(TIM, { minute: 2 });
      at(SECOND_MORNING);
      await job();
      await job();
      expect([await stored(SAM), await offeredElsewhere(SAM)]).toEqual([OFFERED_FROM_2ND, null]);
      expect(await stored(TIM)).toBe(order === "OWN_LODGE_FIRST" ? OFFERED_FROM_2ND : WAITING);

      at(THIRD_MORNING);
      await job();
      expect(await stored(TIM)).toContain("WAITLIST_OFFERED");
    });
  });

  it("puts a member whose offer lapsed in the same run behind one not offered yet", async () => {
    await setCapacity(LODGE_A, 2);
    const zed = `${PREFIX}zed`;
    await booking(SAM, { lapsed: true });
    await booking(TIM, { minute: 2 });
    await booking(zed, { minute: 3 });
    at(SECOND_JUST_BEGUN);
    await job();
    expect([await stored(SAM), await stored(TIM), await stored(zed)]).toEqual([WAITING, OFFERED_FROM_2ND, OFFERED_FROM_2ND]);
  });

  it("goes by the club's day, not the server's", async () => {
    await clubZone("America/Los_Angeles");
    await samWaitsBehindTheFirstNight();
    // Already 2 September in New Zealand and in UTC; 7pm on the 1st at the club.
    at("2026-09-02T02:00:00Z");
    await job();
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBeNull();

    at("2026-09-02T07:00:05Z");
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
  });

  it("reports a failed pass, still serves the other lodges, and tries again on the next run", async () => {
    const elsewhere = `${PREFIX}b1`;
    await setCapacity(LODGE_B, 1);
    await booking(elsewhere, { lodgeId: LODGE_B });
    await samWaitsBehindTheFirstNight();
    at(SECOND_MORNING);
    await failSamsOffer();
    await expect(job()).rejects.toThrow(/^1 daily waitlist pass\(es\) for nights left failed; the next run tries those lodges again\. The rest/);
    expect(await stored(SAM)).toBe(WAITING);
    expect([await passedOn(LODGE_A), await passedOn(LODGE_B)]).toEqual([null, "2026-09-02"]);
    expect(await stored(elsewhere)).toBe(OFFERED_FROM_2ND);

    await dropOfferFault();
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
  });

  it("does not use up the day while the waitlist is switched off", async () => {
    await samWaitsBehindTheFirstNight();
    at(SECOND_MORNING);
    await job(false);
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBeNull();
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
  });

  it("does not use up the day at a lodge that closes while the pass waits for it", async () => {
    await samWaitsBehindTheFirstNight();
    at(SECOND_MORNING);
    // As the lodge route does it: the lodge's key, then the switch.
    const closing = await holding(async (tx) => {
      await acquireLodgeCapacityLock(tx, LODGE_A);
      await tx.lodge.update({ where: { id: LODGE_A }, data: { active: false } });
    });
    const run = job();
    await untilBlockedBy(prisma, [closing.pid]);
    await closing.release();
    await run;
    expect(await stored(SAM)).toBe(WAITING);
    expect(await passedOn()).toBeNull();

    await prisma.lodge.update({ where: { id: LODGE_A }, data: { active: true } });
    await job();
    expect(await stored(SAM)).toBe(OFFERED_FROM_2ND);
  });

  it("makes one offer when two copies of the job overlap", async () => {
    await booking(SAM);
    await booking(TIM, { minute: 2 });
    at(SECOND_MORNING);
    // Both copies are stopped at their read of the days already done, then let
    // on together, so each starts its pass believing the day is unclaimed.
    const lodgeKey = await holding((tx) => acquireLodgeCapacityLock(tx, LODGE_A));
    const daysDone = await holding((tx) => tx.$executeRaw`LOCK TABLE "WaitlistDayPass" IN ACCESS EXCLUSIVE MODE`);
    const runs = Promise.all([job(), job()]);
    await untilBlockedBy(prisma, [daysDone.pid], 2);
    await daysDone.release();
    // One pass waits for the lodge's key, and the other waits for that one.
    await untilBlockedChain(prisma, lodgeKey.pid, 2);
    await lodgeKey.release();
    await runs;
    expect([await stored(SAM), await stored(TIM)]).toEqual([OFFERED_FROM_2ND, WAITING]);
  });
});
