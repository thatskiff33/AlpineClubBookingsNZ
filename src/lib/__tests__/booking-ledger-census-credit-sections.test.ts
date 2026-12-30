/**
 * `pnpm run booking-ledger:census`: its two member-credit reads never touch the gate (#4517). The booking-ledger
 * verdict and exit status are the same whether the credit comparison agrees, finds differences or fails outright.
 * The script runs `main()` at import, so each case imports it afresh over mocked reads; the reads themselves are
 * proven against PostgreSQL in `member-money-credit-writers.realdb.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const waiting = [{ creditId: "old", memberId: "ana", amountCents: 700, class: "grant", reason: "no charge obligation" }];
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

/** One `--json --fail-on-gap` run: its report, and the exit status it set. */
async function run() {
  process.argv = ["node", "booking-ledger-census.ts", "--json", "--fail-on-gap"];
  process.exitCode = undefined;
  const written: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { written.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await import("../../../scripts/booking-ledger-census");
  await vi.waitFor(() => expect(reads.disconnect).toHaveBeenCalled());
  return { report: JSON.parse(written.join("")) as Record<string, unknown>, exitCode: process.exitCode };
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
});
