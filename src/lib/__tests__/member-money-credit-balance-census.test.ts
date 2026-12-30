/**
 * The credit conservation report's comparison (#4517 section 5): each difference class, what is only waiting for
 * Ledger M9, and the credit histories that must report nothing. The reads are proven against real PostgreSQL in
 * `member-money-credit-writers.realdb.test.ts`, whose every case ends with this report.
 */
import { describe, expect, it } from "vitest";
import { compareCreditBalances, type CreditBalanceFacts } from "@/lib/member-money/internal/credit-balance-census";
import type { UnjournaledCreditFinding } from "@/lib/member-money";

type Row = CreditBalanceFacts["rows"][number];
const row = (id: string, amountCents: number, memberId = "ana"): Row => ({ id, memberId, amountCents });
const lots = (balances: Record<string, Record<string, number>>) =>
  new Map(Object.entries(balances).map(([lot, byMember]) => [lot, new Map<string | null, number>(Object.entries(byMember))]));
const waitingRow = (of: Row, reason: UnjournaledCreditFinding["reason"] = "no charge obligation", day = "2026-05-01"): UnjournaledCreditFinding =>
  ({ creditId: of.id, createdAt: new Date(`${day}T00:00:00.000Z`), memberId: of.memberId, amountCents: of.amountCents, class: of.amountCents > 0 ? "grant" : "application", reason });

/** Every row journaled at its own cents, unless the case says otherwise. */
function compare(rows: Row[], balances: Record<string, Record<string, number>>, over: Partial<CreditBalanceFacts> = {}) {
  const unjournaled = over.unjournaled ?? [];
  const waiting = new Set(unjournaled.map((finding) => finding.creditId));
  return compareCreditBalances({
    rows, lotBalances: lots(balances), unjournaled,
    journaledCents: new Map(rows.filter((r) => !waiting.has(r.id)).map((r) => [r.id, r.amountCents])), ...over,
  });
}

describe("credit histories that agree report no difference", () => {
  it.each<[string, Row[], Record<string, Record<string, number>>]>([
    ["an empty database", [], {}],
    ["a grant and the part of it spent", [row("lot", 2_000), row("applied", -1_500)], { lot: { ana: 500 } }],
    ["a give-back, whose cents return to the lot spent and make no lot of its own",
      [row("lot", 2_000), row("applied", -1_500), row("given", 600)], { lot: { ana: 1_100 } }],
    ["a restore, which is a new lot beside the spent one",
      [row("lot", 2_000), row("applied", -2_000), row("restored", 1_000)], { lot: { ana: 0 }, restored: { ana: 1_000 } }],
    ["a grant reversed by its withdrawal", [row("lot", 900), row("withdrawn", -900)], { lot: { ana: 0 } }],
    ["a merge, whose transfer leaves the merged-away member at zero on the moved lot",
      [row("lot", 2_000, "bo"), row("applied", -500, "bo")], { lot: { ana: 0, bo: 1_500 } }],
  ])("%s", (_name, rows, balances) => {
    expect(compare(rows, balances).differences).toEqual([]);
  });
});

describe("rows the journal has never recorded", () => {
  it("are taken out of the member's total and listed by class and reason, newest first, never as a difference", () => {
    const [oldLot, older, spent] = [row("old", 3_000), row("older", 1_000), row("spent", -500)];
    const census = compare([row("lot", 2_000), oldLot, older, spent], { lot: { ana: 2_000 } },
      { unjournaled: [waitingRow(oldLot), waitingRow(older, undefined, "2026-06-30"), waitingRow(spent, "older unposted lot")] });
    expect(census.differences).toEqual([]);
    expect(census.waiting).toEqual([
      { memberId: "ana", class: "grant", reason: "no charge obligation", rows: 2, cents: 4_000, newestAt: new Date("2026-06-30T00:00:00.000Z") },
      { memberId: "ana", class: "application", reason: "older unposted lot", rows: 1, cents: -500, newestAt: new Date("2026-05-01T00:00:00.000Z") },
    ]);
    expect(census).toMatchObject({ members: 1, rows: 4, lots: 1, rowCents: 5_500, waitingCents: 3_500, journalCents: 2_000 });
  });

  it("explain only their own member's total: another member's shortfall still shows", () => {
    const old = row("old", 700, "bo");
    expect(compare([row("lot", 700), old], {}, { unjournaled: [waitingRow(old)] }).differences).toEqual([
      { class: "MEMBER_BALANCE_UNEXPLAINED", memberId: "ana", rowCents: 700, waitingCents: 0, journalCents: 0, differenceCents: 700 },
    ]);
  });
});

describe("each difference class", () => {
  it("MEMBER_BALANCE_UNEXPLAINED alone: every row and lot is right, and the journal still holds too much", () => {
    expect(compare([row("lot", 2_000), row("applied", -500)], { lot: { ana: 2_000 } }).differences).toEqual([
      { class: "MEMBER_BALANCE_UNEXPLAINED", memberId: "ana", rowCents: 1_500, waitingCents: 0, journalCents: 2_000, differenceCents: -500 },
    ]);
  });

  it("ROW_CENTS_DIFFER alone: two rows wrong by opposite cents leave the member's total agreeing", () => {
    const census = compare([row("a", 1_000), row("b", 500)], { a: { ana: 900 }, b: { ana: 600 } }, { journaledCents: new Map([["a", 900], ["b", 600]]) });
    expect(census.differences).toEqual([
      { class: "ROW_CENTS_DIFFER", memberId: "ana", creditId: "a", rowCents: 1_000, journalCents: 900 },
      { class: "ROW_CENTS_DIFFER", memberId: "ana", creditId: "b", rowCents: 500, journalCents: 600 },
    ]);
  });

  it("ROW_CENTS_DIFFER for an event that moved no credit at all", () => {
    expect(compare([row("a", 1_000)], {}, { journaledCents: new Map([["a", 0]]) }).differences).toContainEqual(
      { class: "ROW_CENTS_DIFFER", memberId: "ana", creditId: "a", rowCents: 1_000, journalCents: 0 });
  });

  it("JOURNAL_LOT_WITHOUT_ROW alone, even for a lot the journal has spent to zero", () => {
    expect(compare([row("lot", 400)], { lot: { ana: 400 }, gone: { ana: 0 } }).differences).toEqual([
      { class: "JOURNAL_LOT_WITHOUT_ROW", memberId: "ana", creditLotId: "gone", journalCents: 0 },
    ]);
  });

  it("LOT_ON_ANOTHER_MEMBER alone: two members hold each other's equal lots, so both totals agree", () => {
    expect(compare([row("a", 800), row("b", 800, "bo")], { a: { bo: 800 }, b: { ana: 800 } }).differences).toEqual([
      { class: "LOT_ON_ANOTHER_MEMBER", memberId: "ana", creditLotId: "b", rowMemberId: "bo", journalCents: 800 },
      { class: "LOT_ON_ANOTHER_MEMBER", memberId: "bo", creditLotId: "a", rowMemberId: "ana", journalCents: 800 },
    ]);
  });
});
