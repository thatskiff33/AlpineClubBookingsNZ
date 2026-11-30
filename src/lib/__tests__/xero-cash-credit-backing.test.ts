import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { backedCentsXeroHolds, loadXeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";

// #5204: what each Xero overpayment still backs in the app, the one figure the
// conversion's cap and the finance queue's mismatch flags both read.
type Row = Record<string, unknown>;
const READ_AT = new Date("2026-07-01T00:00:00.000Z");
const lot = (id: string, memberId: string, amountCents: number, xeroCashCreditId: string | null): Row => ({
  id, memberId, amountCents, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, openingCreditBatchId: null, xeroCashCreditId,
  outsideSpendConvergedAt: null, openingCreditBatch: null, createdAt: READ_AT,
});
const slice = (memberCreditId: string, heldCents: number, xeroAllocationId: string | null, updatedAt: Date): Row => ({
  memberCreditId, xeroCashCreditId: "P", appliedToBookingId: `booking-${memberCreditId}`, heldCents, returningCents: 0, xeroAllocationId, updatedAt,
});

function stub(credits: Row[], slices: Row[]) {
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  const sum = (rows: Row[], by: string[], field: string) => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) groups.set(JSON.stringify(by.map((k) => row[k])), [...(groups.get(JSON.stringify(by.map((k) => row[k]))) ?? []), row]);
    return [...groups.values()].map((group) => ({ ...Object.fromEntries(by.map((k) => [k, group[0]![k]])), _sum: { [field]: group.reduce((t, r) => t + Number(r[field]), 0) } }));
  };
  return {
    memberCredit: {
      findMany: async ({ where, distinct }: { where: unknown; distinct?: string[] }) => {
        const rows = pick(credits, where);
        return distinct ? [...new Map(rows.map((r) => [r.memberId, { memberId: r.memberId }])).values()] : rows;
      },
      groupBy: async ({ by, where }: { by: string[]; where: unknown }) => sum(pick(credits, where), by, "amountCents"),
    },
    memberCreditNoteAllocation: { groupBy: async () => [] },
    memberCreditCashAllocation: {
      findMany: async ({ where }: { where: unknown }) => pick(slices, where),
      groupBy: async ({ by, where, _sum }: { by: string[]; where: unknown; _sum: Record<string, true> }) => sum(pick(slices, where), by, Object.keys(_sum)[0]!),
    },
    memberCreditCashReturn: { groupBy: async () => [] },
  } as unknown as Prisma.TransactionClient;
}

describe("loadXeroCashCreditBacking", () => {
  const credits = [
    lot("lot-1", "m1", 3_000, "P"),
    lot("lot-2", "m2", 2_000, "P"), // moved to another member by a merge
    lot("other", "m1", 9_000, null),
    { ...lot("deduction", "m1", -500, "P"), type: "ADMIN_ADJUSTMENT" },
  ];
  const slices = [
    slice("lot-1", 1_000, "allocation-1", new Date("2026-06-30T00:00:00.000Z")),
    slice("lot-2", 700, null, new Date("2026-06-29T00:00:00.000Z")),
  ];

  it("counts free credit per holder after deductions, and held cents Xero has not allocated", async () => {
    const backing = (await loadXeroCashCreditBacking(stub(credits, slices), ["P", "Q"])).get("P")!;
    // lot-1: 3,000 - 1,000 allocated - 500 deducted; lot-2: 2,000 - 700 held.
    expect([...backing.freeCentsByMember]).toEqual([["m1", 1_500], ["m2", 1_300]]);
    expect(backing.unallocatedHeldCents).toBe(700);
    expect(backing.deductedCents).toBe(500);
    expect(backing.lastSliceChangeAt).toEqual(new Date("2026-06-30T00:00:00.000Z"));
    expect(backedCentsXeroHolds(backing)).toBe(3_500);
  });

  it("counts an allocation recorded since the conversion's read began as still in the balance it read", async () => {
    const backing = (await loadXeroCashCreditBacking(stub(credits, slices), ["P"], { allocatedSince: new Date("2026-06-30T00:00:00.000Z") })).get("P")!;
    expect(backing.unallocatedHeldCents).toBe(1_700);
  });

  it("adds up the cents on their way back to the document", async () => {
    const returning = [...slices, { ...slice("lot-1", 0, "allocation-2", new Date("2026-06-30T00:00:00.000Z")), returningCents: 400 }];
    expect((await loadXeroCashCreditBacking(stub(credits, returning), ["P"])).get("P")!.returningCents).toBe(400);
  });

  it("gives an empty backing to a document no credit names", async () => {
    const backing = (await loadXeroCashCreditBacking(stub(credits, slices), ["Q"])).get("Q")!;
    expect(backedCentsXeroHolds(backing)).toBe(0);
  });
});

describe("loadFreeCreditLots for a retry, with a backed deduction (#5204)", () => {
  it("keeps the deduction off the lot the retried booking holds, so its re-plan matches its committed slice", async () => {
    const credits = [lot("l1", "m1", 5_000, "P"), lot("l2", "m1", 5_000, "P"), lot("deduction", "m1", -3_000, "P")];
    // Booking B committed 5,000 on l1 and its spend has not been confirmed.
    const slices = [{ ...slice("l1", 5_000, null, READ_AT), appliedToBookingId: "booking-b" }];
    const free = async (options: { exceptBookingId?: string } = {}) =>
      (await loadFreeCreditLots(stub(credits, slices), ["m1"], options)).get("m1")!.lots.map((l) => [l.memberCreditId, l.remainingCents]);
    expect(await free()).toEqual([["l2", 2_000]]);
    expect(await free({ exceptBookingId: "booking-b" })).toEqual([["l1", 5_000], ["l2", 2_000]]);
  });
});
