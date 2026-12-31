/**
 * The owner's back-post run as a whole (#4521): which acknowledgements it says
 * name no booking, and that the runbook's last census can open once a
 * disagreement is signed off. One booking's own post is proven on PostgreSQL in
 * `booking-ledger-back-post.realdb.test.ts`.
 */
import { readFileSync } from "node:fs";

import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/club-format-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/club-format-settings")),
  getClubFormat: vi.fn(async () => ({ currencyCode: "NZD" })),
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  resolveBookingMoneyPostingContext: vi.fn(async () => ({ inactive: "unusable-currency" })),
}));

import { runBookingLedgerBackPost } from "@/lib/booking-ledger-back-post";
import { backPostNeedsAttention } from "@/lib/booking-ledger-back-post-report";
import type { BookingLedgerEvaluation } from "@/lib/booking-ledger-projection-census";
import { draftBookingLedgerAcknowledgements, summarizeBookingLedgerCensus } from "@/lib/booking-ledger-projection-census-report";

const signed = (bookingId: string) => ({ bookingId, identity: "CAPTURED" as const, cents: 5_000, reference: "signed off" });

describe("an acknowledgement for a booking that is not there", () => {
  /** A club whose bookings are all gone by the time each one's transaction looks for it. */
  const client = (ids: readonly string[]) =>
    ({
      booking: { findMany: async ({ where }: { where: { id?: { gt: string } } }) => ids.filter((id) => !where.id || id > where.id.gt).map((id) => ({ id })) },
      $transaction: (run: (tx: unknown) => unknown) => run({ $executeRaw: async () => 1, booking: { findUnique: async () => null } }),
    }) as unknown as PrismaClient;
  const run = (options: { limit?: number; bookingIds?: string[] } = {}) =>
    runBookingLedgerBackPost({ client: client(["b-1", "b-2"]), apply: false, acknowledgements: [signed("missing")], ...options });

  it("fails a run over every booking, and names the entry", async () => {
    const result = await run();
    expect(result.outcomes.map((outcome) => outcome.bookingId)).toEqual(["b-1", "b-2"]);
    expect(result.acknowledgementsNotFound).toEqual([signed("missing")]);
    expect(backPostNeedsAttention(result)).toBe(true);
  });

  it.each([{ limit: 2 }, { bookingIds: ["b-1"] }])("is not looked for in a partial run (%o)", async (options) => {
    const result = await run(options);
    expect(result.acknowledgementsNotFound).toEqual([]);
    expect(backPostNeedsAttention(result)).toBe(false);
  });
});

describe("the runbook's last census, after a disagreement is signed off", () => {
  const evaluation: BookingLedgerEvaluation = {
    bookingId: "b", lineCount: 1, coverage: [], bookingClass: null, bookingInstances: [], integrity: [],
    identities: [{ identity: "CAPTURED", status: "DISAGREE", columnCents: 25_000, ledgerCents: 20_000, deltaCents: 5_000, explainedBy: [] }],
    info: { unkeyedLines: 0, retainedCollectedCents: 0, ibUnallocatedAppliedCredit: null, groupSettlementUnpostable: null },
  };
  const verdict = (entries: Parameters<typeof summarizeBookingLedgerCensus>[2]) => summarizeBookingLedgerCensus([evaluation], null, entries).verdict;

  it("stays closed on the draft alone, which never holds one, and opens with the signed entry copied in", () => {
    const { entries } = draftBookingLedgerAcknowledgements(summarizeBookingLedgerCensus([evaluation], null));
    expect(verdict(entries)).toBe("GATE_CLOSED");
    expect(verdict([...entries, signed("b")])).toBe("GATE_OPEN");
  });

  it("the guide says to copy the signed entries in between the draft and that census, in both runs", () => {
    const guide = readFileSync("docs/MAINTENANCE.md", "utf8");
    const between = [...guide.matchAll(/--write-acknowledgement-draft (~\/\S+)\n([\s\S]*?)--acknowledged \1 --fail-on-gap/g)];
    expect(between.map((match) => match[1])).toEqual(["~/ledger-ack-rehearsal.json", "~/ledger-ack.json"]);
    for (const [, file, steps] of between) expect(steps, file).toContain("copy in every entry already signed off");
  });
});
