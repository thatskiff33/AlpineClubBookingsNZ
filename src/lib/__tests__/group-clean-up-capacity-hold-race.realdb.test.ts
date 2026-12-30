/**
 * ALP-1190 (`INV-PAY-033`): the group clean-up cancelling a joiner as something
 * moves them on, on real PostgreSQL.
 *
 * The clean-up judges its joiners from one read and cancels them one write at a
 * time, under `lock(1)`. An officer's capacity hold takes only the lodge's key, so
 * neither waits for the other. Two things keep them right, and both rest on
 * PostgreSQL re-reading a row it had to wait for, which a mock can only imitate:
 *
 *  - the clean-up's write matches a joiner only while they still stand where it
 *    judged them (`groupPlaceUnchangedWhere`), so a hold saved in between keeps them;
 *  - the hold's write matches only a booking still waiting for payment, so an
 *    officer who loses to the clean-up is told so, not that the hold is placed.
 *
 * Releasing a hold takes the lodge's key too (ALP-1288), so again only the row
 * orders it against the clean-up. Its write matches only the status and hold it
 * read (ALP-1195), so a release that loses to a change saved without that key is
 * refused, and never audited as "the beds are bookable again".
 *
 * Neither order is hoped for. A third connection holds the joiner's row, which
 * stops no read: each writer makes up its mind and then queues to write, one at a
 * time (seen through `pg_blocking_pids`), and PostgreSQL lets them through in that
 * order once the row is let go.
 *
 * The organiser's cancel, unlike the clean-up, must queue on the lodge key
 * before the row. Its cases enable bed allocation and stub email and waitlist
 * dispatch after commit. The route runs with a test session. Ordinary
 * Vitest runs skip it. Reads ONLY `CONCURRENCY_RACE_DATABASE_URL` and owns and
 * cleans its `race-alp1190-` fixtures. The `realdb-all` job runs it in a shard.
 */
import { NextRequest } from "next/server";
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import { FROZEN_TEST_CLOCK_BASE_ISO } from "@/lib/__tests__/helpers/clock";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { backendPid, raiseRaceTransactionBudget, untilBlockedBy } from "./support/race-lock-waits";
import { releaseOnDisconnect } from "./support/release-on-disconnect";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const OFFICER_ID = "race-alp1190-officer";

vi.mock("@/lib/session-guards", () => ({
  requireAdmin: async () => ({ ok: true, session: { user: { id: "race-alp1190-officer" } } }),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const LODGE_ID = "race-alp1190-lodge";
const ROOM_ID = "race-alp1197-room";
const BED_ID = "race-alp1197-bed";
const ORGANISER_BOOKING_ID = "race-alp1190-organiser-booking";
const GROUP_ID = "race-alp1190-group";
const JOINER_ID = "race-alp1190-joiner";
const OTHER_JOINER_ID = "race-alp1190-other-joiner";
const BOOKING_IDS = [JOINER_ID, OTHER_JOINER_ID, ORGANISER_BOOKING_ID];
const CHECK_IN = new Date("2027-08-01T00:00:00.000Z");
const CHECK_OUT = new Date("2027-08-03T00:00:00.000Z");
const LONG_AGO = new Date(Date.parse(FROZEN_TEST_CLOCK_BASE_ISO) - 30 * 86_400_000);
const RACE_TEST_TIMEOUT_MS = 60_000;

let prisma: (typeof import("@/lib/prisma"))["prisma"];
let reapStaleGroupSettlements: (typeof import("@/lib/cron-group-settlement-reaper"))["reapStaleGroupSettlements"];
let holdRoute: typeof import("@/app/api/admin/bookings/[id]/capacity-hold/route");
let rowHolderClient: PrismaClient;
let observerClient: PrismaClient;
let cancelledEmail: MockInstance<(typeof import("@/lib/email"))["sendGroupJoinCancelledEmail"]>;
let restoreBudget = () => {};

(RUN ? describe : describe.skip)(
  "the group clean-up cancels a joiner as an officer holds their beds - real PostgreSQL (ALP-1190)",
  { timeout: RACE_TEST_TIMEOUT_MS },
  () => {
    async function deleteFixtures() {
      await prisma.auditLog.deleteMany({ where: { entityId: { in: BOOKING_IDS } } });
      await prisma.groupBookingSettlement.deleteMany({ where: { groupBookingId: GROUP_ID } });
      await prisma.groupBooking.deleteMany({ where: { id: GROUP_ID } });
      await prisma.bookingEvent.deleteMany({ where: { bookingId: { in: BOOKING_IDS } } });
      for (const id of BOOKING_IDS) await prisma.booking.deleteMany({ where: { id } });
      await prisma.lodgeBed.deleteMany({ where: { id: BED_ID } });
      await prisma.lodgeRoom.deleteMany({ where: { id: ROOM_ID } });
      await prisma.lodgeSettings.deleteMany({ where: { lodgeId: LODGE_ID } });
      await prisma.lodge.deleteMany({ where: { id: LODGE_ID } });
      await prisma.member.deleteMany({ where: { id: OFFICER_ID } });
    }

    const booking = (id: string, status: "CONFIRMED" | "PAYMENT_PENDING", cents: number) => ({
      id, memberId: OFFICER_ID, lodgeId: LODGE_ID, checkIn: CHECK_IN, checkOut: CHECK_OUT, status, totalPriceCents: cents, finalPriceCents: cents,
    });

    /** Backdates a joiner. The trigger keeps `groupPlaceSince` to itself, so it is off for this one write. */
    async function standsSince(id: string, since: { groupPlaceSince: Date | null; updatedAt: Date }) {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        await tx.booking.update({ where: { id }, data: since });
      });
    }
    const stamped = () => standsSince(JOINER_ID, { groupPlaceSince: LONG_AGO, updatedAt: new Date() });
    /** As a joiner stood before the column was added. */
    const notStampedYet = () => standsSince(JOINER_ID, { groupPlaceSince: null, updatedAt: LONG_AGO });

    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "group clean-up capacity hold");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      // The route passes no options, and queues here for as long as the clean-up takes to get to its write.
      restoreBudget = raiseRaceTransactionBudget(prisma);
      ({ reapStaleGroupSettlements } = await import("@/lib/cron-group-settlement-reaper"));
      holdRoute = await import("@/app/api/admin/bookings/[id]/capacity-hold/route");

      const [{ PrismaClient: SeparatePrismaClient }, { createPrismaPgAdapter }] = await Promise.all([
        import("@prisma/client"),
        import("@/lib/prisma-adapter"),
      ]);
      const separateClient = (applicationName: string) => {
        const url = new URL(RACE_DB_URL);
        url.searchParams.set("connection_limit", "1");
        url.searchParams.set("application_name", applicationName);
        return releaseOnDisconnect(new SeparatePrismaClient<Prisma.PrismaClientOptions>({ adapter: createPrismaPgAdapter(url.toString()) }));
      };
      rowHolderClient = separateClient("race-alp1190-row-holder");
      observerClient = separateClient("race-alp1190-observer");
      await Promise.all([rowHolderClient.$connect(), observerClient.$connect()]);
    }, RACE_TEST_TIMEOUT_MS);

    beforeEach(async () => {
      await deleteFixtures();
      const email = await import("@/lib/email");
      cancelledEmail = vi.spyOn(email, "sendGroupJoinCancelledEmail").mockResolvedValue(undefined);

      await prisma.member.create({
        data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Race", lastName: "Officer", ageTier: "ADULT" },
      });
      await prisma.lodge.create({ data: { id: LODGE_ID, name: "Race ALP-1190 Lodge", slug: "race-alp1190" } });
      await prisma.booking.create({ data: booking(ORGANISER_BOOKING_ID, "CONFIRMED", 0) });
      await prisma.groupBooking.create({
        data: { id: GROUP_ID, organiserBookingId: ORGANISER_BOOKING_ID, organiserMemberId: OFFICER_ID, joinCode: "RACEALP1190", paymentMode: "ORGANISER_PAYS" },
      });
      // A payment that failed long ago: every joiner's time is up.
      await prisma.groupBookingSettlement.create({
        data: { groupBookingId: GROUP_ID, source: "STRIPE", status: "FAILED", amountCents: 9_000, updatedAt: LONG_AGO },
      });
      for (const id of [JOINER_ID, OTHER_JOINER_ID]) {
        await prisma.booking.create({ data: { ...booking(id, "PAYMENT_PENDING", 4_500), parentBookingId: ORGANISER_BOOKING_ID, organiserSettled: true, createdAt: LONG_AGO } });
        await standsSince(id, { groupPlaceSince: LONG_AGO, updatedAt: LONG_AGO });
      }
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      if (!prisma) return;
      restoreBudget();
      await deleteFixtures();
      await Promise.all([rowHolderClient?.$disconnect(), observerClient?.$disconnect()]);
    });

    const cleanUp = () => reapStaleGroupSettlements(new Date());
    const placesAHold = async () => {
      const response = await holdRoute.POST(
        new NextRequest(`http://localhost/api/admin/bookings/${JOINER_ID}/capacity-hold`, { method: "POST" }),
        { params: Promise.resolve({ id: JOINER_ID }) },
      );
      return { status: response.status, body: await response.json() };
    };
    // Awaited inside: a Prisma call does not start until something waits for it.
    const saves = (data: Parameters<typeof prisma.booking.update>[0]["data"]) => async () => {
      await prisma.booking.update({ where: { id: JOINER_ID }, data, select: { id: true } });
    };
    const savesArrivalTime = saves({ expectedArrivalTime: "18:30" });

    /**
     * The first writer waits for the row. The second queues behind the row
     * holder or behind the first writer's lodge key.
     */
    async function writeInOrder<First, Second>(first: () => Promise<First>, second: () => Promise<Second>): Promise<[First, Second]> {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let holding!: (pid: number) => void;
      const held = new Promise<number>((resolve) => { holding = resolve; });
      const holder = rowHolderClient.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Booking" WHERE "id" = ${JOINER_ID} FOR UPDATE`;
          holding(await backendPid(tx));
          await released;
        },
        { maxWait: 10_000, timeout: 30_000 },
      );
      const holderPid = await Promise.race([held, holder.then(() => { throw new Error("the row was never held"); })]);
      const running: Array<Promise<unknown>> = [];
      try {
        running.push(first());
        const [firstPid] = await untilBlockedBy(observerClient, [holderPid]);
        running.push(second());
        await untilBlockedBy(observerClient, [holderPid, firstPid!], 2);
      } finally {
        release();
        await holder;
        await Promise.allSettled(running);
      }
      return (await Promise.all(running)) as [First, Second];
    }

    const joiner = () =>
      prisma.booking.findUniqueOrThrow({
        where: { id: JOINER_ID },
        select: { status: true, adminCapacityHoldAt: true, adminCapacityHoldByMemberId: true, groupPlaceSince: true },
      });
    const statusOf = async (id: string) => (await prisma.booking.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;
    /** Everyone told or recorded as cancelled: the events, and who was emailed. */
    const cancelledForSomeone = async () => ({
      events: (await prisma.bookingEvent.findMany({ where: { bookingId: { in: BOOKING_IDS }, type: "CANCELLED" }, select: { bookingId: true } })).map((event) => event.bookingId),
      emailed: cancelledEmail.mock.calls.map(([params]) => (params.bookingContext as { bookingId: string }).bookingId),
    });
    const holdAudits = () => prisma.auditLog.count({ where: { entityId: JOINER_ID, action: { startsWith: "booking.admin_capacity_hold" } } });

    it.each([
      ["payment", { status: "PAID" }],
      ["confirmation", { status: "CONFIRMED" }],
      ["a replacement hold", { adminCapacityHoldAt: new Date() }],
      ["a change of holder", { adminCapacityHoldByMemberId: null }],
      ["soft deletion", { deletedAt: new Date() }],
    ] as const)("refuses release without an audit when %s wins after the read", async (_change, change) => {
      const hold = { adminCapacityHoldAt: LONG_AGO, adminCapacityHoldByMemberId: OFFICER_ID };
      await saves(hold)();

      const [, response] = await writeInOrder(saves(change), () => holdRoute.DELETE(
        new NextRequest(`http://localhost/api/admin/bookings/${JOINER_ID}/capacity-hold`, { method: "DELETE" }),
        { params: Promise.resolve({ id: JOINER_ID }) },
      ));

      expect(response.status).toBe(409);
      expect(await prisma.booking.findUniqueOrThrow({ where: { id: JOINER_ID } })).toMatchObject({ ...hold, ...change });
      expect(await holdAudits()).toBe(0);
    });

    it.each(["cancel", "hold"] as const)("whole group cancellation against a hold: %s first, no deadlock", async (first) => {
      await prisma.booking.delete({ where: { id: OTHER_JOINER_ID } });
      await prisma.lodgeSettings.create({ data: { id: LODGE_ID, lodgeId: LODGE_ID, capacity: 10 } });
      await prisma.lodgeRoom.create({ data: { id: ROOM_ID, lodgeId: LODGE_ID, name: "Group room" } });
      await prisma.lodgeBed.create({ data: { id: BED_ID, roomId: ROOM_ID, name: "Bunk", bedType: "SINGLE", sortOrder: 0 } });
      const guest = await prisma.bookingGuest.create({
        data: { bookingId: JOINER_ID, firstName: "Race", lastName: "Joiner", ageTier: "ADULT", stayStart: CHECK_IN, stayEnd: CHECK_OUT, priceCents: 0 },
      });
      await prisma.bedAllocation.create({
        data: { bookingId: JOINER_ID, bookingGuestId: guest.id, roomId: ROOM_ID, bedId: BED_ID, stayDate: CHECK_IN },
      });
      vi.spyOn(await import("@/lib/email"), "sendBookingCancelledEmail").mockResolvedValue(undefined);
      const modules = await import("@/lib/admin-modules");
      const enabled = modules.isEffectiveModuleEnabled;
      vi.spyOn(modules, "isEffectiveModuleEnabled").mockImplementation((key, db) => key === "bedAllocation" ? Promise.resolve(true) : enabled(key, db));
      const errors = vi.spyOn((await import("@/lib/logger")).default, "error");
      vi.spyOn(await import("@/lib/waitlist"), "processWaitlistForDates").mockResolvedValue({ offeredBookingId: null });
      const { settleGroupBookingOnOrganiserCancel } = await import("@/lib/group-cancel");
      const cancel = () => settleGroupBookingOnOrganiserCancel(ORGANISER_BOOKING_ID, OFFICER_ID, "127.0.0.1", CLUB_FORMAT_TEST, 6);
      const hold = first === "cancel" ? (await writeInOrder(cancel, placesAHold))[1] : (await writeInOrder(placesAHold, cancel))[0];

      expect(errors.mock.calls).toEqual([]);
      if (first === "cancel") {
        expect(hold.status).toBe(409);
        expect(hold.body.error).toContain("the hold was not placed");
      } else {
        expect(hold).toMatchObject({ status: 200, body: { success: true } });
      }
      expect(await holdAudits()).toBe(first === "cancel" ? 0 : 1);
      await expect.poll(() => prisma.auditLog.count({ where: { entityId: JOINER_ID, action: "booking.cancel" } })).toBe(1);
      expect(await prisma.groupBooking.findUniqueOrThrow({ where: { id: GROUP_ID } })).toMatchObject({ status: "CANCELLED" });
      expect(await joiner()).toMatchObject({ status: "CANCELLED", adminCapacityHoldAt: null, adminCapacityHoldByMemberId: null });
      expect(await prisma.bedAllocation.count({ where: { bookingId: JOINER_ID } })).toBe(0);
      expect(await prisma.bookingEvent.count({ where: { bookingId: JOINER_ID, type: "CANCELLED" } })).toBe(1);
    });

    describe("something moves the joiner on after the clean-up has read them", () => {
      it.each([
        ["a joiner the database has timed", stamped],
        ["a joiner not saved since the time was added", notStampedYet],
      ])("an officer's hold is kept, with the joiner: %s", async (_joiner, stands) => {
        await stands();

        const [hold, run] = await writeInOrder(placesAHold, cleanUp);

        expect(hold).toMatchObject({ status: 200, body: { success: true } });
        expect(await joiner()).toMatchObject({
          status: "PAYMENT_PENDING",
          adminCapacityHoldAt: new Date(hold.body.adminCapacityHoldAt),
          adminCapacityHoldByMemberId: OFFICER_ID,
        });
        // The other joiner's time was up and nothing moved them: the run counts, records and emails only them.
        expect(await statusOf(OTHER_JOINER_ID)).toBe("CANCELLED");
        expect(run).toMatchObject({ expiredSettlements: 1, cancelledChildBookings: 1 });
        expect(await cancelledForSomeone()).toEqual({ events: [OTHER_JOINER_ID], emailed: [OTHER_JOINER_ID] });
      });

      it("a run whose only joiner is held cancels, counts and sends nothing", async () => {
        await prisma.booking.update({ where: { id: OTHER_JOINER_ID }, data: { status: "CANCELLED" } });

        const [hold, run] = await writeInOrder(placesAHold, cleanUp);

        expect(hold.status).toBe(200);
        expect(run).toMatchObject({ expiredSettlements: 0, cancelledChildBookings: 0 });
        expect(await joiner()).toMatchObject({ status: "PAYMENT_PENDING", adminCapacityHoldByMemberId: OFFICER_ID });
        expect(await cancelledForSomeone()).toEqual({ events: [], emailed: [] });
      });

      it("a free place's first charge keeps the joiner too", async () => {
        await prisma.booking.update({ where: { id: JOINER_ID }, data: { finalPriceCents: 0 } });
        await stamped();
        await writeInOrder(saves({ finalPriceCents: 4_500 }), cleanUp);
        expect(await statusOf(JOINER_ID)).toBe("PAYMENT_PENDING");
      });
    });

    // No race is left here: while a review is open the clean-up never queues to write (ALP-1350).
    it("a joiner whose review is open is left alone, and an officer's approval then starts their wait again", async () => {
      await prisma.booking.update({ where: { id: JOINER_ID }, data: { adminReviewStatus: "PENDING" } });
      await stamped();

      await expect(cleanUp()).resolves.toMatchObject({ cancelledChildBookings: 1 });
      expect([await statusOf(JOINER_ID), await statusOf(OTHER_JOINER_ID)]).toEqual(["PAYMENT_PENDING", "CANCELLED"]);

      const approvedFrom = new Date();
      await saves({ adminReviewStatus: "APPROVED" })();
      await expect(cleanUp()).resolves.toMatchObject({ cancelledChildBookings: 0 });
      const approved = await joiner();
      expect(approved.status).toBe("PAYMENT_PENDING");
      expect(approved.groupPlaceSince!.getTime()).toBeGreaterThanOrEqual(approvedFrom.getTime());
    });

    describe("nothing moves the joiner on", () => {
      it.each([
        ["a joiner the database has timed", stamped],
        ["a joiner not saved since the time was added", notStampedYet],
      ])("an arrival time saved after the clean-up has read them does not keep them: %s", async (_joiner, stands) => {
        await stands();

        const [, run] = await writeInOrder(savesArrivalTime, cleanUp);

        expect(run).toMatchObject({ cancelledChildBookings: 2 });
        expect(await statusOf(JOINER_ID)).toBe("CANCELLED");
      });

      // The write compares a time for equality, and a database clock is finer than a JavaScript one.
      it.each([
        ["timed", "2026-06-01 09:15:27.123456", "2026-06-01 09:15:27.987654"],
        ["not timed yet", null, "2026-06-01 09:15:27.999987"],
      ])("a time the database wrote to the microsecond still matches: %s", async (_which, groupPlaceSince, updatedAt) => {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
          await tx.$executeRaw`UPDATE "Booking" SET "groupPlaceSince" = ${groupPlaceSince}::timestamp, "updatedAt" = ${updatedAt}::timestamp WHERE "id" = ${JOINER_ID}`;
        });

        await expect(cleanUp()).resolves.toMatchObject({ cancelledChildBookings: 2 });
        expect(await statusOf(JOINER_ID)).toBe("CANCELLED");
      });
    });

    it("the clean-up writes first: the officer is told the hold was not placed, and nothing says it was", async () => {
      const [run, hold] = await writeInOrder(cleanUp, placesAHold);

      expect(run).toMatchObject({ cancelledChildBookings: 2 });
      expect(hold.status).toBe(409);
      expect(hold.body.error).toContain("the hold was not placed");
      expect(await joiner()).toMatchObject({ status: "CANCELLED", adminCapacityHoldAt: null, adminCapacityHoldByMemberId: null });
      expect(await holdAudits()).toBe(0);
    });
  },
);
