import { describe, expect, it } from "vitest";

import { RESTORED_CREDIT_PREFIX } from "@/lib/member-credit-booking-rows";
import {
  changedDispositions,
  formatRestoreDispositionMeasure,
  restoreDispositionAggregates,
  legacyCashChange,
  measureRestoreDisposition,
  shortfallChange,
  type DispositionGroup,
  type RestoreDispositionMeasure,
} from "@/lib/restore-disposition-measure";
import type { RefundedTotalShortfallFinding } from "@/lib/refunded-total-shortfall-audit";
import {
  ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE,
  ACCOUNT_CREDIT_DISPOSITION_WHERE,
} from "@/lib/stripe-cash-refund-evidence";
import { matchesWhere } from "./support/prisma-where";

/**
 * #3879 PR 1: the measurement's classification and per-reader deltas. The
 * credit rows are seeded and grouped in memory through the real where
 * constants (`matchesWhere`, PostgreSQL's NULL rules), so the population is the
 * one the constants select, not a copy of the rule.
 */
type CreditRow = {
  type: string;
  amountCents: number;
  description: string;
  restoredFromBookingId: string | null;
  sourceBookingId: string | null;
};

const credit = (overrides: Partial<CreditRow>): CreditRow => ({
  type: "CANCELLATION_REFUND",
  amountCents: 1000,
  description: "Cancellation credit",
  restoredFromBookingId: null,
  sourceBookingId: "booking-a",
  ...overrides,
});

const RESTORE = `${RESTORED_CREDIT_PREFIX} booking-`;

const ROWS: CreditRow[] = [
  // booking-a, cancelled before 8 Jul 2026: two pre-marker restores and one genuine grant.
  credit({ sourceBookingId: "booking-a", description: RESTORE, amountCents: 3000 }),
  credit({ sourceBookingId: "booking-a", description: RESTORE, amountCents: 2000 }),
  credit({ sourceBookingId: "booking-a", amountCents: 1500 }),
  // booking-b, cancelled after 8 Jul 2026: its restore carries the marker.
  credit({ sourceBookingId: "booking-b", description: RESTORE, restoredFromBookingId: "booking-b", amountCents: 4000 }),
  // booking-c: a genuine cancellation grant only.
  credit({ sourceBookingId: "booking-c", amountCents: 2500 }),
  // booking-d: a grant with an empty description, and a modification refund worded like a restore.
  credit({ sourceBookingId: "booking-d", description: "", amountCents: 700 }),
  credit({ sourceBookingId: "booking-d", type: "BOOKING_MODIFICATION_REFUND", description: RESTORE, amountCents: 300 }),
  // An applied-credit row is never a disposition.
  credit({ sourceBookingId: "booking-e", type: "BOOKING_APPLIED", amountCents: -900 }),
];

function groupBy(where: Record<string, unknown>): DispositionGroup[] {
  const sums = new Map<string, number>();
  for (const row of ROWS) {
    if (row.sourceBookingId === null || !matchesWhere(row, where)) continue;
    sums.set(row.sourceBookingId, (sums.get(row.sourceBookingId) ?? 0) + row.amountCents);
  }
  return [...sums].map(([sourceBookingId, amountCents]) => ({ sourceBookingId, _sum: { amountCents } }));
}

describe("changedDispositions over the real where constants", () => {
  const changed = changedDispositions(
    groupBy(ACCOUNT_CREDIT_DISPOSITION_WHERE),
    groupBy(ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE),
  );

  it("counts a pre-marker restore, summing its cents, and only that booking", () => {
    expect(changed).toEqual([{ bookingId: "booking-a", todayCents: 6500, afterCents: 1500 }]);
  });

  it("leaves out a marked restore, a genuine grant, a null description and a modification refund", () => {
    const ids = changed.map((row) => row.bookingId);
    for (const id of ["booking-b", "booking-c", "booking-d", "booking-e"]) expect(ids).not.toContain(id);
  });

  it("keeps the null-description grant in the one-rule disposition", () => {
    const after = groupBy(ACCOUNT_CREDIT_DISPOSITION_ONE_RESTORE_RULE_WHERE);
    expect(after.find((group) => group.sourceBookingId === "booking-d")?._sum.amountCents).toBe(1000);
  });
});

describe("legacyCashChange (reader 1)", () => {
  // The issue's worked example: $250 card refunded pre-ledger, $50 restore read as disposition today.
  const base = { mirrorCents: 25000, paidAnotherWay: { unnotedCents: 0, awaitingReceiptCents: 0 }, todayCreditCents: 5000, afterCreditCents: 0 };

  it("raises cash by the restore and opens the gap a missing note leaves", () => {
    expect(legacyCashChange({ ...base, coveredCents: 20000 })).toEqual({
      cashTodayCents: 20000,
      cashAfterCents: 25000,
      gapTodayCents: 0,
      gapAfterCents: 5000,
    });
  });

  it("asks for nothing new where a note already covers the cash", () => {
    expect(legacyCashChange({ ...base, coveredCents: 25000 })).toMatchObject({ gapTodayCents: 0, gapAfterCents: 0 });
  });
});

describe("shortfallChange (reader 3)", () => {
  const finding: RefundedTotalShortfallFinding = {
    paymentId: "payment-a",
    bookingId: "booking-a",
    amountCents: 30000,
    refundedAmountCents: 25000,
    cardRefundCents: 25000,
    accountCreditCents: 5000,
    paidAnotherWayCents: 0,
    shortfallPaybackCents: 0,
    invoiceCorrectionCents: 0,
    recountedCents: 0,
    cancelledRowsCents: null,
    expectedFloorCents: 30000,
    shortfallCents: 5000,
    attributableCents: 5000,
    unattributedCents: 0,
  };

  it("drops a finding the restore alone explains", () => {
    expect(shortfallChange(finding, 0)).toEqual({ drops: true, shortfallTodayCents: 5000, shortfallAfterCents: 0 });
  });

  it("keeps a finding a genuine grant still explains, with its smaller shortfall", () => {
    expect(shortfallChange(finding, 2000)).toEqual({ drops: false, shortfallTodayCents: 5000, shortfallAfterCents: 2000 });
  });

  it("MUTATION (ALP-1068) keeps what an invoice correction explains, whatever becomes of the restore", () => {
    // $300 captured by bank, $100 of it a correction a recount dropped, and a $50 restore read as a disposition today.
    const corrected = { ...finding, cardRefundCents: 0, refundedAmountCents: 0, expectedFloorCents: 15000, shortfallCents: 15000, attributableCents: 0, unattributedCents: 15000, invoiceCorrectionCents: 10000 };
    expect(shortfallChange(corrected, 0)).toEqual({ drops: false, shortfallTodayCents: 15000, shortfallAfterCents: 10000 });
    expect(shortfallChange({ ...corrected, recountedCents: 10000 }, 0)).toEqual({ drops: false, shortfallTodayCents: 15000, shortfallAfterCents: 10000 });
  });
});

describe("measureRestoreDisposition writes nothing", () => {
  it("runs every read inside a READ ONLY repeatable-read snapshot", async () => {
    const statements: string[] = [];
    const tx = { $executeRaw: async (sql: TemplateStringsArray) => statements.push(sql.join("?")) };
    const options: unknown[] = [];
    const client = {
      $transaction: async (run: (t: unknown) => Promise<unknown>, opts: unknown) => {
        options.push(opts);
        return run(tx);
      },
    };
    const empty: RestoreDispositionMeasure = { bookings: [], legacyCash: [], reversalFloor: [], shortfallAudit: [], capacityRace: [], capOverflow: [] };
    let readWith: unknown;
    await measureRestoreDisposition(client as never, "Pacific/Auckland" as never, async (db) => {
      readWith = db;
      expect(statements).toEqual(["SET TRANSACTION READ ONLY"]);
      return empty;
    });
    expect(readWith).toBe(tx);
    expect(options).toEqual([expect.objectContaining({ isolationLevel: "RepeatableRead" })]);
  });
});

describe("formatRestoreDispositionMeasure", () => {
  const measure: RestoreDispositionMeasure = {
    bookings: [{ bookingId: "booking-a", cancelledOn: "2026-06-01", todayCents: 6500, afterCents: 1500 }],
    legacyCash: [{ paymentId: "payment-a", bookingId: "booking-a", cashTodayCents: 20000, cashAfterCents: 25000, gapTodayCents: 0, gapAfterCents: 5000 }],
    reversalFloor: [{ paymentId: "payment-a", bookingId: "booking-a", floorTodayCents: 30000, floorAfterCents: 25000 }],
    shortfallAudit: [{ paymentId: "payment-a", bookingId: "booking-a", drops: true, shortfallTodayCents: 5000, shortfallAfterCents: 0 }],
    capacityRace: [{ taskId: "task-a", bookingId: "booking-a", refusesToday: true, refusesAfter: false }],
    capOverflow: [{ paymentId: "payment-a", bookingId: "booking-a", paidAnotherWayToday: true, paidAnotherWayAfter: false }],
  };

  it("prints aggregates and no ids by default", () => {
    const text = formatRestoreDispositionMeasure(measure);
    expect(text).toContain("Bookings whose account-credit disposition changes under the one restore rule: 1 (");
    expect(text).toContain("increase 50.00");
    expect(text).toContain("floor lowered by at most 50.00");
    expect(text).toContain("1 of 1 row(s) on these bookings drop");
    expect(text).toContain("1 of 1 open task(s) would stop refusing");
    expect(text).not.toMatch(/booking-a|payment-a|task-a/);
    expect(JSON.stringify(restoreDispositionAggregates(measure))).not.toMatch(/booking-a|payment-a|task-a/);
  });

  it("lists ids and the cancelled date with list", () => {
    const text = formatRestoreDispositionMeasure(measure, { list: true });
    expect(text).toContain("booking booking-a, cancelled 2026-06-01: 65.00 -> 15.00");
    expect(text).toContain("task task-a (booking booking-a)");
  });
});
