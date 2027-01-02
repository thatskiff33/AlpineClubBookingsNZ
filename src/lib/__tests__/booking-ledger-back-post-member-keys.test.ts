/**
 * ALP-1231 (`INV-LOCK-002`): the back-post takes each credit member's key once,
 * in the one sorted order, after the lodge key and before the payment row. The
 * recording transaction stops at the payment row, so only the locks run.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ inactive: "unusable-currency" })),
}));

import { lockBookingsForBackPost, runBookingLedgerBackPost } from "@/lib/booking-ledger-back-post";

/** A transaction that records each lock it is asked for, over these bookings. `stopAt` refuses the first payment-row lock. */
function recorder(bookings: readonly { id: string; lodgeId: string; memberId: string }[], stopAt: "payment row" | null) {
  const taken: string[] = [];
  const tx = {
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      const rows = /FROM "(Payment|Booking)"/.exec(text)?.[1];
      if (rows) {
        const kind = rows === "Payment" ? "payment row" : "booking row";
        taken.push(`${kind} ${(values[0] as string[]).join(" ")}`);
        // One statement takes them in id order, so two lockers of the same rows cannot deadlock.
        expect(text).toContain('ORDER BY "id" FOR NO KEY UPDATE');
        if (kind === stopAt) throw new Error("stop at the payment row");
        return values.length;
      }
      if (!text.includes("pg_advisory_xact_lock")) return 0;
      if (text.includes("lock(1)")) taken.push("global");
      else if (values.length === 1) taken.push("lodge");
      else taken.push(`member ${String((values[1] as { values: unknown[] }).values[0])}`);
      return 1;
    },
    booking: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => bookings.filter((booking) => where.id.in.includes(booking.id)) },
    // The owner again, and ids a collation would order the other way round.
    memberCredit: { findMany: async () => [{ memberId: "m-c" }, { memberId: "m-b" }, { memberId: "m-a" }, { memberId: "m-Z" }] },
  };
  return { taken, tx };
}

it("locks the owner and every credit member once, sorted, between the lodge key and the payment row", async () => {
  const { taken, tx } = recorder([{ id: "booking-1", lodgeId: "lodge-1", memberId: "m-b" }], "payment row");
  const client = { $transaction: (run: (inner: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;

  const { outcomes } = await runBookingLedgerBackPost({ client, apply: false, bookingIds: ["booking-1"] });

  expect(outcomes[0]).toMatchObject({ reason: "UNEXPECTED_ERROR", detail: expect.stringContaining("stop at the payment row") });
  expect(taken).toEqual(["global", "lodge", "member m-Z", "member m-a", "member m-b", "member m-c", "payment row booking-1"]);
});

it("MUTATION: many bookings together take each kind of lock for all of them before the next kind, and which ones is asked only under the global key (#4521)", async () => {
  const { taken, tx } = recorder([{ id: "a", lodgeId: "lodge-2", memberId: "m-d" }, { id: "b", lodgeId: "lodge-1", memberId: "m-b" }, { id: "c", lodgeId: "lodge-2", memberId: "m-d" }], null);
  const held = await lockBookingsForBackPost(tx as unknown as Prisma.TransactionClient, async () => {
    taken.push("ids read");
    return ["c", "gone", "a", "b"];
  }, () => taken.push("told"));
  expect(held).toEqual(["a", "b", "c"]);
  expect(taken).toEqual(["global", "told", "ids read", "lodge", "lodge", "member m-Z", "member m-a", "member m-b", "member m-c", "member m-d", "payment row a b c", "booking row a b c"]);
});
