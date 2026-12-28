import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { earlierGrant, earlierGrants } from "./support/earlier-grants";
import { matchesWhere } from "./support/prisma-where";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { backedCentsXeroHolds, conversionRoom, duplicateAdvice, loadXeroCashCreditBacking, marksStillInXeroCents, namedDeductionCapCents, readingIsSettled, settledOutsideAppCents, XeroCashCreditBackingChangedError, xeroShortOfCreditCents, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { unmarkedAdviceCents } from "@/lib/xero-cash-credit-earlier-grants";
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
  /** The app's own receipts. */
  receipts?: Row[];
  /** Called on each read of the slices, so a test can change them between reads. */
  onSliceRead?: (read: number) => void;
  /** Called on each read of the holders' lots, so a test can move a lot before it. */
  onLotRead?: (read: number) => void;
  /** Called on each count of the grants' members' credit rows (before and after their deductions), so a test can merge a member before it. */
  onCreditCount?: (read: number) => void;
}

/** Rows as an ascending `orderBy` returns them; as given without one, or for keys these rows leave out. */
function inOrder(rows: Row[], orderBy: Record<string, "asc">[] | undefined): Row[] {
  const keys = (orderBy ?? []).map((key) => Object.keys(key)[0]!);
  const compare = (a: Row, b: Row) => keys.map((key) => Number(a[key]) - Number(b[key])).find((difference) => difference < 0 || difference > 0) ?? 0;
  return [...rows].sort(compare);
}

function stub(credits: Row[], slices: Row[], options: StubOptions = {}) {
  let sliceReads = 0;
  let lotReads = 0;
  let creditCounts = 0;
  const requests = () => (options.grants ?? []).map((row) => ({ xeroCashCreditId: null, overlapGrantRequestId: null, overlapXeroCashCreditId: null, overlapWithdrawnAt: null, ...row }));
  const pick = (rows: Row[], where: unknown) => rows.filter((row) => matchesWhere(row, where as Record<string, unknown>));
  const sum = (rows: Row[], by: string[], field: string) => {
    const groups = new Map<string, Row[]>();
    for (const row of rows) groups.set(JSON.stringify(by.map((k) => row[k])), [...(groups.get(JSON.stringify(by.map((k) => row[k]))) ?? []), row]);
    return [...groups.values()].map((group) => ({ ...Object.fromEntries(by.map((k) => [k, group[0]![k]])), _sum: { [field]: group.reduce((t, r) => t + Number(r[field]), 0) }, _count: { _all: group.length } }));
  };
  return {
    memberCredit: {
      findMany: async ({ where, distinct, orderBy }: { where: unknown; distinct?: string[]; orderBy?: Record<string, "asc">[] }) => {
        // Only the read of who holds what asks for distinct members.
        if (!distinct) options.onLotRead?.(++lotReads);
        const rows = inOrder(pick(credits, where), orderBy);
        return distinct ? [...new Map(rows.map((r) => [r.memberId, { memberId: r.memberId }])).values()] : rows;
      },
      groupBy: async ({ by, where, _count }: { by: string[]; where: unknown; _count?: unknown }) => {
        if (_count) options.onCreditCount?.(++creditCounts);
        return sum(pick(credits, where), by, "amountCents");
      },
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
    xeroCashCredit: { findMany: async ({ where }: { where: unknown }) => pick([...DOCUMENTS, ...(options.receipts ?? [])], where) },
    member: { findMany: async ({ where }: { where: unknown }) => pick(options.members ?? [], where) },
    adminCreditAdjustmentRequest: { findMany: async ({ where }: { where: unknown }) => pick(requests(), where) },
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
    expect(backing.expectedInXeroCents).toBe(9_000);
  });

  it("expects Xero to hold the document's total, less the app's allocations there and finance's approved marks on it (#5682)", async () => {
    const marks = [
      { id: "approved", status: "APPROVED", amountCents: 600, overlapXeroCashCreditId: "P" },
      { id: "waiting", status: "PENDING", amountCents: 50, overlapXeroCashCreditId: "P" },
      { id: "withdrawn", status: "APPROVED", amountCents: 3, overlapXeroCashCreditId: "P", overlapWithdrawnAt: READ_AT },
      { id: "elsewhere", status: "APPROVED", amountCents: 7, overlapXeroCashCreditId: "Q" },
      // On a grant of "m2", whom the document's contact is not linked to: what finance settled on it still left it.
    ].map((mark) => ({ overlapWithdrawnAt: null, overlapGrantRequestId: "grant", memberId: "m2",
      overlapGrantRequest: { id: "grant", memberId: "m2", amountCents: 1_000, reviewedAt: new Date("2026-06-11T13:00:00.000Z"), createdAt: READ_AT }, overlapXeroCashCredit: DOCUMENTS[0], ...mark }));
    const db = stub(credits, slices, { members: [{ id: "m1", xeroContactId: "contact-1" }], grants: marks });
    // 9,000 - 1,000 allocated - 600 marked. The 700 held but not allocated is still in Xero.
    const backing = (await loadXeroCashCreditBacking(db, ["P"])).get("P")!;
    expect(backing.expectedInXeroCents).toBe(7_400);
    // Every one that is live is there to list, so a mistaken one can be withdrawn. 13:00 UTC is the next day here.
    const grant = { requestId: "grant", memberId: "m2", amountCents: 1_000, grantedOn: "2026-06-12" };
    const document = { id: "P", kind: "OVERPAYMENT", documentDate: "2026-06-10", totalCents: 9_000 };
    expect(backing.overlapMarks).toEqual([
      { mark: { requestId: "approved", amountCents: 600, pending: false, document }, grant },
      { mark: { requestId: "waiting", amountCents: 50, pending: true, document }, grant },
    ]);
    expect(backing.earlierGrants).toEqual([]);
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

describe("loadXeroCashCreditBacking: a document whose saved contact, date or total is not the one read (ALP-1278, ALP-1292)", () => {
  it("refuses it, naming the document's kind, and judges one whose saved contact is the one read", async () => {
    const reading = { xeroContactId: "contact-1", documentDate: new Date("2026-06-10T00:00:00Z"), totalCents: 9_000 };
    await expect(loadXeroCashCreditBacking(stub([], []), ["P"], { reading: { ...reading, xeroContactId: "contact-2" } }))
      .rejects.toThrow(new XeroCashCreditBackingChangedError("This overpayment now belongs to another contact in Xero. Refresh the list from Xero, then check it again."));
    expect((await loadXeroCashCreditBacking(stub([], []), ["P"], { reading })).get("P")).toBeDefined();
    await expect(loadXeroCashCreditBacking(stub([], []), ["Q"], { reading: { ...reading, xeroContactId: "contact-2", totalCents: 4_000 } }))
      .rejects.toThrow(/different date or total/);
  });

  it("finds a receipt it may be the second record of by the receipt's saved contact, or by the contact of the member it was for", async () => {
    // A used-up receipt keeps the contact it was saved on, and a refresh can move it while the backing is read.
    const receipt = (xeroContactId: string, linked: string | null, totalCents = 9_000) => ({
      ...DOCUMENTS[0]!, id: "R", totalCents, xeroContactId, appReceiptMemberCreditId: "lot-R", appReceiptLot: { member: { xeroContactId: linked } },
    });
    const held = async (row: Row) => (await loadXeroCashCreditBacking(stub([], [], { receipts: [row] }), ["P"])).get("P")!.possibleReceiptDuplicate;
    expect(await held(receipt("contact-1", null))).toBe(true);
    expect(await held(receipt("contact-old", "contact-1"))).toBe(true);
    expect(await held(receipt("contact-old", "contact-1", 8_999))).toBe(false);
    expect(await held(receipt("contact-old", "contact-other"))).toBe(false);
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

describe("loadXeroCashCreditBacking: a holder merged away between its reads (ALP-1212)", () => {
  it("reads the holders again when a merge moves a lot before the lots are read, so its cents are never missed", async () => {
    const credits = [lot("lot-1", "lee", 15_000, "P")];
    const backing = (await loadXeroCashCreditBacking(stub(credits, [], {
      onLotRead: (read) => {
        if (read === 1) credits[0]!.memberId = "max";
      },
    }), ["P"])).get("P")!;
    expect([...backing.freeCentsByMember]).toEqual([["max", 15_000]]);
    expect(backedCentsXeroHolds(backing)).toBe(15_000);
  });

  it("gives up, changing nothing, when the holders change on every read", async () => {
    const credits = [lot("lot-1", "lee", 15_000, "P")];
    const db = stub(credits, [], { onLotRead: (read) => Object.assign(credits[0]!, { memberId: `survivor-${read}` }) });
    await expect(loadXeroCashCreditBacking(db, ["P"])).rejects.toBeInstanceOf(XeroCashCreditBackingChangedError);
  });
});

describe("loadXeroCashCreditBacking: an earlier grant's member merged between its reads (ALP-1212)", () => {
  const AT = new Date("2026-06-20T00:00:00.000Z");
  /** Lee's $100 grant of ordinary credit, kept in the reading by the approved $100 deduction from the document that names it. */
  const leesGrant = (): Row => ({
    id: "grant", memberId: "lee", amountCents: 10_000, status: "APPROVED", grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: null, reviewedAt: AT, createdAt: AT, ownMoneyGrantConfirmation: null,
    approvedCredit: { id: "grant-lot", xeroCreditNoteId: null, xeroCashCreditId: null, createdAt: AT },
    overlapMarks: [{ id: "named", amountCents: -10_000, status: "APPROVED", overlapWithdrawnAt: null, overlapGrantRequestId: "grant", overlapXeroCashCreditId: "P", overlapXeroCashCredit: DOCUMENTS[0] }],
  });
  const grantLot = { ...lot("grant-lot", "lee", 10_000, null), createdAt: AT };
  const read = async (credits: Row[], grants: Row[], options: StubOptions) =>
    (await loadXeroCashCreditBacking(stub(credits, [], { grants, ...options }), ["P"])).get("P")!.earlierGrants
      .map(({ memberId, roomCents, namedHereCents }) => ({ memberId, roomCents, namedHereCents }));
  const moveCredit = (credits: Row[], from: string, to: string) => { for (const row of credits) if (row.memberId === from) row.memberId = to; };

  it.each([["before the first count", 1], ["after the deductions are read", 2]])("reads the grants again when their member is merged away %s, so no deduction is missed", async (_when, at) => {
    const grants = [leesGrant()];
    const credits = [{ ...grantLot }, lot("own-deduction", "lee", -10_000, null)];
    const counts: number[] = [];
    const found = await read(credits, grants, { onCreditCount: (count) => {
      counts.push(count);
      if (count !== at) return;
      grants[0]!.memberId = "max";
      moveCredit(credits, "lee", "max");
    } });
    expect(found).toEqual([{ memberId: "max", roomCents: 0, namedHereCents: 0 }]);
    expect(counts).toEqual([1, 2, 3, 4]);
  });

  it("reads them again when another member is merged into theirs, so no other member's deduction frees room to convert", async () => {
    const credits = [{ ...grantLot }, { ...lot("max-lot", "max", 10_000, null), createdAt: new Date("2026-05-01T00:00:00.000Z") }, lot("max-deduction", "max", -10_000, null)];
    // The lots are the first read of the member's rows, their deductions the second.
    const found = await read(credits, [leesGrant()], { onLotRead: (reads) => { if (reads === 2) moveCredit(credits, "max", "lee"); } });
    expect(found).toEqual([{ memberId: "lee", roomCents: 10_000, namedHereCents: 10_000 }]);
  });

  it("reads them again when a member with a grant of their own is merged into theirs before the first count", async () => {
    // Max's $100 grant, all deducted again, becomes Lee's: the deduction answers Lee's older grant, and Max's holds back $100.
    const grants: Row[] = [leesGrant(), { ...leesGrant(), id: "max-grant", memberId: "max", overlapMarks: [], approvedCredit: { id: "max-lot", xeroCreditNoteId: null, xeroCashCreditId: null, createdAt: AT } }];
    const credits = [{ ...grantLot }, { ...lot("max-lot", "max", 10_000, null), createdAt: AT }, lot("max-deduction", "max", -10_000, null)];
    const found = await read(credits, grants, { members: [{ id: "lee", xeroContactId: "contact-1" }], onCreditCount: (count) => {
      if (count !== 1) return;
      grants[1]!.memberId = "lee";
      moveCredit(credits, "max", "lee");
    } });
    expect(found.map(({ memberId, roomCents }) => ({ memberId, roomCents }))).toEqual([{ memberId: "lee", roomCents: 0 }, { memberId: "lee", roomCents: 10_000 }]);
  });

  it("gives up, changing nothing, when the grant's member changes on every read", async () => {
    const grants = [leesGrant()];
    const counts: number[] = [];
    await expect(read([{ ...grantLot }], grants, { onCreditCount: (count) => {
      counts.push(count);
      grants[0]!.memberId = `survivor-${count}`;
    } })).rejects.toBeInstanceOf(XeroCashCreditBackingChangedError);
    expect(counts).toHaveLength(6);
  });
});

describe("earlier member's-own-money grants (#5204, named acceptance item of 22 Nov 2026)", () => {
  const members = [{ id: "m1", xeroContactId: "contact-1" }];
  const grant = (id: string, amountCents: number, reviewedAt: string, extra: Row = {}): Row => ({
    id, memberId: "m1", amountCents, status: "APPROVED", xeroCashCreditId: null, overlapGrantRequestId: null, overlapMarks: [], approvedCredit: null, grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: null, reviewedAt: new Date(reviewedAt), createdAt: new Date(reviewedAt), ...extra,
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
    grant("a-mark", 1_400, "2026-06-20T00:00:00.000Z", { grantAccount: null, overlapGrantRequestId: "own-money" }), // adds no credit (#5682)
    grant("a-receipt", 1_700, "2026-06-20T00:00:00.000Z", { grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", approvedCredit: { id: "receipt-lot", xeroCreditNoteId: null, xeroCashCreditId: "R", createdAt: READ_AT } }),
    grant("withdrawn", 2_500, "2026-06-20T00:00:00.000Z", { grantAccount: null, ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK", approvedCredit: null }),
  ];

  it("counts own-money and pre-choice grants to the contact's member, approved or pending, from on or after the document's date in the club's calendar", async () => {
    const backings = await loadXeroCashCreditBacking(stub([], [], { members, grants }), ["P", "Q"]);
    // The one still asked for is told apart, which the queue words differently (PR #5641 review A).
    expect(backings.get("P")!.earlierGrants.map((g) => [g.requestId, g.grantedOn, g.roomCents, g.adviceCents, g.pending])).toEqual([
      ["own-money", "2026-06-10", 30_000, 30_000, false],
      ["before-choice", "2026-06-20", 500, 500, false],
      ["pending", "2026-06-20", 1_100, 1_100, true],
      ["a-receipt", "2026-06-20", 1_700, 1_700, false],
    ]);
    // Another contact's document counts none of them.
    expect(backings.get("Q")!.earlierGrants).toEqual([]);
  });

  it("carries finance's marks on a grant to every document it counts against, and takes none off its room (#5682)", async () => {
    const overlapMarks = [
      { id: "mark-1", amountCents: 10_000, status: "APPROVED", overlapXeroCashCredit: DOCUMENTS[0] }, { id: "mark-2", amountCents: 2_000, status: "PENDING", overlapXeroCashCredit: DOCUMENTS[1] },
    ];
    const [counted] = (await loadXeroCashCreditBacking(stub([], [], { members, grants: [{ ...grants[0]!, overlapMarks }] }), ["P"])).get("P")!.earlierGrants;
    expect(counted).toMatchObject({ roomCents: 30_000, adviceCents: 30_000, marks: [
      { requestId: "mark-1", amountCents: 10_000, pending: false, document: { id: "P" } }, { requestId: "mark-2", amountCents: 2_000, pending: true, document: { id: "Q", documentDate: null } },
    ] });
    // Only the approved one ends advice.
    expect(unmarkedAdviceCents(counted!)).toBe(20_000);
  });

  it("holds an earlier grant back from conversion, and names it as the limit", async () => {
    // A $300 transfer granted as own money, and the same $300 still open in Xero.
    const backing = (await loadXeroCashCreditBacking(stub([], [], { members, grants: [grants[0]!] }), ["P"])).get("P")!;
    expect(conversionRoom(30_000, backing)).toEqual({ cents: 0, limitedBy: "EARLIER_OWN_MONEY_GRANT", balanceCents: 30_000, unconvertedCents: 30_000 });
    expect(conversionRoom(50_000, backing)).toEqual({ cents: 20_000, limitedBy: "EARLIER_OWN_MONEY_GRANT", balanceCents: 50_000, unconvertedCents: 50_000 });
  });
});

describe("a grant counts net of what was deducted from its own credit (#5682)", () => {
  const members = [{ id: "m1", xeroContactId: "contact-1" }];
  const GRANTED_AT = new Date("2026-06-20T00:00:00.000Z");
  const grantOf = (credit: Row, extra: Row = {}): Row => ({
    id: "grant", memberId: "m1", amountCents: 10_000, status: "APPROVED", xeroCashCreditId: null, overlapGrantRequestId: null, overlapMarks: [], grantAccount: "MEMBER_OWN_MONEY",
    ownMoneyReceiptAccount: null, reviewedAt: GRANTED_AT, createdAt: GRANTED_AT, approvedCredit: credit, ...extra,
  });
  const credit = (extra: Row): Row => ({ ...lot("grant-lot", "m1", 10_000, null), createdAt: GRANTED_AT, ...extra });
  const deduction = (id: string, cents: number, extra: Row = {}): Row => ({
    ...lot(id, "m1", -cents, null), createdAt: READ_AT, approvalRequest: { ownMoneyReceiptAccount: null, deductionCorrection: null }, ...extra,
  });
  const left = async (credits: Row[], options: StubOptions) =>
    (await loadXeroCashCreditBacking(stub(credits, [], { members, ...options }), ["P"])).get("P")!.earlierGrants.map((g) => [g.roomCents, g.adviceCents]);
  /**
   * The rows that write the grant's note down or (positive) give it back, an hour apart in this order. A status is an
   * officer's deduction and the state of its Xero correction; without one the row is outside spending, or cents back.
   */
  const onNote = (...rows: readonly (readonly [cents: number, status?: string])[]): Row[] => rows.map(([cents, status], hour) => ({
    ...lot(`note-row-${hour}`, "m1", cents, null), xeroCreditNoteId: "note-1", outsideSpendConvergedAt: new Date(READ_AT.getTime() + hour * 3_600_000),
    deductionCorrectionLine: status ? { correction: { status } } : null,
  }));
  const noted = credit({ xeroCreditNoteId: "note-1" });
  const leftOnNote = (...rows: readonly (readonly [cents: number, status?: string])[]) => left([noted, ...onNote(...rows)], { grants: [grantOf(noted)] });

  it("on a note only it funds: completed corrections count for both, queued ones only for the advice, cancelled for neither", async () => {
    // A cancelled correction's write-down was given back with it.
    expect(await leftOnNote([-3_000, "COMPLETED"], [-2_000, "RESERVED"], [-1_000, "CANCELLED"], [1_000])).toEqual([[7_000, 5_000]]);
    // Never more than the grant.
    expect(await leftOnNote([-12_000, "COMPLETED"])).toEqual([[0, 0]]);
    // Another note's, or another member's on this one, counts for nothing.
    const [own] = onNote([-4_000, "COMPLETED"]);
    expect(await left([noted, { ...own, xeroCreditNoteId: "note-2" }, { ...own, memberId: "m2" }], { grants: [grantOf(noted)] })).toEqual([[10_000, 10_000]]);
  });

  it("on a note whose completed correction was undone in Xero: only what still stands, a queued one's cents aside", async () => {
    expect(await leftOnNote([-4_000, "COMPLETED"], [4_000])).toEqual([[10_000, 10_000]]);
    expect(await leftOnNote([-4_000, "COMPLETED"], [1_500])).toEqual([[7_500, 7_500]]);
    expect(await leftOnNote([-4_000, "COMPLETED"], [4_000], [-2_000, "RESERVED"])).toEqual([[10_000, 8_000]]);
  });

  it.each([
    ["spending before a correction that is then undone never stands in for it", [[-6_000], [-4_000, "COMPLETED"], [4_000]], 10_000],
    ["nor does spending after the undo", [[-4_000, "COMPLETED"], [4_000], [-6_000]], 10_000],
    ["spending undone before the correction takes nothing off it", [[-6_000], [6_000], [-4_000, "COMPLETED"]], 6_000],
    ["spending that stands leaves the correction counted", [[-6_000], [-4_000, "COMPLETED"]], 6_000],
    ["cents back beyond the corrections come off the spending", [[-6_000], [-4_000, "COMPLETED"], [7_000], [-2_000, "COMPLETED"]], 8_000],
    ["cents that came back beside both are taken to be the correction's, which errs toward holding back", [[-6_000], [-4_000, "COMPLETED"], [6_000]], 10_000],
  ] as const)("on a note also spent in Xero outside the app: %s", async (_name, rows, cents) => {
    expect(await leftOnNote(...rows)).toEqual([[cents, cents]]);
    // The rows' own times decide, not the order they are read in.
    expect(await left([noted, ...onNote(...rows).reverse()], { grants: [grantOf(noted)] })).toEqual([[cents, cents]]);
  });

  it("on a note that funds another credit too, in full: the rows do not say whose cents went", async () => {
    const sharing = { ...noted, id: "other-lot" };
    expect(await left([noted, sharing, ...onNote([-3_000, "COMPLETED"])], { grants: [grantOf(noted)] })).toEqual([[10_000, 10_000]]);
  });

  it("with its own Xero receipt: the deductions stamped with that receipt, and no other document's", async () => {
    const receipt = credit({ xeroCashCreditId: "R" });
    const credits = [receipt, deduction("own", 4_000, { xeroCashCreditId: "R" }), deduction("other", 2_500, { xeroCashCreditId: "Q" })];
    expect(await left(credits, { grants: [grantOf(receipt, { grantAccount: null, ownMoneyReceiptAccount: "STRIPE_BANK" })] })).toEqual([[6_000, 6_000]]);
  });

  it("with neither: the noteless deductions placed on it, and never cents deducted before it existed", async () => {
    const plain = credit({});
    expect(await left([plain, deduction("d1", 4_000)], { grants: [grantOf(plain)] })).toEqual([[6_000, 6_000]]);
    // An older noteless credit takes the deduction first.
    const older = { ...lot("older", "m1", 3_000, null), createdAt: new Date("2026-06-01T00:00:00.000Z") };
    expect(await left([older, plain, deduction("d1", 4_000)], { grants: [grantOf(plain)] })).toEqual([[9_000, 9_000]]);
    // Deducted before the grant's credit was written: it came off credit since gone, not off this one.
    expect(await left([plain, deduction("early", 4_000, { createdAt: new Date("2026-06-10T00:00:00.000Z") })], { grants: [grantOf(plain)] })).toEqual([[10_000, 10_000]]);
  });

  it("with neither, and a deduction whose queued Xero correction covers part of it: that deduction frees no room yet", async () => {
    const plain = credit({});
    const queued = deduction("d1", 4_000, { approvalRequest: { ownMoneyReceiptAccount: null, deductionCorrection: { status: "RESERVED" } } });
    expect(await left([plain, queued], { grants: [grantOf(plain)] })).toEqual([[10_000, 6_000]]);
  });

  it("with neither, beside an older credit and two deductions: cents a queued or cancelled one may have taken are not final", async () => {
    const plain = credit({});
    const older = { ...lot("older", "m1", 4_000, null), createdAt: new Date("2026-06-01T00:00:00.000Z") };
    const second = (status: string) => deduction("d2", 4_000, { approvalRequest: { ownMoneyReceiptAccount: null, deductionCorrection: { status } } });
    const withSecond = (status: string) => left([older, plain, deduction("d1", 4_000), second(status)], { grants: [grantOf(plain)] });
    // $80 deducted and $40 of it placed on the grant. Which deduction that was is not recorded, so it is taken to be
    // the one that can still be undone: it frees no room while queued, and counts for nothing once cancelled.
    expect(await withSecond("RESERVED")).toEqual([[10_000, 6_000]]);
    expect(await withSecond("CANCELLED")).toEqual([[10_000, 10_000]]);
    expect(await withSecond("COMPLETED")).toEqual([[6_000, 6_000]]);
  });
});

describe("readingIsSettled: when a reading of Xero's balance can be judged (#5682, INV-SSOT)", () => {
  const backing = (over: Partial<XeroCashCreditBacking>): XeroCashCreditBacking => ({
    freeCentsByMember: new Map([["m1", 30_000]]), unallocatedHeldCents: 0, deductedCents: 0, expectedInXeroCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierGrants: [], overlapMarks: [], appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false, ...over,
  });
  const settled = (b: XeroCashCreditBacking, readAt = READ_AT) => readingIsSettled(conversionRoom(30_000, b), b, readAt);

  it("is not while credit is returning, or when a booking's use of the document changed at or after the reading", () => {
    expect(settled(backing({}))).toBe(true);
    expect(settled(backing({ lastSliceChangeAt: new Date(READ_AT.getTime() - 1) }))).toBe(true);
    expect(settled(backing({ lastSliceChangeAt: READ_AT }))).toBe(false);
    expect(settled(backing({ lastSliceChangeAt: new Date(READ_AT.getTime() + 1) }))).toBe(false);
    expect(settled(backing({ returningCents: 1 }))).toBe(false);
  });
});

describe("duplicateAdvice: the one figure for cents a grant may have credited twice (#5682, INV-SSOT)", () => {
  const converted = (grants: XeroCashCreditBacking["earlierGrants"], over: Partial<XeroCashCreditBacking> = {}): XeroCashCreditBacking => ({
    freeCentsByMember: new Map([["m1", 30_000]]), unallocatedHeldCents: 0, deductedCents: 0, expectedInXeroCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierGrants: grants, overlapMarks: [], appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false, ...over,
  });
  const advice = (remainingCents: number, b: XeroCashCreditBacking) => duplicateAdvice(conversionRoom(remainingCents, b), b);
  /** With no mark, deduction or booking in the way, all of the advice can be deducted by name or marked. */
  const unlimited = (approvedCents: number) => ({ approvedCents, pendingCents: 0, deductibleCents: approvedCents, deductionLimit: null, markLimited: false, namedHeldCents: 0 });

  it("names each approved grant with the most of it that can be the duplicate, and counts pending requests first", () => {
    const a = earlierGrant(20_000, { requestId: "a" });
    const b = earlierGrant(5_000, { requestId: "b" });
    // $250 of grants, $100 not converted: $150 may be held twice, at most $150 of it from a and $50 from b.
    expect(advice(40_000, converted([a, b]))).toEqual({ ...unlimited(15_000), approvedGrants: [{ grant: a, cents: 15_000, markableCents: 15_000 }, { grant: b, cents: 5_000, markableCents: 5_000 }] });
    expect(advice(30_000, converted([a, { ...b, pending: true }]))).toMatchObject({ approvedCents: 20_000, pendingCents: 5_000 });
    // Never more than the converted credit Xero still backs.
    expect(advice(30_000, converted([earlierGrant(90_000)]))).toMatchObject({ approvedCents: 30_000 });
  });

  it("lets a mark name every cent of a grant that left Xero outside the app, though the advice to deduct stops at the converted credit", () => {
    const grant = earlierGrant(10_000);
    const over = (expectedInXeroCents: number) => ({ freeCentsByMember: new Map([["m1", 5_000]]), expectedInXeroCents });
    // $150 overpaid, $100 granted, $50 converted, and finance settled the $100: all of it can be marked.
    expect(advice(5_000, converted([grant], over(15_000)))).toEqual({ ...unlimited(5_000), approvedGrants: [{ grant, cents: 10_000, markableCents: 10_000 }] });
    // $100 overpaid and $50 settled: the other $50 of the grant really is credited twice, and cannot be marked with it.
    expect(advice(5_000, converted([grant], over(10_000)))).toEqual({ ...unlimited(5_000), approvedGrants: [{ grant, cents: 5_000, markableCents: 5_000 }] });
    // A request that can only be rejected is counted first here too.
    const request = earlierGrant(2_000, { requestId: "request", pending: true });
    expect(advice(5_000, converted([grant, request], over(17_000)))).toMatchObject({ approvedCents: 3_000, pendingCents: 2_000, approvedGrants: [{ grant, cents: 10_000, markableCents: 10_000 }] });
  });

  it("counts converted credit Xero no longer holds as short, never as money a mark could settle", () => {
    const b = converted([earlierGrant(10_000)], { expectedInXeroCents: 30_000 });
    const left = (remainingCents: number) => [settledOutsideAppCents(conversionRoom(remainingCents, b), b), xeroShortOfCreditCents(remainingCents, b)];
    // $300 overpaid and all converted: $100 that leaves by hand is converted credit.
    expect(left(30_000)).toEqual([0, 0]);
    expect(left(20_000)).toEqual([0, 10_000]);
    // $200 converted: the first $100 to leave was never converted, and only what goes after it is short.
    const part = { ...b, freeCentsByMember: new Map([["m1", 20_000]]) };
    expect(settledOutsideAppCents(conversionRoom(20_000, part), part)).toBe(10_000);
    expect(settledOutsideAppCents(conversionRoom(15_000, part), part)).toBe(10_000);
    expect(xeroShortOfCreditCents(15_000, part)).toBe(5_000);
  });

  it("judges nothing while credit is returning, for the app's own receipt, or for a grant confirmed to be different money", () => {
    const none = { ...unlimited(0), approvedGrants: [] };
    expect(advice(30_000, converted([earlierGrant(10_000)], { returningCents: 1 }))).toEqual(none);
    expect(advice(30_000, converted([earlierGrant(10_000)], { appReceipt: true }))).toEqual(none);
    expect(advice(30_000, converted([earlierGrant(10_000, { confirmedDifferent: true })]))).toEqual(none);
  });

  // ALP-1205 (`INV-PAY-187`): one sum that leaves Xero never answers both a mark and a deduction naming a grant.
  describe("beside a mark or a deduction that names the document", () => {
    const names = (amountCents: number) => ({ requestId: "r", amountCents, pending: false, document: { id: "D", kind: "OVERPAYMENT" as const, documentDate: null, totalCents: 40_000, remainingCents: 40_000 } });

    it("takes no named deduction while a marked cent is still in Xero, and takes them again once it has left", () => {
      // $400 overpaid, $300 converted, a $300 grant for the same money: $100 held back, $200 twice. An ordinary $100
      // deduction took goodwill, and its $100 is marked, though no money left Xero.
      const grant = earlierGrant(30_000, { marks: [names(10_000)] });
      const b = converted([grant], { expectedInXeroCents: 30_000, overlapMarks: [{ mark: names(10_000), grant }] });
      expect(marksStillInXeroCents(conversionRoom(40_000, b), b)).toEqual({ leastCents: 10_000, mostCents: 10_000 });
      expect(advice(40_000, b)).toMatchObject({ approvedCents: 10_000, deductibleCents: 0, deductionLimit: "MARK_STILL_IN_XERO", markLimited: false });
      // One cent short of having left still counts.
      expect(advice(30_001, b)).toMatchObject({ deductibleCents: 0, deductionLimit: "MARK_STILL_IN_XERO" });
      // Finance settled $100 in Xero: the mark is true now, and the $200 still credited twice can be deducted.
      expect(advice(30_000, b)).toMatchObject({ approvedCents: 20_000, deductibleCents: 20_000, deductionLimit: null });
      // A booking's $50 Xero has given out and the app has not recorded must not pass for marked money.
      const used = { ...b, freeCentsByMember: new Map([["m1", 25_000]]), unallocatedHeldCents: 5_000 };
      expect(advice(34_999, used)).toMatchObject({ deductibleCents: 0, deductionLimit: "MARK_STILL_IN_XERO" });
      // Once the marked $100 has left, only that use could make it read as still there. The mark is right, so it is not blamed.
      expect(marksStillInXeroCents(conversionRoom(30_000, used), used)).toEqual({ leastCents: 0, mostCents: 5_000 });
      expect(advice(30_000, used)).toMatchObject({ deductibleCents: 0, deductionLimit: "BOOKING_USE_UNRECORDED" });
    });

    it("once a deduction names the document, lets a mark name only what left Xero beyond it", () => {
      // The same money, deducted by name first for $100.
      const grant = earlierGrant(30_000, { adviceCents: 20_000, namedHereCents: 10_000 });
      const b = converted([grant], { freeCentsByMember: new Map([["m1", 20_000]]), deductedCents: 10_000, expectedInXeroCents: 40_000 });
      const at = (remainingCents: number, over: Partial<XeroCashCreditBacking> = {}) => {
        const { approvedCents, markLimited, approvedGrants: [duplicate] } = advice(remainingCents, { ...b, ...over });
        return { approvedCents, markLimited, cents: duplicate!.cents, markableCents: duplicate!.markableCents };
      };
      expect(at(40_000)).toEqual({ approvedCents: 10_000, markLimited: true, cents: 10_000, markableCents: 0 });
      // The first $100 to leave is the deducted money. Only the held-back $100, going after it, can be marked.
      expect(at(30_000)).toEqual({ approvedCents: 10_000, markLimited: true, cents: 10_000, markableCents: 0 });
      expect(at(20_000)).toEqual({ approvedCents: 20_000, markLimited: true, cents: 20_000, markableCents: 10_000 });
      // $40 of what left may be a booking's use the app has not recorded: that much is not markable yet.
      expect(at(20_000, { freeCentsByMember: new Map([["m1", 16_000]]), unallocatedHeldCents: 4_000 })).toMatchObject({ markableCents: 6_000 });
    });

    it("counts none of a booking's unrecorded use as credited twice when deducting by name", () => {
      // $300 overpaid, $100 granted, $200 converted, $50 on a booking. Nothing is credited twice.
      const b = converted([earlierGrant(10_000)], { freeCentsByMember: new Map([["m1", 15_000]]), unallocatedHeldCents: 5_000, expectedInXeroCents: 30_000 });
      expect(advice(30_000, b)).toMatchObject({ approvedCents: 0, deductibleCents: 0, deductionLimit: null });
      // Xero has given the $50 out and the app has not recorded it: the page reads $50 too high.
      expect(advice(25_000, b)).toMatchObject({ approvedCents: 5_000, deductibleCents: 0, deductionLimit: "BOOKING_USE_UNRECORDED" });
      // With $80 of a $180 grant really held twice, the $80 can go now.
      const twice = { ...b, earlierGrants: [earlierGrant(18_000)] };
      expect(advice(25_000, twice)).toMatchObject({ approvedCents: 13_000, deductibleCents: 8_000, deductionLimit: "BOOKING_USE_UNRECORDED" });
    });
  });
});

// ALP-1205 (#5682): a deduction that names its grant and its document. Every figure is an example, to the cent.
describe("a deduction naming the duplicate it is for (INV-PAY-187)", () => {
  const members = [{ id: "m1", xeroContactId: "contact-1" }, { id: "m2", xeroContactId: "contact-2" }];
  const document = (id: string, totalCents: number, day: string, xeroContactId = "contact-1"): Row => ({
    id, kind: "OVERPAYMENT", xeroContactId, documentDate: new Date(`2026-06-${day}T00:00:00.000Z`), totalCents, remainingCents: totalCents, appReceiptMemberCreditId: null, bankReconciled: null,
  });
  const naming = (grantId: string, on: Row, cents: number, over: Row = {}): Row => ({
    id: `${grantId}-names-${String(on.id)}-${cents}`, memberId: "m1", status: "APPROVED", amountCents: -cents, grantAccount: null, overlapGrantRequestId: grantId, overlapXeroCashCreditId: on.id, overlapXeroCashCredit: on, ...over,
  });
  const grant = (id: string, amountCents: number, named: Row[] = [], over: Row = {}): Row => ({
    id, memberId: "m1", status: "APPROVED", amountCents, grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: null, ownMoneyGrantConfirmation: null, approvedCredit: null,
    reviewedAt: READ_AT, createdAt: READ_AT, overlapMarks: named, ...over,
  });
  /** What one document shows: its grants' [room, advice, named here], what it offers to convert, asks to deduct, and holds as already deducted. */
  async function shown(documents: Row[], credits: Row[], grants: Row[], remaining: Record<string, number> = {}) {
    const db = { ...stub(credits, [], { members, grants }), xeroCashCredit: { findMany: async ({ where }: { where: unknown }) => documents.filter((row) => matchesWhere(row, where as Row)) } } as unknown as Prisma.TransactionClient;
    const backings = await loadXeroCashCreditBacking(db, documents.map((row) => row.id as string));
    return documents.map((row) => {
      const backing = backings.get(row.id as string)!;
      const room = conversionRoom(remaining[row.id as string] ?? (row.totalCents as number), backing);
      const advice = duplicateAdvice(room, backing);
      return { grants: backing.earlierGrants.map((g) => [g.roomCents, g.adviceCents, g.namedHereCents]), offers: room.cents, deduct: advice.approvedCents, named: advice.namedHeldCents, outside: settledOutsideAppCents(room, backing) };
    });
  }
  const older = document("older", 50_000, "01");
  const newer = document("newer", 30_000, "10");
  const taken = (id: string, cents: number, on: Row): Row => lot(id, "m1", -cents, on.id as string);

  it("case 3: answers the advice on every document, and only the one it names still holds the money for finance", async () => {
    const held = [lot("a", "m1", 50_000, "older"), lot("b", "m1", 30_000, "newer")];
    expect(await shown([older, newer], held, [grant("g", 10_000)])).toEqual([
      { grants: [[10_000, 10_000, 0]], offers: 0, deduct: 10_000, named: 0, outside: 0 },
      { grants: [[10_000, 10_000, 0]], offers: 0, deduct: 10_000, named: 0, outside: 0 },
    ]);
    const after = [...held, taken("d", 10_000, newer)];
    const named = [grant("g", 10_000, [naming("g", newer, 10_000)])];
    expect(await shown([older, newer], after, named)).toEqual([
      { grants: [[0, 0, 0]], offers: 0, deduct: 0, named: 0, outside: 0 },
      { grants: [[10_000, 0, 10_000]], offers: 0, deduct: 0, named: 10_000, outside: 0 },
    ]);
    // Finance resolves the $100 in Xero: nothing is asked, nothing is offered, and none of it reads as money a mark could settle.
    expect((await shown([older, newer], after, named, { newer: 20_000 }))[1]).toEqual({ grants: [[10_000, 0, 10_000]], offers: 0, deduct: 0, named: 0, outside: 0 });
  });

  it("two grants: answers the one it names, and still asks for the other, before and after finance resolves the first", async () => {
    const credits = [lot("b", "m1", 30_000, "newer"), taken("d", 10_000, newer)];
    const grants = [grant("g1", 10_000, [naming("g1", newer, 10_000)]), grant("g2", 10_000)];
    expect(await shown([newer], credits, grants)).toEqual([{ grants: [[10_000, 0, 10_000], [10_000, 10_000, 0]], offers: 0, deduct: 10_000, named: 10_000, outside: 0 }]);
    expect(await shown([newer], credits, grants, { newer: 20_000 })).toMatchObject([{ offers: 0, deduct: 10_000, named: 0 }]);
    const both = [grant("g1", 10_000, [naming("g1", newer, 10_000)]), grant("g2", 10_000, [naming("g2", newer, 10_000)])];
    const twice = [...credits, taken("d2", 10_000, newer)];
    expect(await shown([newer], twice, both)).toMatchObject([{ offers: 0, deduct: 0, named: 20_000 }]);
    expect(await shown([newer], twice, both, { newer: 10_000 })).toMatchObject([{ offers: 0, deduct: 0, named: 0 }]);
  });

  it("part held back: asks finance for the named cents apart from the held ones, then lets the held ones be marked", async () => {
    // $400 paid, $300 converted, a $200 grant; $100 named.
    const paid = document("newer", 40_000, "10");
    const credits = [lot("b", "m1", 30_000, "newer"), taken("d", 10_000, paid)];
    const grants = [grant("g", 20_000, [naming("g", paid, 10_000)])];
    expect(await shown([paid], credits, grants)).toMatchObject([{ grants: [[20_000, 10_000, 10_000]], offers: 0, deduct: 0, named: 10_000 }]);
    expect(await shown([paid], credits, grants, { newer: 30_000 })).toMatchObject([{ deduct: 0, named: 0, outside: 0 }]);
    // Both settled in Xero: $100 left outside the app beyond the named cents, and that is what a mark may cover.
    expect(await shown([paid], credits, grants, { newer: 20_000 })).toMatchObject([{ deduct: 10_000, named: 0, outside: 10_000 }]);
  });

  it("a second overpayment: gives up the hold there for the cents named on the first", async () => {
    // $300 converted, $200 not, a $100 grant.
    const second = document("second", 20_000, "12");
    expect((await shown([newer, second], [lot("b", "m1", 30_000, "newer")], [grant("g", 10_000)])).map((d) => [d.offers, d.deduct])).toEqual([[0, 10_000], [10_000, 0]]);
    expect((await shown([newer, second], [lot("b", "m1", 30_000, "newer"), taken("d", 10_000, newer)], [grant("g", 10_000, [naming("g", newer, 10_000)])])).map((d) => [d.offers, d.deduct, d.named])).toEqual([[0, 0, 10_000], [20_000, 0, 0]]);
  });

  it("a grant for more than the overpayment: once it is all deducted and resolved, nothing is asked", async () => {
    const small = document("newer", 5_000, "10");
    const credits = [lot("b", "m1", 5_000, "newer"), taken("d", 5_000, small)];
    const grants = [grant("g", 10_000, [naming("g", small, 5_000)])];
    expect(await shown([small], credits, grants)).toMatchObject([{ offers: 0, deduct: 0, named: 5_000 }]);
    expect(await shown([small], credits, grants, { newer: 0 })).toMatchObject([{ offers: 0, deduct: 0, named: 0 }]);
  });

  it("LIMIT: offers less once the named cents are resolved in Xero, so the page says to convert first", async () => {
    // $500 paid, $300 converted, a $100 grant answered here.
    const paid = document("newer", 50_000, "10");
    const credits = [lot("b", "m1", 30_000, "newer"), taken("d", 10_000, paid)];
    const grants = [grant("g", 10_000, [naming("g", paid, 10_000)])];
    expect(await shown([paid], credits, grants)).toMatchObject([{ offers: 20_000, deduct: 0, named: 10_000 }]);
    expect(await shown([paid], credits, grants, { newer: 40_000 })).toMatchObject([{ offers: 10_000, deduct: 0, named: 0 }]);
    expect(await shown([paid], [...credits, lot("c", "m1", 20_000, "newer")], grants, { newer: 40_000 })).toMatchObject([{ offers: 0, deduct: 0, named: 0 }]);
  });

  it("counts a deduction only once approved, and gives it back when the grant's own credit is deducted too", async () => {
    const credits = [lot("b", "m1", 30_000, "newer")];
    expect(await shown([newer], credits, [grant("g", 10_000, [naming("g", newer, 10_000, { status: "PENDING" })])])).toMatchObject([{ grants: [[10_000, 10_000, 0]], deduct: 10_000, named: 0 }]);
    // $100 named, then $40 of the grant's own credit deducted: $60 is left for the name to answer, and $40 may be converted again.
    const own = { id: "g-credit", memberId: "m1", amountCents: 10_000, type: "ADMIN_ADJUSTMENT", xeroCreditNoteId: "note", xeroCashCreditId: null, openingCreditBatchId: null };
    const correction = (cents: number) => ({ ...lot("own", "m1", -cents, null), xeroCreditNoteId: "note", approvalRequest: null, outsideSpendConvergedAt: READ_AT, deductionCorrectionLine: { correction: { status: "COMPLETED" } } });
    const db = [...credits, taken("d", 10_000, newer), { ...lot("g-credit", "m1", 10_000, null), xeroCreditNoteId: "note" }];
    expect(await shown([newer], [...db, correction(4_000)], [grant("g", 10_000, [naming("g", newer, 10_000)], { approvedCredit: own })]))
      .toEqual([{ grants: [[6_000, 0, 6_000]], offers: 4_000, deduct: 0, named: 6_000, outside: 0 }]);
    // Named $60 here and $40 on a second overpayment, then $50 of its own: the $50 left is held once, on the first, whichever documents are read.
    const second = document("second", 20_000, "12");
    const both = [grant("g", 10_000, [naming("g", newer, 6_000), naming("g", second, 4_000)], { approvedCredit: own })];
    const split = [lot("b", "m1", 30_000, "newer"), taken("d", 6_000, newer), lot("s", "m1", 20_000, "second"), taken("e", 4_000, second), db.at(-1)!, correction(5_000)];
    const [onNewer, onSecond] = [{ grants: [[5_000, 0, 5_000]], offers: 1_000, deduct: 0, named: 5_000, outside: 0 }, { grants: [[0, 0, 0]], offers: 4_000, deduct: 0, named: 0, outside: 0 }];
    expect(await shown([newer, second], split, both)).toEqual([onNewer, onSecond]);
    expect(await shown([second], split, both)).toEqual([onSecond]);
  });

  it("LIMIT: also ends the warning that Xero holds less than the converted credit, which its second officer is told", async () => {
    // $500 converted, a $100 grant, and $100 already paid back to the member: naming the grant answers one $100, not both.
    const paid = document("newer", 50_000, "10");
    const held = [lot("b", "m1", 50_000, "newer")];
    const shortCents = async (credits: Row[], grants: Row[]) => {
      const db = { ...stub(credits, [], { members, grants }), xeroCashCredit: { findMany: async () => [paid] } } as unknown as Prisma.TransactionClient;
      return xeroShortOfCreditCents(40_000, (await loadXeroCashCreditBacking(db, ["newer"])).get("newer")!);
    };
    expect(await shortCents(held, [grant("g", 10_000)])).toBe(10_000);
    const after = [...held, taken("d", 10_000, paid)];
    const named = [grant("g", 10_000, [naming("g", paid, 10_000)])];
    expect(await shortCents(after, named)).toBe(0);
    expect(await shown([paid], after, named, { newer: 40_000 })).toEqual([{ grants: [[10_000, 0, 10_000]], offers: 0, deduct: 0, named: 0, outside: 0 }]);
  });

  it("keeps the money deducted from a document held there after its contact is linked to someone else", async () => {
    // The overpayment now belongs to m2's contact. The $100 already deducted from it must not be offered for conversion again.
    const moved = document("newer", 30_000, "10", "contact-2");
    const credits = [lot("b", "m1", 30_000, "newer"), taken("d", 10_000, moved)];
    expect(await shown([moved], credits, [grant("g", 10_000, [naming("g", moved, 10_000)])])).toEqual([{ grants: [[10_000, 0, 10_000]], offers: 0, deduct: 0, named: 10_000, outside: 0 }]);
    // Nor when it is linked to nobody at all.
    const unlinked = { ...moved, xeroContactId: "nobody" };
    expect(await shown([unlinked], credits, [grant("g", 10_000, [naming("g", unlinked, 10_000)])])).toMatchObject([{ offers: 0, named: 10_000 }]);
    // A grant of m1's that names nothing here is still not this contact's.
    expect(await shown([moved], [lot("b", "m1", 30_000, "newer")], [grant("g", 10_000)])).toMatchObject([{ grants: [], offers: 0, deduct: 0 }]);
  });
});

describe("namedDeductionCapCents: the most a named deduction takes (INV-PAY-187)", () => {
  it("is the least of the grant's open cents, what the document lets deductions take and the free credit, and never below nothing", () => {
    const cap = (grantCents: number, deductibleCents: number, freeCents: number) =>
      namedDeductionCapCents(
        { approvedCents: 90_000, pendingCents: 0, approvedGrants: [], deductibleCents, deductionLimit: null, markLimited: false, namedHeldCents: 0 },
        { grant: earlierGrant(grantCents), cents: grantCents, markableCents: grantCents }, freeCents);
    // Two duplicates on one document: the advice and the free credit cover both, the grant only itself.
    expect(cap(5_000, 15_000, 30_000)).toBe(5_000);
    // A mark may name more of the grant than reads as credited twice; a deduction may not.
    expect(cap(30_000, 4_000, 10_000)).toBe(4_000);
    expect(cap(10_000, 10_000, 6_000)).toBe(6_000);
    expect(cap(10_000, 10_000, -1)).toBe(0);
  });
});

describe("conversionRoom: the one room-to-convert rule (#5204 review, INV-SSOT)", () => {
  const backing = (over: Partial<XeroCashCreditBacking> = {}): XeroCashCreditBacking => ({
    freeCentsByMember: new Map(), unallocatedHeldCents: 0, deductedCents: 0, expectedInXeroCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierGrants: [], overlapMarks: [], appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false, ...over,
  });

  it("is the whole balance with nothing converted, and none while any credit is returning", () => {
    expect(conversionRoom(5_000, undefined)).toEqual({ cents: 5_000, limitedBy: null, balanceCents: 5_000, unconvertedCents: 5_000 });
    expect(conversionRoom(5_000, backing())).toEqual({ cents: 5_000, limitedBy: null, balanceCents: 5_000, unconvertedCents: 5_000 });
    expect(conversionRoom(5_000, backing({ returningCents: 1 }))).toEqual({ cents: 0, limitedBy: "RETURNING", balanceCents: 5_000, unconvertedCents: 5_000 });
  });

  it("takes off the converted credit Xero still holds, then earlier grants", () => {
    const converted = backing({ freeCentsByMember: new Map([["m1", 1_000]]), unallocatedHeldCents: 500 });
    expect(conversionRoom(5_000, converted)).toEqual({ cents: 3_500, limitedBy: "ALREADY_CREDIT", balanceCents: 5_000, unconvertedCents: 3_500 });
    expect(conversionRoom(5_000, { ...converted, earlierGrants: earlierGrants(3_000) })).toEqual({ cents: 500, limitedBy: "EARLIER_OWN_MONEY_GRANT", balanceCents: 5_000, unconvertedCents: 3_500 });
    expect(conversionRoom(1_000, converted)).toEqual({ cents: 0, limitedBy: "ALREADY_CREDIT", balanceCents: 1_000, unconvertedCents: 0 });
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
    expect(conversionRoom(9_000, backing)).toEqual({ cents: 0, limitedBy: "APP_RECEIPT", balanceCents: 9_000, unconvertedCents: 9_000 });
  });

  it("converts nothing on the contact while a credit's receipt is still being recorded", async () => {
    const pendingLot = { ...lot("waiting", "m1", 5_000, null), approvalRequest: { ownMoneyReceiptAccount: "STRIPE_BANK" } };
    const backing = (await loadXeroCashCreditBacking(withDocuments([DOCUMENTS[0]!], [pendingLot]), ["P"])).get("P")!;
    expect(conversionRoom(9_000, backing)).toEqual({ cents: 0, limitedBy: "RECEIPT_PENDING", balanceCents: 9_000, unconvertedCents: 9_000 });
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
