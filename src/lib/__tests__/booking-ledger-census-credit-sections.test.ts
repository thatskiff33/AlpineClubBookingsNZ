/**
 * `pnpm run booking-ledger:census`: its two member-credit reads never touch the gate (#4517). The booking-ledger
 * verdict and exit status are the same whether the credit comparison agrees, finds differences or fails outright.
 * The script runs `main()` at import, so each case imports it afresh over mocked reads; the reads themselves are
 * proven against PostgreSQL in `member-money-credit-writers.realdb.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BookingLedgerEvaluation } from "@/lib/booking-ledger-projection-census";
import { summarizeBookingLedgerCensus } from "@/lib/booking-ledger-projection-census-report";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const reads = vi.hoisted(() => ({ gate: vi.fn(), unjournaled: vi.fn(), balance: vi.fn(), snapshots: vi.fn(), disconnect: vi.fn(async () => undefined) }));
vi.mock("../../../src/lib/prisma", () => ({ prisma: { $disconnect: reads.disconnect } }));
vi.mock("../../../src/lib/club-format-settings", () => ({ getClubFormat: async () => CLUB_FORMAT_TEST }));
vi.mock("../../../src/lib/booking-ledger-projection-census-store", () => ({ censusBookingLedgerProjection: reads.gate }));
vi.mock("../../../src/lib/member-money", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money")), listUnjournaledCreditRows: reads.unjournaled, readCreditBalanceCensus: reads.balance,
}));
vi.mock("../../../src/lib/read-only-snapshot", () => ({
  withReadOnlySnapshot: async (_client: unknown, run: (tx: unknown) => Promise<unknown>) => { reads.snapshots(); return run("the one snapshot"); },
}));

const waiting = [{ creditId: "old", memberId: "ana", amountCents: 700, createdAt: "2026-05-01T00:00:00.000Z", class: "grant", reason: "no charge obligation" }];
const census = (differences: unknown[]) => ({ members: 1, rows: 1, lots: 0, rowCents: 700, journalCents: 0, waitingCents: 700, waiting: [], differences });
const difference = { class: "ROW_CENTS_DIFFER", memberId: "ana", creditId: "old", rowCents: 700, journalCents: 600 };

const original = { argv: process.argv, exitCode: process.exitCode };
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  reads.gate.mockResolvedValue({ verdict: "GATE_OPEN" });
  reads.unjournaled.mockResolvedValue(waiting);
  reads.balance.mockResolvedValue(census([]));
});
afterEach(() => {
  process.argv = original.argv;
  process.exitCode = original.exitCode;
  vi.restoreAllMocks();
});

/** One `--fail-on-gap` run: what it printed, and the exit status it set. */
async function print(...args: string[]) {
  process.argv = ["node", "booking-ledger-census.ts", "--fail-on-gap", ...args];
  process.exitCode = undefined;
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await import("../../../scripts/booking-ledger-census");
  await vi.waitFor(() => expect(reads.disconnect).toHaveBeenCalled());
  return { text: written.join(""), exitCode: process.exitCode };
}

async function run() {
  const { text, exitCode } = await print("--json");
  return { report: JSON.parse(text) as Record<string, unknown>, exitCode };
}

describe("booking-ledger:census and its member-credit sections", () => {
  it("reads the unjournaled rows and the comparison in one snapshot, and reports both", async () => {
    const { report, exitCode } = await run();
    expect(reads.snapshots).toHaveBeenCalledTimes(1);
    expect(reads.balance).toHaveBeenCalledWith("the one snapshot", waiting);
    expect(report).toEqual({ verdict: "GATE_OPEN", unjournaledCredit: waiting, creditBalance: census([]) });
    expect(exitCode).toBeUndefined();
  });

  it("does not close the gate on a difference", async () => {
    reads.balance.mockResolvedValue(census([difference]));
    const { report, exitCode } = await run();
    expect(report).toMatchObject({ verdict: "GATE_OPEN", creditBalance: { differences: [difference] } });
    expect(exitCode).toBeUndefined();
  });

  it("keeps the verdict and the unjournaled list when the comparison fails, and says it failed", async () => {
    reads.balance.mockRejectedValue(new Error("statement timeout"));
    const { report, exitCode } = await run();
    expect(report).toEqual({ verdict: "GATE_OPEN", unjournaledCredit: waiting, creditBalance: null, creditBalanceError: "statement timeout" });
    expect(exitCode).toBeUndefined();
  });

  it("still exits 2 on a closed gate when the credit reads fail", async () => {
    reads.gate.mockResolvedValue({ verdict: "GATE_CLOSED" });
    reads.unjournaled.mockRejectedValue(new Error("statement timeout"));
    const { report, exitCode } = await run();
    expect(report).toEqual({ verdict: "GATE_CLOSED", unjournaledCredit: [], unjournaledCreditError: "statement timeout", creditBalance: null, creditBalanceError: "statement timeout" });
    expect(exitCode).toBe(2);
  });

  describe("as the operator reads it", () => {
    beforeEach(() => reads.gate.mockResolvedValue(summarizeBookingLedgerCensus([], null)));

    it("keeps an acknowledgement entry the back-post still needs, and says to remove one nothing needs (#4521)", async () => {
      const evaluation = (bookingId: string, coverage: BookingLedgerEvaluation["coverage"]): BookingLedgerEvaluation => ({
        bookingId, lineCount: 1, identities: [], coverage, bookingClass: null, bookingInstances: [], integrity: [],
        info: { unkeyedLines: 0, retainedCollectedCents: 0, ibUnallocatedAppliedCredit: null, groupSettlementUnpostable: null },
      });
      const entry = (bookingId: string) => ({ bookingId, identity: "OWED" as const, cents: -5_000, reference: "signed off" });
      const kinds = ["NO_LINES", "NOT_CONFIRMED_ON_LEDGER", "UNPOSTED_CREDIT"] as const;
      reads.gate.mockResolvedValue(summarizeBookingLedgerCensus(
        [...kinds.map((kind) => evaluation(kind, [kind])), evaluation("posted", [])], null, [...kinds, "posted", "missing"].map(entry),
      ));
      const { text } = await print();
      const advice = Object.fromEntries(text.split("\n").filter((line) => line.includes("UNMATCHED")).map((line) => [line.trim().split(/\s+/)[1], line.split("holds the gate; ")[1]]));
      const keep = "keep it: the back-post has not posted all of this booking; run the back-post with this file first";
      expect(advice).toEqual({ NO_LINES: keep, NOT_CONFIRMED_ON_LEDGER: keep, UNPOSTED_CREDIT: keep, posted: "remove it from the file", missing: "remove it from the file" });
    });

    it("prints each difference with its own figures in their own places, and what is waiting with its newest row's date", async () => {
      reads.balance.mockResolvedValue({
        ...census([
          { class: "MEMBER_BALANCE_UNEXPLAINED", memberId: "ana", rowCents: 900, waitingCents: 100, journalCents: 600, differenceCents: 200 },
          difference,
          { class: "JOURNAL_LOT_WITHOUT_ROW", memberId: "bo", creditLotId: "gone", journalCents: 300 },
          { class: "LOT_ON_ANOTHER_MEMBER", memberId: "bo", creditLotId: "moved", rowMemberId: "ana", journalCents: 400 },
        ]),
        waiting: [{ memberId: "ana", class: "grant", reason: "no charge obligation", rows: 2, cents: 700, newestAt: new Date("2026-05-01T00:00:00.000Z") }],
      });
      const { text } = await print();
      expect(text.slice(text.indexOf("\nMember credit, rows against")).trim().split("\n")).toEqual([
        "Member credit, rows against the journal (does not hold the gate): 4 difference(s)",
        "  members 1, credit rows 1, journal lots 0; rows +$7.00, waiting for M9 +$7.00, journal $0.00",
        "  MEMBER_BALANCE_UNEXPLAINED  member ana  credit rows +$9.00  waiting +$1.00  journal +$6.00  unexplained +$2.00",
        "  ROW_CENTS_DIFFER  member ana  row old  row +$7.00  journal +$6.00",
        "  JOURNAL_LOT_WITHOUT_ROW  member bo  lot gone  journal +$3.00",
        "  LOT_ON_ANOTHER_MEMBER  member bo  lot moved, whose row names member ana  journal +$4.00",
        "  waiting for M9, per member, newest first (not a difference):",
        "    member ana  grant  no charge obligation  2 row(s)  +$7.00  newest 2026-05-01T00:00:00.000Z",
      ]);
    });

    it("prints the heading the after-deploy step looks for when nothing differs", async () => {
      expect((await print()).text).toContain("Member credit, rows against the journal (does not hold the gate): 0 difference(s)\n");
    });

    it("prints the verdict, the unjournaled list and why the comparison is missing when it fails", async () => {
      reads.balance.mockRejectedValue(new Error("statement timeout"));
      const { text } = await print();
      expect(text).toContain("VERDICT: GATE_");
      expect(text).toContain("  old  grant  no charge obligation");
      expect(text).toContain("Member credit, rows against the journal (does not hold the gate): unavailable (statement timeout)");
    });
  });
});
