import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { matchesWhere } from "./support/prisma-where";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { backedCentsXeroHolds, conversionRoom, loadXeroCashCreditBacking, XeroCashCreditBackingChangedError, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";

// #5204: what each Xero overpayment still backs in the app, the one figure the
// conversion's cap and the finance queue's mismatch flags both read.
type Row = Record<string, unknown>;
const READ_AT = new Date("2026-07-01T00:00:00.000Z");
const lot = (id: string, memberId: string, amountCents: number, xeroCashCreditId: string | null): Row => ({
  id, memberId, amountCents, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: null, openingCreditBatchId: null, xeroCashCreditId,
  outsideSpendConvergedAt: null, openingCreditBatch: null, createdAt: READ_AT, approvalRequest: null,
});
const slice = (memberCreditId: string, heldCents: number, xeroAllocationId: string | null, updatedAt: Date): Row => ({
  id: `slice-${memberCreditId}-${heldCents}`, memberCreditId, xeroCashCreditId: "P", appliedToBookingId: `booking-${memberCreditId}`, heldCents, returningCents: 0,
  generation: 1, xeroAllocationId, updatedAt,
});
const DOCUMENTS: Row[] = [
  { id: "P", kind: "OVERPAYMENT", xeroContactId: "contact-1", documentDate: new Date("2026-06-10T00:00:00.000Z"), totalCents: 9_000, appReceiptMemberCreditId: null, bankReconciled: null },
  { id: "Q", kind: "OVERPAYMENT", xeroContactId: "contact-2", documentDate: null, totalCents: 4_000, appReceiptMemberCreditId: null, bankReconciled: null },
];

interface StubOptions {
  members?: Row[];
  grants?: Row[];
  /** Called on each read of the slices, so a test can change them between reads. */
  onSliceRead?: (read: number) => void;
}

function stub(credits: Row[], slices: Row[], options: StubOptions = {}) {
  let sliceReads = 0;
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
      findMany: async ({ where }: { where: unknown }) => {
        options.onSliceRead?.(++sliceReads);
        return pick(slices, where).map((row) => ({ ...row }));
      },
      groupBy: async ({ by, where, _sum }: { by: string[]; where: unknown; _sum: Record<string, true> }) => sum(pick(slices, where), by, Object.keys(_sum)[0]!),
    },
    memberCreditCashReturn: { groupBy: async () => [] },
    xeroCashCredit: { findMany: async ({ where }: { where: unknown }) => pick(DOCUMENTS, where) },
    member: { findMany: async ({ where }: { where: unknown }) => pick(options.members ?? [], where) },
    adminCreditAdjustmentRequest: { findMany: async ({ where }: { where: unknown }) => pick(options.grants ?? [], where) },
    // The club's calendar: grants approved before New Zealand's midnight fall on the day before in UTC.
    clubTimeSettings: { findUnique: async () => ({ timeZone: "Pacific/Auckland" }) },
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

describe("loadXeroCashCreditBacking: a slice that changes between its reads (#5204 review)", () => {
  const credits = [lot("lot-1", "m1", 3_000, "P")];

  it("reads the lots again when a return clears between the slice reads, so its cents are never missed", async () => {
    // A return of 1,000 is on its way back when the read begins and clears before the second slice read.
    const slices = [{ ...slice("lot-1", 0, null, READ_AT), returningCents: 1_000 }];
    const backing = (await loadXeroCashCreditBacking(stub(credits, slices, {
      onSliceRead: (read) => {
        if (read === 2) Object.assign(slices[0]!, { returningCents: 0, generation: 2 });
      },
    }), ["P"])).get("P")!;
    // The second attempt reads the cleared slice and the lot with the 1,000 back as free credit.
    expect(backing.returningCents).toBe(0);
    expect(backedCentsXeroHolds(backing)).toBe(3_000);
  });

  it("gives up, changing nothing, when the slices keep changing", async () => {
    const slices = [slice("lot-1", 1_000, null, READ_AT)];
    const db = stub(credits, slices, { onSliceRead: (read) => Object.assign(slices[0]!, { generation: read }) });
    await expect(loadXeroCashCreditBacking(db, ["P"])).rejects.toBeInstanceOf(XeroCashCreditBackingChangedError);
  });
});

describe("earlier member's-own-money grants (#5204, named acceptance item of 22 Nov 2026)", () => {
  const members = [{ id: "m1", xeroContactId: "contact-1" }];
  const grant = (id: string, amountCents: number, reviewedAt: string, extra: Row = {}): Row => ({
    id, memberId: "m1", amountCents, status: "APPROVED", xeroCashCreditId: null, grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: null, reviewedAt: new Date(reviewedAt), createdAt: new Date(reviewedAt), ...extra,
  });
  const grants = [
    grant("own-money", 30_000, "2026-06-09T13:00:00.000Z"), // 10 Jun 01:00 in New Zealand: on the document's date
    grant("before-choice", 500, "2026-06-20T00:00:00.000Z", { grantAccount: null }),
    grant("before-the-money", 700, "2026-06-09T11:00:00.000Z"), // 9 Jun 23:00 in New Zealand
    grant("goodwill", 900, "2026-06-20T00:00:00.000Z", { grantAccount: "GOODWILL" }),
    grant("pending", 1_100, "2026-06-20T00:00:00.000Z", { status: "PENDING", reviewedAt: null }), // still asked for: counts from when it was made
    grant("rejected", 1_200, "2026-06-20T00:00:00.000Z", { status: "REJECTED" }),
    grant("a-conversion", 1_300, "2026-06-20T00:00:00.000Z", { grantAccount: null, xeroCashCreditId: "P" }),
    grant("a-deduction", -1_500, "2026-06-20T00:00:00.000Z", { grantAccount: null }),
    grant("a-receipt", 1_700, "2026-06-20T00:00:00.000Z", { grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", approvedCredit: { id: "receipt-lot" } }),
    grant("withdrawn", 2_500, "2026-06-20T00:00:00.000Z", { grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", approvedCredit: null }),
  ];

  it("counts own-money and pre-choice grants to the contact's member, approved or pending, from on or after the document's date in the club's calendar", async () => {
    const backings = await loadXeroCashCreditBacking(stub([], [], { members, grants }), ["P", "Q"]);
    expect(backings.get("P")!.earlierOwnMoneyGrantCents).toBe(33_300);
    // Of those, the one still asked for, which the queue words apart (PR #5641 review A).
    expect(backings.get("P")!.earlierPendingOwnMoneyGrantCents).toBe(1_100);
    // Another contact's document counts none of them.
    expect(backings.get("Q")!.earlierOwnMoneyGrantCents).toBe(0);
  });

  it("holds an earlier grant back from conversion, and names it as the limit", async () => {
    // A $300 transfer granted as own money, and the same $300 still open in Xero.
    const backing = (await loadXeroCashCreditBacking(stub([], [], { members, grants: [grants[0]!] }), ["P"])).get("P")!;
    expect(conversionRoom(30_000, backing)).toEqual({ cents: 0, limitedBy: "EARLIER_OWN_MONEY_GRANT", unconvertedCents: 30_000 });
    expect(conversionRoom(50_000, backing)).toEqual({ cents: 20_000, limitedBy: "EARLIER_OWN_MONEY_GRANT", unconvertedCents: 50_000 });
  });
});

describe("conversionRoom: the one room-to-convert rule (#5204 review, INV-SSOT)", () => {
  const backing = (over: Partial<XeroCashCreditBacking> = {}): XeroCashCreditBacking => ({
    freeCentsByMember: new Map(), unallocatedHeldCents: 0, deductedCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierOwnMoneyGrantCents: 0, earlierPendingOwnMoneyGrantCents: 0, appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false, ...over,
  });

  it("is the whole balance with nothing converted, and none while any credit is returning", () => {
    expect(conversionRoom(5_000, undefined)).toEqual({ cents: 5_000, limitedBy: null, unconvertedCents: 5_000 });
    expect(conversionRoom(5_000, backing())).toEqual({ cents: 5_000, limitedBy: null, unconvertedCents: 5_000 });
    expect(conversionRoom(5_000, backing({ returningCents: 1 }))).toEqual({ cents: 0, limitedBy: "RETURNING", unconvertedCents: 5_000 });
  });

  it("takes off the converted credit Xero still holds, then earlier grants", () => {
    const converted = backing({ freeCentsByMember: new Map([["m1", 1_000]]), unallocatedHeldCents: 500 });
    expect(conversionRoom(5_000, converted)).toEqual({ cents: 3_500, limitedBy: "ALREADY_CREDIT", unconvertedCents: 3_500 });
    expect(conversionRoom(5_000, { ...converted, earlierOwnMoneyGrantCents: 3_000 })).toEqual({ cents: 500, limitedBy: "EARLIER_OWN_MONEY_GRANT", unconvertedCents: 3_500 });
    expect(conversionRoom(1_000, converted)).toEqual({ cents: 0, limitedBy: "ALREADY_CREDIT", unconvertedCents: 0 });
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

describe("the app's own receipts (#5527)", () => {
  const members = [{ id: "m1", xeroContactId: "contact-1" }];
  const receiptDocument: Row = {
    id: "R", kind: "OVERPAYMENT", xeroContactId: "contact-1", documentDate: new Date("2026-06-20T00:00:00.000Z"),
    totalCents: 9_000, appReceiptMemberCreditId: "receipt-lot", bankReconciled: null,
  };
  const withDocuments = (documents: Row[], credits: Row[] = []) => {
    const db = stub(credits, [], { members });
    const pickDocuments = (where: unknown) => documents.filter((row) => matchesWhere(row, where as Record<string, unknown>));
    return { ...db, xeroCashCredit: { findMany: async ({ where }: { where: unknown }) => pickDocuments(where) } } as unknown as Prisma.TransactionClient;
  };

  it("never converts the overpayment the app created for a credit, even once the credit is deducted", async () => {
    const credits = [lot("receipt-lot", "m1", 9_000, "R"), { ...lot("deduction", "m1", -9_000, "R") }];
    const backing = (await loadXeroCashCreditBacking(withDocuments([receiptDocument], credits), ["R"])).get("R")!;
    expect(conversionRoom(9_000, backing)).toEqual({ cents: 0, limitedBy: "APP_RECEIPT", unconvertedCents: 9_000 });
  });

  it("converts nothing on the contact while a credit's receipt is still being recorded", async () => {
    const pendingLot = { ...lot("waiting", "m1", 5_000, null), approvalRequest: { ownMoneyReceiptAccount: "STRIPE_BANK" } };
    const backing = (await loadXeroCashCreditBacking(withDocuments([DOCUMENTS[0]!], [pendingLot]), ["P"])).get("P")!;
    expect(conversionRoom(9_000, backing)).toEqual({ cents: 0, limitedBy: "RECEIPT_PENDING", unconvertedCents: 9_000 });
  });

  it("holds back a like overpayment near an app receipt's date, and not one outside the window or for other cents", async () => {
    const twin = (id: string, date: string, totalCents = 9_000): Row => ({ ...receiptDocument, id, appReceiptMemberCreditId: null, documentDate: new Date(`${date}T00:00:00.000Z`), totalCents });
    const documents = [receiptDocument, twin("near", "2026-07-04"), twin("far", "2026-07-05"), twin("other-cents", "2026-06-21", 9_001)];
    const backings = await loadXeroCashCreditBacking(withDocuments(documents), ["near", "far", "other-cents"]);
    expect(conversionRoom(9_000, backings.get("near")).limitedBy).toBe("POSSIBLE_RECEIPT_DUPLICATE");
    expect(conversionRoom(9_000, backings.get("far")).limitedBy).toBeNull();
    expect(conversionRoom(9_001, backings.get("other-cents")).limitedBy).toBeNull();
  });
});
