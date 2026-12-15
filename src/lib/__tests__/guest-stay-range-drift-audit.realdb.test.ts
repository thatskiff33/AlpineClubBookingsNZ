import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";

/**
 * The stay-range drift audit against real PostgreSQL (`INV-DATE-012`): the
 * pre-#5821 shape (nights 10, 11, 12 stored as 10 to 12) is listed, a correct
 * contiguous or sparse guest is not, a guest with no nights is skipped, and a
 * cancelled, deleted booking is still read. The database is shared with other
 * suites, so assertions read only this file's prefixed rows.
 */
const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-stayrange-";
let db: PrismaClient;
let audit: typeof import("@/lib/guest-stay-range-drift-audit").auditGuestStayRangeDrift;
let readOnly: typeof import("@/lib/read-only-snapshot").withReadOnlySnapshot;

const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

/** One booking with one guest: its stored range and its night rows. */
const GUESTS: Record<
  string,
  { stored: [string, string]; nights: string[]; cancelled?: boolean }
> = {
  // The #5821 defect: the last night read was 11, so the range stops at 12.
  drifted: { stored: ["2026-07-10", "2026-07-12"], nights: ["2026-07-10", "2026-07-11", "2026-07-12"] },
  correct: { stored: ["2026-07-10", "2026-07-13"], nights: ["2026-07-10", "2026-07-11", "2026-07-12"] },
  // A gap is not drift: the range is the envelope, nights 10 and 12 only.
  sparse: { stored: ["2026-07-10", "2026-07-13"], nights: ["2026-07-10", "2026-07-12"] },
  no_nights: { stored: ["2026-07-10", "2026-07-12"], nights: [] },
  cancelled: {
    stored: ["2026-07-10", "2026-07-11"],
    nights: ["2026-07-10", "2026-07-11"],
    cancelled: true,
  },
};

(RUN ? describe : describe.skip)("guest stay-range drift audit in PostgreSQL (INV-DATE-012)", () => {
  beforeAll(async () => {
    assertSafeRaceDbUrl(URL, "Guest stay-range drift audit");
    process.env.DATABASE_URL = URL;
    ({ prisma: db } = await import("@/lib/prisma"));
    ({ auditGuestStayRangeDrift: audit } = await import("@/lib/guest-stay-range-drift-audit"));
    ({ withReadOnlySnapshot: readOnly } = await import("@/lib/read-only-snapshot"));

    await db.lodge.create({ data: { id: PREFIX + "lodge", name: "Fixture lodge", slug: PREFIX + "lodge" } });
    await db.member.create({
      data: {
        id: PREFIX + "member",
        firstName: "Fixture",
        lastName: "Member",
        email: "stay-range-drift-audit@example.invalid",
        passwordHash: "not-a-password",
      },
    });
    for (const [name, guest] of Object.entries(GUESTS)) {
      await db.booking.create({
        data: {
          id: PREFIX + name,
          memberId: PREFIX + "member",
          lodgeId: PREFIX + "lodge",
          status: guest.cancelled ? "CANCELLED" : "CONFIRMED",
          deletedAt: guest.cancelled ? day("2026-07-01") : null,
          checkIn: day("2026-07-10"),
          checkOut: day("2026-07-14"),
          totalPriceCents: 30000,
          finalPriceCents: 30000,
        },
      });
      await db.bookingGuest.create({
        data: {
          id: `${PREFIX}guest-${name}`,
          bookingId: PREFIX + name,
          firstName: "Fixture",
          lastName: name,
          ageTier: "ADULT",
          stayStart: day(guest.stored[0]),
          stayEnd: day(guest.stored[1]),
          priceCents: 10000,
          // Written in no particular order, as a single-row repair could leave them.
          nights: { create: [...guest.nights].reverse().map((night) => ({ stayDate: day(night) })) },
        },
      });
    }
  }, 30_000);

  afterAll(async () => {
    if (!db) return;
    await db.booking.deleteMany({ where: { id: { startsWith: PREFIX } } });
    await db.member.deleteMany({ where: { id: PREFIX + "member" } });
    await db.lodge.deleteMany({ where: { id: PREFIX + "lodge" } });
  });

  it("lists exactly the two drifted guests, with both ranges, and skips the guest without nights", async () => {
    const result = await audit({ db });
    const ours = result.drifted.filter((row) => row.bookingId.startsWith(PREFIX));

    expect(ours).toEqual([
      {
        reference: expect.any(String),
        bookingId: PREFIX + "cancelled",
        guestId: `${PREFIX}guest-cancelled`,
        status: "CANCELLED",
        deleted: true,
        stored: { stayStart: "2026-07-10", stayEnd: "2026-07-11" },
        fromNights: { stayStart: "2026-07-10", stayEnd: "2026-07-12" },
      },
      {
        reference: expect.any(String),
        bookingId: PREFIX + "drifted",
        guestId: `${PREFIX}guest-drifted`,
        status: "CONFIRMED",
        deleted: false,
        stored: { stayStart: "2026-07-10", stayEnd: "2026-07-12" },
        fromNights: { stayStart: "2026-07-10", stayEnd: "2026-07-13" },
      },
    ]);
    expect(result.guestsChecked).toBeGreaterThanOrEqual(Object.keys(GUESTS).length);
    expect(result.guestsWithoutNights).toBeGreaterThanOrEqual(1);

    // The audit changed nothing it read.
    const drifted = await db.bookingGuest.findUniqueOrThrow({ where: { id: `${PREFIX}guest-drifted` } });
    expect(drifted.stayEnd).toEqual(day("2026-07-12"));
  });

  it("pages by two without losing or repeating a guest across a page boundary", async () => {
    // Without `skip: 1` each page re-reads the previous page's last guest, so
    // every guest after the first in the table would be counted twice; two
    // drifted guests guarantee at least one of them is not first.
    const byTwo = await audit({ db, pageSize: 2 });
    const ours = byTwo.drifted.filter((row) => row.bookingId.startsWith(PREFIX));
    expect(ours.map((row) => row.guestId)).toEqual([
      `${PREFIX}guest-cancelled`,
      `${PREFIX}guest-drifted`,
    ]);
    const guestIds = byTwo.drifted.map((row) => row.guestId);
    expect(new Set(guestIds).size).toBe(guestIds.length);
  });

  it("runs the audit's own reads in a read-only repeatable-read snapshot", async () => {
    // Wrap the client so the audit's first guest read reports the state of the
    // transaction it actually runs in, rather than testing the opener alone.
    const seen: Array<{ readOnly: string; isolation: string }> = [];
    const watched = {
      $transaction: (run: (tx: Prisma.TransactionClient) => Promise<unknown>, bounds: object) =>
        db.$transaction(
          (tx) =>
            run(
              new Proxy(tx, {
                get(target, property, receiver) {
                  if (property !== "bookingGuest") return Reflect.get(target, property, receiver);
                  return {
                    findMany: async (args: Prisma.BookingGuestFindManyArgs) => {
                      const [ro] = await tx.$queryRaw<Array<{ transaction_read_only: string }>>`SHOW transaction_read_only`;
                      const [iso] = await tx.$queryRaw<Array<{ transaction_isolation: string }>>`SHOW transaction_isolation`;
                      seen.push({ readOnly: ro!.transaction_read_only, isolation: iso!.transaction_isolation });
                      return tx.bookingGuest.findMany(args);
                    },
                  };
                },
              }),
            ),
          bounds,
        ),
    } as unknown as PrismaClient;

    await audit({ db: watched });
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen.map((state) => JSON.stringify(state)))).toEqual(
      new Set([JSON.stringify({ readOnly: "on", isolation: "repeatable read" })]),
    );
  });

  it("refuses a write inside the snapshot (SQLSTATE 25006)", async () => {
    const refusal = await readOnly(db, (tx) =>
      tx.bookingGuest.update({
        where: { id: `${PREFIX}guest-drifted` },
        data: { stayEnd: day("2026-07-13") },
      }),
    ).catch((error: unknown) => error);
    expect(JSON.stringify(refusal, Object.getOwnPropertyNames(refusal ?? {}))).toContain("25006");
  });
});
