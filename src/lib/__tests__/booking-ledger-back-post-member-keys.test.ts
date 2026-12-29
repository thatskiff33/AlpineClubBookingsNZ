/**
 * ALP-1231 (`INV-LOCK-002`): the back-post takes each credit member's key once,
 * in the one sorted order, after the lodge key and before the payment row. The
 * recording transaction stops at the payment row, so only the locks run.
 */
import type { PrismaClient } from "@prisma/client";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ inactive: "unusable-currency" })),
}));

import { runBookingLedgerBackPost } from "@/lib/booking-ledger-back-post";

it("locks the owner and every credit member once, sorted, between the lodge key and the payment row", async () => {
  const taken: string[] = [];
  const tx = {
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      if (text.includes('FROM "Payment"')) {
        taken.push("payment row");
        throw new Error("stop at the payment row");
      }
      if (!text.includes("pg_advisory_xact_lock")) return 0;
      if (text.includes("lock(1)")) taken.push("global");
      else if (values.length === 1) taken.push("lodge");
      else taken.push(`member ${String((values[1] as { values: unknown[] }).values[0])}`);
      return 1;
    },
    booking: {
      findUnique: async () => ({ lodgeId: "lodge-1" }),
      findUniqueOrThrow: async () => ({ memberId: "m-b" }),
    },
    // The owner again, and ids a collation would order the other way round.
    memberCredit: { findMany: async () => [{ memberId: "m-c" }, { memberId: "m-b" }, { memberId: "m-a" }, { memberId: "m-Z" }] },
  };
  const client = { $transaction: (run: (inner: typeof tx) => unknown) => run(tx) } as unknown as PrismaClient;

  const { outcomes } = await runBookingLedgerBackPost({ client, apply: false, bookingIds: ["booking-1"] });

  expect(outcomes[0]).toMatchObject({ reason: "UNEXPECTED_ERROR", detail: expect.stringContaining("stop at the payment row") });
  expect(taken).toEqual(["global", "lodge", "member m-Z", "member m-a", "member m-b", "member m-c", "payment row"]);
});
