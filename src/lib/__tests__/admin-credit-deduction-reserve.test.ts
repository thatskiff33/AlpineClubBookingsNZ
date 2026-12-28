import { beforeEach, describe, expect, it, vi } from "vitest";
import { CreditType, type Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";
import { NAMED_CREDIT_SHORT_MESSAGE } from "@/lib/admin-credit-deduction-plan";
import { auditQueuedDeductionApproval, reserveNotedCreditDeduction } from "@/lib/admin-credit-deduction-reserve";

const queue = vi.hoisted(() => vi.fn());
vi.mock("@/lib/xero-sync", () => ({
  startXeroSyncOperation: queue,
  buildXeroIdempotencyKey: (...parts: unknown[]) => parts.join(":"),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
const audit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit", () => ({ createAuditLog: audit }));

type Row = Record<string, unknown> & { id: string; amountCents: number };
const request = { id: "request", memberId: "member", amountCents: -600, description: "Correct mistaken grant", requestedById: "requester", approvedById: "approver" };
function credit(id: string, amountCents: number, fields: Record<string, unknown> = {}): Row {
  return { id, amountCents, memberId: "member", type: CreditType.ADMIN_ADJUSTMENT, xeroCreditNoteId: null,
    xeroCashCreditId: null, openingCreditBatchId: null, openingCreditBatch: null, outsideSpendConvergedAt: null, approvalRequest: null, ...fields };
}
/** #5204: what a booking holds of an overpayment-backed lot, and the cents a restore handed back to it. */
type CashRows = { slices?: Array<{ memberCreditId: string; heldCents: number; returningCents: number }>; returns?: Array<{ restorationCreditId: string; amountCents: number }> };
function store(initial: Row[], allocated: Row[] = [], queued: Row[] = [], cash: CashRows = {}) {
  const credits = [...initial];
  const cashSlices = (cash.slices ?? []).map((slice) => ({ ...slice, appliedToBookingId: "booking", memberCredit: { memberId: "member" } }));
  const sumOf = <T extends Record<string, unknown>>(rows: T[], where: unknown, by: keyof T & string, field: keyof T & string) => {
    const sums = new Map<unknown, number>();
    for (const row of rows.filter((candidate) => matchesWhere(candidate, where as Record<string, unknown> | undefined))) sums.set(row[by], (sums.get(row[by]) ?? 0) + Number(row[field]));
    return [...sums].map(([key, cents]) => ({ [by]: key, _sum: { [field]: cents } }));
  };
  const lines: Row[] = [];
  const corrections: Row[] = [];
  const selectRows = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown> | undefined));
  const group = (rows: Row[], by: string[], where: unknown) => {
    const grouped = new Map<string, Row[]>();
    for (const row of selectRows(rows, where)) {
      const key = JSON.stringify(by.map((field) => row[field]));
      grouped.set(key, [...(grouped.get(key) ?? []), row]);
    }
    return [...grouped.values()].map((members) => ({ ...Object.fromEntries(by.map((key) => [key, members[0]?.[key]])), _sum: { amountCents: members.reduce((sum, row) => sum + row.amountCents, 0) } }));
  };
  const db = {
    memberCredit: {
      findMany: async ({ where }: { where: unknown }) => selectRows(credits, where),
      aggregate: async ({ where }: { where: unknown }) => ({ _sum: { amountCents: selectRows(credits, where).reduce((sum, row) => sum + row.amountCents, 0) } }),
      groupBy: async ({ by, where }: { by: string[]; where: unknown }) => group(credits, by, where),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = credit(`reserved-${credits.length}`, Number(data.amountCents), data);
        credits.push(row);
        return row;
      },
    },
    memberCreditNoteAllocation: {
      findMany: async ({ where }: { where: unknown }) => selectRows(allocated, where),
      groupBy: async ({ by, where }: { by: string[]; where: unknown }) => group(allocated, by, where),
    },
    memberCreditCashAllocation: {
      groupBy: async ({ where, _sum }: { where: unknown; _sum: Record<string, true> }) =>
        sumOf(cashSlices, where, "memberCreditId", Object.keys(_sum)[0] as "heldCents" | "returningCents"),
      aggregate: async ({ where }: { where: unknown }) => ({
        _sum: { returningCents: cashSlices.filter((slice) => matchesWhere(slice, where as Record<string, unknown>)).reduce((sum, slice) => sum + slice.returningCents, 0) },
      }),
    },
    memberCreditCashReturn: {
      groupBy: async ({ where }: { where: unknown }) => sumOf(cash.returns ?? [], where, "restorationCreditId", "amountCents"),
    },
    xeroSyncOperation: { findFirst: async ({ where }: { where: unknown }) => selectRows(queued, where)[0] ?? null },
    adminCreditDeductionCorrection: { create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `correction-${corrections.length}`, amountCents: 0, ...data }; corrections.push(row); return row;
    } },
    adminCreditDeductionCorrectionLine: { create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `line-${lines.length}`, amountCents: Number(data.amountCents), ...data }; lines.push(row); return row;
    } },
  };
  return { db: db as unknown as Prisma.TransactionClient, credits, lines, corrections };
}

beforeEach(() => queue.mockReset());
describe("reserveNotedCreditDeduction", () => {
  it("reserves noted cents with write-down markers and one outbox operation", async () => {
    const state = store([credit("lot", 1000, { xeroCreditNoteId: "note" })]);
    const result = await reserveNotedCreditDeduction(state.db, request);
    expect(result.correctionId).toBe("correction-0");
    expect(state.credits[1]).toMatchObject({ amountCents: -600, xeroCreditNoteId: "note", approvalRequestId: "request", outsideSpendConvergedAt: expect.any(Date) });
    expect(state.lines[0]).toMatchObject({ memberCreditId: "reserved-1", sourceMemberCreditId: "lot", mode: "INVOICE" });
    expect(queue).toHaveBeenCalledOnce();
    expect(queue).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: "admin-credit-deduction:request:credit-note-correction:600:v1" }));
  });
  it("reserves one line and one row for a note that funds two lots", async () => {
    const state = store([credit("lot-a", 400, { xeroCreditNoteId: "note" }), credit("lot-b", 400, { xeroCreditNoteId: "note" })]);
    await reserveNotedCreditDeduction(state.db, request);
    expect(state.lines).toHaveLength(1);
    expect(state.lines[0]).toMatchObject({ sourceMemberCreditId: "lot-a", xeroCreditNoteId: "note", amountCents: 600, mode: "INVOICE" });
    expect(state.credits.filter((row) => row.amountCents < 0)).toMatchObject([{ amountCents: -600, xeroCreditNoteId: "note" }]);
  });
  it("corrects by invoice, never by void, when the note also funds a lot that is already spent", async () => {
    const state = store(
      [credit("lot-a", 600, { xeroCreditNoteId: "note" }), credit("lot-b", 400, { xeroCreditNoteId: "note" }), credit("booking", -400)],
      [{ id: "slice", amountCents: 400, memberCreditId: "lot-b" }],
    );
    await reserveNotedCreditDeduction(state.db, request);
    expect(state.lines).toMatchObject([{ sourceMemberCreditId: "lot-a", amountCents: 600, mode: "INVOICE" }]);
  });
  it("still voids a whole note that funds this one lot", async () => {
    const state = store([credit("lot", 600, { xeroCreditNoteId: "note" })]);
    await reserveNotedCreditDeduction(state.db, request);
    expect(state.lines).toMatchObject([{ amountCents: 600, mode: "VOID" }]);
  });
  it("permits repeated partial deductions without reusing the unique reservation row", async () => {
    const state = store([credit("lot", 1000, { xeroCreditNoteId: "note" })]);
    await reserveNotedCreditDeduction(state.db, { ...request, amountCents: -400 });
    await reserveNotedCreditDeduction(state.db, { ...request, id: "request-2", amountCents: -300 });
    expect(state.lines.map((row) => row.memberCreditId)).toEqual(["reserved-1", "reserved-2"]);
    expect(state.credits.reduce((sum, row) => sum + row.amountCents, 0)).toBe(300);
  });
  it("does not restore already deducted noteless credit to the available pool", async () => {
    const state = store([credit("legacy", 500), credit("old-deduction", -500), credit("noted", 1000, { xeroCreditNoteId: "note" })]);
    await reserveNotedCreditDeduction(state.db, request);
    expect(state.credits[3]).toMatchObject({ xeroCreditNoteId: "note", amountCents: -600 });
  });
  it("plain legacy deductions need no correction", async () => {
    const state = store([credit("legacy", 1000)]);
    const result = await reserveNotedCreditDeduction(state.db, request);
    expect(result.correctionId).toBeNull();
    expect(state.credits[1]).toMatchObject({ amountCents: -600, outsideSpendConvergedAt: null });
    expect(queue).not.toHaveBeenCalled();
  });
  it("refuses while a grant note is queued", async () => {
    const state = store([credit("grant", 1000)], [], [{ id: "operation", amountCents: 0, localModel: "MemberCredit", localId: "grant", queueType: "ADMIN_GRANT_CREDIT_NOTE", status: "PENDING" }]);
    await expect(reserveNotedCreditDeduction(state.db, request)).rejects.toThrow(/approve once/);
    expect(state.credits).toHaveLength(1);
  });
  it("#5527: refuses while a credit of the member's own money waits for its Xero receipt, even once that has failed", async () => {
    const waiting = credit("receipt-lot", 1000, { approvalRequest: { ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK" } });
    const state = store([waiting]);
    await expect(reserveNotedCreditDeduction(state.db, request)).rejects.toThrow(/Xero receipt is still being recorded/);
    expect(state.credits).toHaveLength(1);
  });
  it("does not deduct more than the free part of a partly-spent note", async () => {
    const state = store([credit("lot", 1000, { xeroCreditNoteId: "note" }), credit("booking", -500)], [{ id: "slice", amountCents: 500, memberCreditId: "lot" }]);
    await expect(reserveNotedCreditDeduction(state.db, request)).rejects.toThrow(/balance/);
    expect(state.lines).toHaveLength(0);
  });
  // #5204, owner decision 3 (17 Nov 2026): allowed, sent nowhere, and flagged in the finance queue.
  it("deducts overpayment-backed credit as a row stamped with its document, queueing nothing in Xero", async () => {
    const state = store([credit("cash", 1000, { xeroCashCreditId: "cash-document" })]);
    const result = await reserveNotedCreditDeduction(state.db, request);
    expect(result.correctionId).toBeNull();
    expect(state.credits[1]).toMatchObject({ amountCents: -600, xeroCashCreditId: "cash-document", xeroCreditNoteId: null, approvalRequestId: "request" });
    expect(queue).not.toHaveBeenCalled();
    // The lot's free credit is what is left, so a second deduction cannot take the same cents.
    await expect(reserveNotedCreditDeduction(state.db, { ...request, id: "request-2", amountCents: -500 })).rejects.toThrow(/balance/);
    await reserveNotedCreditDeduction(state.db, { ...request, id: "request-3", amountCents: -400 });
    expect(state.credits.at(-1)).toMatchObject({ amountCents: -400, xeroCashCreditId: "cash-document" });
  });
  // #5204: overpayment-backed credit can now be spent on a booking and handed back by a cancel.
  const backed = credit("cash", 1000, { xeroCashCreditId: "cash-document" });
  it("deducts unbacked credit while the overpayment-backed lot is held on a booking", async () => {
    const state = store([backed, credit("applied", -1000, { type: CreditType.BOOKING_APPLIED }), credit("legacy", 600)], [], [], {
      slices: [{ memberCreditId: "cash", heldCents: 1000, returningCents: 0 }],
    });
    const result = await reserveNotedCreditDeduction(state.db, request);
    expect(result.correctionId).toBeNull();
    expect(state.credits[3]).toMatchObject({ amountCents: -600, xeroCreditNoteId: null });
  });
  // The spend's applied row carries the overpayment's stamp and the restore's row carries none,
  // so the rows naming the overpayment sum to nothing while the whole balance is backed by it.
  const handedBack = (slice: { memberCreditId: string; heldCents: number; returningCents: number }) => store(
    [backed, credit("applied", -1000, { type: CreditType.BOOKING_APPLIED, xeroCashCreditId: "cash-document" }), credit("restored", 1000, { type: CreditType.CANCELLATION_REFUND })],
    [], [], { slices: [slice], returns: [{ restorationCreditId: "restored", amountCents: 1000 }] },
  );
  it("refuses overpayment cents a cancelled booking is still handing back", async () => {
    const state = handedBack({ memberCreditId: "cash", heldCents: 0, returningCents: 1000 });
    await expect(reserveNotedCreditDeduction(state.db, request)).rejects.toThrow(/still being returned/);
    expect(state.credits).toHaveLength(3);
  });
  it("deducts overpayment cents once they are back on their document, never as unbacked credit", async () => {
    const state = handedBack({ memberCreditId: "cash", heldCents: 0, returningCents: 0 });
    await reserveNotedCreditDeduction(state.db, request);
    expect(state.credits[3]).toMatchObject({ amountCents: -600, xeroCashCreditId: "cash-document" });
    expect(state.credits).toHaveLength(4);
  });
});

// ALP-1205 (INV-PAY-187): $500 converted from an older overpayment, $300 from a newer one. Every figure is an example.
describe("a deduction that names the document it takes credit from", () => {
  const older = credit("older-lot", 50_000, { xeroCashCreditId: "older" });
  const newer = credit("newer-lot", 30_000, { xeroCashCreditId: "newer" });
  const named = { ...request, amountCents: -10_000, overlapGrantRequestId: "grant", overlapXeroCashCreditId: "newer" };
  const taken = (state: ReturnType<typeof store>) => state.credits.filter((row) => row.id.startsWith("reserved")).map((row) => [row.amountCents, row.xeroCashCreditId]);

  it("takes that document's credit, where an ordinary deduction takes the oldest", async () => {
    const state = store([older, newer]);
    const result = await reserveNotedCreditDeduction(state.db, named);
    expect(taken(state)).toEqual([[-10_000, "newer"]]);
    expect(result).toMatchObject({ correctionId: null, rows: [{ credit: { amountCents: -10_000, xeroCashCreditId: "newer" } }] });
    const ordinary = store([older, newer]);
    await reserveNotedCreditDeduction(ordinary.db, { ...named, overlapGrantRequestId: null, overlapXeroCashCreditId: null });
    expect(taken(ordinary)).toEqual([[-10_000, "older"]]);
  });

  it("leaves goodwill and credit-note credit alone, and does not wait for a note another credit is still raising", async () => {
    const goodwill = credit("goodwill", 10_000, { xeroCreditNoteId: "goodwill-note" });
    const raising = credit("raising", 5_000);
    const queued = [{ id: "operation", amountCents: 0, localModel: "MemberCredit", localId: "raising", queueType: "ADMIN_GRANT_CREDIT_NOTE", status: "PENDING" }];
    const state = store([goodwill, raising, newer], [], queued);
    await reserveNotedCreditDeduction(state.db, named);
    expect(taken(state)).toEqual([[-10_000, "newer"]]);
    expect(queue).not.toHaveBeenCalled();
    await expect(reserveNotedCreditDeduction(store([goodwill, raising, newer], [], queued).db, { ...request, amountCents: -10_000 })).rejects.toThrow(/approve once/);
  });

  it("refuses when that document's free credit is too little, whatever else the member holds", async () => {
    const spent = [older, newer, credit("applied", -24_000, { type: CreditType.BOOKING_APPLIED })];
    const held = { slices: [{ memberCreditId: "newer-lot", heldCents: 24_000, returningCents: 0 }] };
    const state = store(spent, [], [], held);
    await expect(reserveNotedCreditDeduction(state.db, named)).rejects.toThrow(NAMED_CREDIT_SHORT_MESSAGE);
    expect(taken(state)).toEqual([]);
    const allowed = store(spent, [], [], held);
    await reserveNotedCreditDeduction(allowed.db, { ...named, amountCents: -6_000 });
    expect(taken(allowed)).toEqual([[-6_000, "newer"]]);
  });
});

describe("auditQueuedDeductionApproval (#5241)", () => {
  it("records the officers' approval in the caller's transaction with no member disclosure", async () => {
    const tx = {} as Prisma.TransactionClient;
    await auditQueuedDeductionApproval(tx, { request, adminId: "approver", creditId: "debit", amount: "$6.00", ipAddress: "127.0.0.1" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "member.credit.adjustment.approve", entityId: "request", memberId: "approver", targetId: "member", ipAddress: "127.0.0.1",
      details: expect.stringContaining("Xero correction queued"),
    }), tx);
    expect(audit.mock.calls[0]![0]).not.toHaveProperty("memberDisclosure");
  });
});
