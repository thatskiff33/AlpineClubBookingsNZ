/**
 * #5467 (`INV-CAP-048`): an offered place is stored as a notification entry in
 * the offer's own transaction, the waitlist job gives one to any offer without,
 * and entries of ended offers are pruned. Driven through the real job against
 * real PostgreSQL, because what matters is what COMMITS.
 *
 * Sam asks for 10 to 12 September 2026. "Now" is 2 September, 10am at the club.
 * Lodge capacity is 1, and the job makes an offer because Lou's offer has
 * lapsed and Lou is considered last (`INV-CAP-042`), or none when nothing has.
 *
 * The job works across the whole database, so nothing here asserts its counts.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, RACE_TRANSACTION_BUDGET, untilBlockedBy } from "./support/race-lock-waits";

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
const PREFIX = "alp1505";
const LODGE = `${PREFIX}lodge`;
const SAM = `${PREFIX}sam`;
const LOU = `${PREFIX}lou`;
const TIM = `${PREFIX}tim`;

const NOW = new Date("2026-09-01T22:00:00Z");
const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let prisma: PrismaClient;
let notifications: typeof import("@/lib/member-notifications");
let runWaitlistProcessorCron: (typeof import("@/lib/cron-waitlist"))["runWaitlistProcessorCron"];

const job = () => runWaitlistProcessorCron({ isModuleEnabled: () => true });

async function booking(id: string, offer?: { offeredAt: Date; expiresAt: Date }) {
  const checkIn = new Date("2026-09-10T00:00:00Z");
  const checkOut = new Date("2026-09-12T00:00:00Z");
  await prisma.member.upsert({
    where: { id: `${id}m` },
    create: { id: `${id}m`, email: `${id}@example.invalid`, passwordHash: "x", firstName: id, lastName: "Test", ageTier: "ADULT" },
    update: {},
  });
  await prisma.booking.create({
    data: {
      id, memberId: `${id}m`, lodgeId: LODGE, checkIn, checkOut,
      status: offer ? "WAITLIST_OFFERED" : "WAITLISTED",
      waitlistOfferedAt: offer?.offeredAt, waitlistOfferExpiresAt: offer?.expiresAt,
      createdAt: daysAgo(60), totalPriceCents: 10_000, finalPriceCents: 10_000,
      guests: {
        create: [{ firstName: "Guest", lastName: "Test", ageTier: "ADULT", isMember: false, stayStart: checkIn, stayEnd: checkOut, priceCents: 10_000 }],
      },
    },
  });
}

/** An offer whose window is open at `NOW`. */
const open = { offeredAt: daysAgo(1), expiresAt: daysAgo(-1) };
/** An offer whose window has closed, which the job's next run ends and offers on. */
const lapsed = { offeredAt: daysAgo(3), expiresAt: daysAgo(1) };

const entriesOf = (bookingId: string) =>
  prisma.memberNotification.findMany({
    where: { bookingId }, orderBy: { eventAt: "asc" }, select: { id: true, kind: true, eventAt: true, readAt: true },
  });
const entry = (bookingId: string, eventAt: Date, readAt: Date | null = null) =>
  ({ id: `waitlist-offer:${bookingId}:${eventAt.getTime()}`, kind: "waitlist-offer", eventAt, readAt });
const store = (bookingId: string, eventAt: Date, createdAt: Date, kind = "waitlist-offer") =>
  prisma.memberNotification.create({ data: { id: `${kind}:${bookingId}:${eventAt.getTime()}`, kind, bookingId, eventAt, createdAt } });
const offerOf = (id: string) =>
  prisma.booking.findUniqueOrThrow({ where: { id }, select: { status: true, waitlistOfferedAt: true } });

const FAULTY = ["Booking", "OwedNotice", "MemberNotification"] as const;
/** Make this table refuse the rows `when` names, as a real database fault would. */
async function fail(table: (typeof FAULTY)[number], when: string) {
  await prisma.$executeRawUnsafe(
    `CREATE OR REPLACE FUNCTION alp1505_fault() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$ LANGUAGE plpgsql`,
  );
  await prisma.$executeRawUnsafe(
    `CREATE TRIGGER alp1505_fault BEFORE INSERT OR UPDATE ON "${table}" FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION alp1505_fault()`,
  );
}

async function clean() {
  for (const table of FAULTY) await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS alp1505_fault ON "${table}"`);
  await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS alp1505_fault()`);
  const ids = { startsWith: PREFIX };
  await prisma.memberNotification.deleteMany({ where: { bookingId: ids } });
  await prisma.auditLog.deleteMany({ where: { targetId: ids } });
  await prisma.owedNotice.deleteMany({ where: { subjectId: ids } });
  await prisma.bookingEvent.deleteMany({ where: { bookingId: ids } });
  await prisma.bookingGuest.deleteMany({ where: { bookingId: ids } });
  await prisma.booking.deleteMany({ where: { id: ids } });
}

const stillHeld: Array<() => Promise<unknown>> = [];
/** A transaction that locks a table against every reader and writer until `release`. */
async function lockTable(table: "OwedNotice" | "MemberNotification") {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held!: (pid: number) => void;
  const pid = new Promise<number>((resolve) => { held = resolve; });
  const done = prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
    held(await backendPid(tx));
    await released;
  }, RACE_TRANSACTION_BUDGET);
  const letGo = () => { release(); return done; };
  stillHeld.push(letGo);
  return { pid: await Promise.race([pid, done.then(() => pid)]), release: letGo };
}

(RUN ? describe : describe.skip)("a waitlist offer's notification entry (real PostgreSQL)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "member-notifications.realdb.test.ts");
    process.env.DATABASE_URL = URL;
    ({ prisma } = await import("@/lib/prisma"));
    notifications = await import("@/lib/member-notifications");
    ({ runWaitlistProcessorCron } = await import("@/lib/cron-waitlist"));
    await clean();
    await prisma.lodge.upsert({ where: { id: LODGE }, create: { id: LODGE, name: LODGE, slug: LODGE, active: true }, update: { active: true } });
    await prisma.lodgeSettings.upsert({ where: { id: LODGE }, create: { id: LODGE, lodgeId: LODGE, capacity: 1 }, update: { capacity: 1 } });
  }, 120_000);

  beforeEach(async () => {
    await clean();
    vi.setSystemTime(NOW);
  });

  afterEach(async () => {
    await Promise.allSettled(stillHeld.splice(0).map((letGo) => letGo()));
  });

  afterAll(async () => {
    if (!prisma) return;
    await clean();
    const mine = { startsWith: PREFIX };
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: mine }, { subjectMemberId: mine }] } });
    await prisma.lodgeSettings.deleteMany({ where: { lodgeId: mine } });
    await prisma.lodge.deleteMany({ where: { id: mine } });
    await prisma.member.deleteMany({ where: { id: mine } });
    await prisma.$disconnect();
  });

  it("is written once, unread, for the offer the job makes", async () => {
    await booking(LOU, lapsed);
    await booking(SAM);
    await job();

    const offer = await offerOf(SAM);
    expect(offer.status).toBe("WAITLIST_OFFERED");
    // By the offer itself: this run's reconcile came before it.
    expect(await entriesOf(SAM)).toEqual([entry(SAM, offer.waitlistOfferedAt!)]);
    await job();
    expect(await entriesOf(SAM)).toEqual([entry(SAM, offer.waitlistOfferedAt!)]);
  });

  it.each([
    ["the offer's transaction fails after the entry", "OwedNotice", `NEW."subjectId" = '${SAM}'`],
    ["the entry itself cannot be written", "MemberNotification", `NEW."bookingId" = '${SAM}'`],
  ] as const)("stands or falls with the offer: %s", async (_name, table, when) => {
    await booking(LOU, lapsed);
    await booking(SAM);
    await fail(table, when);
    await expect(job()).rejects.toThrow("re-offer pass(es) failed");

    expect((await offerOf(SAM)).status).toBe("WAITLISTED");
    expect(await entriesOf(SAM)).toEqual([]);
  });

  it("is given to an offer that has none, and a read one stays read", async () => {
    await booking(SAM, open);
    await booking(TIM, open);
    await store(TIM, open.offeredAt, NOW);
    await prisma.memberNotification.updateMany({ where: { bookingId: TIM }, data: { readAt: NOW } });
    await job();

    expect(await entriesOf(SAM)).toEqual([entry(SAM, open.offeredAt)]);
    expect(await entriesOf(TIM)).toEqual([entry(TIM, open.offeredAt, NOW)]);
  });

  it("is given to no deleted booking, and to none whose offer is over", async () => {
    await booking(SAM, open);
    await prisma.booking.update({ where: { id: SAM }, data: { deletedAt: NOW } });
    await booking(TIM, open);
    await prisma.booking.update({ where: { id: TIM }, data: { status: "CANCELLED" } });
    await notifications.ensureWaitlistOfferNotifications();

    expect([...(await entriesOf(SAM)), ...(await entriesOf(TIM))]).toEqual([]);
  });

  it("is a new, unread entry when a lapsed place is offered to the same member again", async () => {
    await booking(SAM, lapsed);
    await store(SAM, lapsed.offeredAt, lapsed.offeredAt);
    await prisma.memberNotification.updateMany({ where: { bookingId: SAM }, data: { readAt: NOW } });
    await job();

    const offer = await offerOf(SAM);
    expect(offer).toEqual({ status: "WAITLIST_OFFERED", waitlistOfferedAt: expect.any(Date) });
    expect(offer.waitlistOfferedAt).not.toEqual(lapsed.offeredAt);
    expect(await entriesOf(SAM)).toEqual([entry(SAM, lapsed.offeredAt, NOW), entry(SAM, offer.waitlistOfferedAt!)]);
  });

  it("is one entry when two copies of the reconcile overlap", async () => {
    await booking(SAM, open);
    const table = await lockTable("MemberNotification");
    const runs = Promise.all([notifications.ensureWaitlistOfferNotifications(), notifications.ensureWaitlistOfferNotifications()]);
    // Both have read the offer, and wait to write its entry.
    await untilBlockedBy(prisma, [table.pid], 2);
    await table.release();
    await runs;
    expect(await entriesOf(SAM)).toEqual([entry(SAM, open.offeredAt)]);
  });

  it("is one entry when the reconcile runs while the offer is being made", async () => {
    await booking(LOU, lapsed);
    await booking(SAM);
    // Stopped at the offer pass's owed notices: the offer and its entry are written, not committed.
    // (Lou's lapse owes one too, so that is recorded first, by hand.)
    const { expireStaleOffers } = await import("@/lib/waitlist");
    const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
    const capacity = (beds: number) => prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: beds } });
    await capacity(0);
    await expireStaleOffers(CLUB_FORMAT_TEST);
    await capacity(1);
    const { processWaitlistForDates } = await import("@/lib/waitlist");
    const notices = await lockTable("OwedNotice");
    const pass = processWaitlistForDates(
      { checkIn: new Date("2026-09-10T00:00:00Z"), checkOut: new Date("2026-09-12T00:00:00Z"), lodgeId: LODGE },
      CLUB_FORMAT_TEST,
    );
    await untilBlockedBy(prisma, [notices.pid], 1);
    await notifications.ensureWaitlistOfferNotifications();
    await notices.release();
    const { offeredBookingId } = await pass;
    await notifications.ensureWaitlistOfferNotifications();

    const offer = await offerOf(offeredBookingId!);
    expect(await entriesOf(offeredBookingId!)).toEqual([entry(offeredBookingId!, offer.waitlistOfferedAt!)]);
  });

  it("is pruned 30 days on, once its booking no longer holds that offer", async () => {
    const gone = `${PREFIX}gone`;
    await booking(SAM, open);
    await store(SAM, daysAgo(40), daysAgo(31)); // an earlier offer, long over
    await store(SAM, daysAgo(35), daysAgo(29)); // over, and not yet old enough
    await booking(TIM, { offeredAt: daysAgo(45), expiresAt: daysAgo(-5) });
    await store(TIM, daysAgo(45), daysAgo(45)); // still open after a long window
    await booking(LOU, { offeredAt: daysAgo(50), expiresAt: daysAgo(2) });
    await store(LOU, daysAgo(50), daysAgo(50)); // past its deadline, and not yet lapsed
    await store(gone, daysAgo(40), daysAgo(40)); // its booking was deleted
    await store(gone, daysAgo(40), daysAgo(40), "a-later-release-kind");
    await notifications.pruneWaitlistOfferNotifications();

    expect((await entriesOf(SAM)).map(({ eventAt }) => eventAt)).toEqual([daysAgo(35)]);
    expect(await entriesOf(TIM)).toHaveLength(1);
    expect(await entriesOf(LOU)).toHaveLength(1);
    expect((await entriesOf(gone)).map(({ kind }) => kind)).toEqual(["a-later-release-kind"]);
  });

  it("is kept up even in a run that fails at the end of its work", async () => {
    await booking(TIM, open);
    await store(TIM, daysAgo(60), daysAgo(60));
    await booking(LOU, lapsed);
    await booking(SAM);
    await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 2 } });
    await fail("Booking", `NEW.id = '${SAM}' AND NEW.status = 'WAITLIST_OFFERED'`);
    try {
      await expect(job()).rejects.toThrow("re-offer pass(es) failed");
    } finally {
      await prisma.lodgeSettings.update({ where: { id: LODGE }, data: { capacity: 1 } });
    }
    expect(await entriesOf(TIM)).toEqual([entry(TIM, open.offeredAt)]);
  });

  it("stops neither the prune nor the waitlist's own work when it cannot be written", async () => {
    await booking(TIM, { offeredAt: daysAgo(3), expiresAt: daysAgo(-1) });
    await store(TIM, daysAgo(60), daysAgo(60));
    await booking(LOU, lapsed);
    await booking(SAM);
    await fail("MemberNotification", `NEW."bookingId" = '${TIM}'`);
    await job();

    expect(await entriesOf(TIM)).toEqual([]);
    expect((await offerOf(SAM)).status).toBe("WAITLIST_OFFERED");
  });
});
