/**
 * #6010 (`INV-ADDPAY-069`): who is asked about a card refund's voided Xero
 * note, and the nightly spare marking, on a recording fake client. The
 * real-PostgreSQL suite (`card-refund-void-hold.realdb.test.ts`) proves the
 * dollars over the real gap; this pins what a race test cannot reliably force:
 * `lock(1)`, then the Payment row, then the link row, and a note marked only
 * when it is spare in both reads with no fresh resolve between them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BankRefundVoidMarker } from "@/lib/bank-refund-void-marker";
import type { RefundCreditNoteGap } from "@/lib/xero-refund-credit-note-gap";
import { refundCreditNoteGap } from "./helpers/refund-credit-note-gap";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;

interface FakeLink {
  id: string;
  localId: string;
  active: boolean;
  xeroObjectId: string;
  xeroObjectNumber: string | null;
  updatedAt: Date;
  metadata: Record<string, unknown>;
}

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  readGap: vi.fn(),
  pendingReversal: vi.fn(),
  paidAnotherWay: vi.fn(),
  closeShare: vi.fn(),
  candidates: vi.fn(),
  logError: vi.fn(),
  logWarn: vi.fn(),
}));

let links: FakeLink[] = [];
let refunds: Array<{ amountCents: number; status: string }> = [];
/** The close each note's create row names, by note id. */
let closeOfNote: Record<string, string> = {};
let refundedAmountCents = 0;
let linkRowBusy = false;

const db = {
  payment: {
    findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) =>
      id === "gone" ? null : { id, bookingId: `booking-of-${id}`, refundedAmountCents, source: "STRIPE" }),
  },
  paymentRefund: { findMany: vi.fn(async () => refunds) },
  xeroObjectLink: {
    findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] }; localId?: string } }) =>
      links.filter((link) => (where.id ? where.id.in.includes(link.id) : link.localId === where.localId))),
    findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) => links.find((link) => link.id === id) ?? null),
    update: vi.fn(async ({ where: { id }, data }: { where: { id: string }; data: { metadata: Record<string, unknown> } }) => {
      mocks.calls.push(`mark:${id}`);
      links.find((link) => link.id === id)!.metadata = data.metadata;
    }),
  },
  xeroSyncOperation: {
    findFirst: vi.fn(async ({ where: { xeroObjectId } }: { where: { xeroObjectId: string } }) =>
      closeOfNote[xeroObjectId] ? { id: "row", correlationKey: null, requestPayload: { paidAnotherWayTaskId: closeOfNote[xeroObjectId] } } : null),
    count: vi.fn(async () => {
      mocks.calls.push("resolved-just-now");
      return 0;
    }),
  },
  $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    mocks.calls.push(sql.includes("pg_advisory_xact_lock(1)") ? "lock(1)" : sql.includes("NOWAIT") ? "lock-link" : sql);
    if (sql.includes("NOWAIT") && linkRowBusy) throw Object.assign(new Error("lock not available"), { code: "55P03" });
    return 1;
  }),
};
const transaction = vi.fn(async (run: (tx: typeof db) => Promise<unknown>) => run(db));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_target, key) => (key === "$transaction" ? transaction : db[key as keyof typeof db]) }),
}));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: mocks.logWarn, error: mocks.logError } }));
vi.mock("@/lib/bank-refund-void-scan", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/bank-refund-void-scan")),
  readVoidedBankRefundNoteLinkIds: mocks.candidates,
}));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  lockPaymentForRefundedTotal: async (_tx: unknown, paymentId: string) => {
    mocks.calls.push(`lock-payment:${paymentId}`);
  },
}));
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-cash")),
  readPaidAnotherWayCash: mocks.paidAnotherWay,
  readPaidAnotherWayCloseShare: mocks.closeShare,
}));
vi.mock("@/lib/xero-card-refund-reversal-outbox", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-card-refund-reversal-outbox")),
  readPendingCardRefundReversalCents: mocks.pendingReversal,
}));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({ readRefundCreditNoteGap: mocks.readGap }));

import {
  countCardRefundVoidsToAnswer,
  listCardRefundVoidsToAnswer,
  markSpareCardRefundVoids,
  markSpareCardRefundVoidsOnPayment,
  readCardRefundVoidsToAnswer,
} from "@/lib/card-refund-void-scan";

function voidedNote(id: string, cents: number, given: Partial<FakeLink> & { marker?: BankRefundVoidMarker } = {}) {
  const { marker, metadata, ...rest } = given;
  links.push({
    id, localId: "pay-1", active: false, xeroObjectId: `note-${id}`, xeroObjectNumber: `CN-${id}`, updatedAt: NOW, ...rest,
    metadata: { status: "VOIDED", amountCents: cents, ...metadata, ...(marker ? { bankRefundVoid: { ...marker } } : {}) },
  });
}

/** The payment's gap, its cover and its Stripe refunds, in cents. */
function payment(given: { refundRows: Array<[cents: number, status?: string]>; coveredCents: number; refundedTotalCents?: number } & Partial<RefundCreditNoteGap>) {
  const { refundRows, refundedTotalCents, ...gap } = given;
  refunds = refundRows.map(([amountCents, status = "succeeded"]) => ({ amountCents, status }));
  const standingCents = refunds.filter((row) => row.status !== "failed").reduce((sum, row) => sum + row.amountCents, 0);
  refundedAmountCents = refundedTotalCents ?? standingCents;
  mocks.readGap.mockResolvedValue(refundCreditNoteGap({ cashRefundCents: standingCents, uncoveredCents: Math.max(0, standingCents - given.coveredCents), ...gap }));
}

const outcomeOf = (id: string) => (links.find((link) => link.id === id)!.metadata.bankRefundVoid as BankRefundVoidMarker | undefined)?.outcome;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.calls.length = 0;
  links = [];
  refunds = [];
  closeOfNote = {};
  refundedAmountCents = 0;
  linkRowBusy = false;
  mocks.pendingReversal.mockResolvedValue(0);
  mocks.paidAnotherWay.mockResolvedValue({ notedCents: 0, unnotedCents: 0, awaitingReceiptCents: 0 });
  mocks.closeShare.mockResolvedValue(null);
  mocks.candidates.mockImplementation(async () => links.map((link) => link.id));
});

describe("the voided card refund notes an officer is asked about (#6010)", () => {
  it("lists a held note with its own details, and leaves out one holding nothing", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 0 });
    voidedNote("newer", 5_000);
    voidedNote("older", 3_000, { updatedAt: new Date(NOW.getTime() - HOUR_MS) });

    expect(await readCardRefundVoidsToAnswer()).toEqual({
      items: [{
        linkId: "newer", paymentId: "pay-1", bookingId: "booking-of-pay-1", bookingReference: expect.any(String), creditNoteNumber: "CN-newer",
        heldCents: 5_000, noteAmountCents: 5_000, foundVoidedAt: NOW.toISOString(), retiredNotFoundInXero: false, paidByBank: false, paidInCash: false, answeredBefore: null,
      }],
      unreadPaymentIds: [],
    });
    expect(await countCardRefundVoidsToAnswer()).toBe(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it("MUTATION (#5678): lists a retired note as retired, and as voided once Xero voids it", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 0 });
    voidedNote("gone", 5_000, { metadata: { status: "DELETED", retiredNotFoundInXero: { tenantId: "t", organisationName: "Club", actorId: "officer-1", recounted: true } } });
    expect(await listCardRefundVoidsToAnswer()).toMatchObject([{ linkId: "gone", retiredNotFoundInXero: true }]);
    links[0]!.metadata = { ...links[0]!.metadata, status: "VOIDED" };
    expect(await listCardRefundVoidsToAnswer()).toMatchObject([{ linkId: "gone", retiredNotFoundInXero: false }]);
  });

  it("lists a note with no number or readable amount, and never one answered none needed", async () => {
    payment({ refundRows: [[8_000]], coveredCents: 0 });
    voidedNote("unreadable", 0, { xeroObjectNumber: null });
    voidedNote("answered", 5_000, { marker: { outcome: "none-needed", at: NOW.toISOString() } });

    expect((await listCardRefundVoidsToAnswer()).map(({ linkId, creditNoteNumber, noteAmountCents, heldCents }) => ({ linkId, creditNoteNumber, noteAmountCents, heldCents })))
      .toEqual([{ linkId: "unreadable", creditNoteNumber: null, noteAmountCents: null, heldCents: 8_000 }]);
  });

  it("a payment that cannot be measured is named and never hides the rest, and a screen refuses the short list", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 0 });
    voidedNote("broken", 5_000, { localId: "pay-broken" });
    voidedNote("deleted", 5_000, { localId: "gone" });
    voidedNote("fine", 5_000);
    const gap = await mocks.readGap();
    mocks.readGap.mockImplementation(async ({ id }: { id: string }) => {
      if (id === "pay-broken") throw new Error("unreadable");
      return gap;
    });

    const { items, unreadPaymentIds } = await readCardRefundVoidsToAnswer();
    expect(items.map((item) => item.linkId)).toEqual(["fine"]);
    expect(unreadPaymentIds).toEqual(["pay-broken"]);
    await expect(listCardRefundVoidsToAnswer()).rejects.toThrow("Could not measure the voided refund notes of 1 card payment(s)");
  });

  it("asks nothing more when no card payment has a voided note", async () => {
    expect(await readCardRefundVoidsToAnswer()).toEqual({ items: [], unreadPaymentIds: [] });
    expect(db.xeroObjectLink.findMany).not.toHaveBeenCalled();
    expect(mocks.readGap).not.toHaveBeenCalled();
  });
});

describe("the nightly spare marking (#6010)", () => {
  it("marks a replaced note under lock(1), then the Payment row, then its link row, a none-needed answer included", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("asked", 5_000);
    voidedNote("answered", 5_000, { marker: { outcome: "none-needed", at: "2026-06-01T00:00:00.000Z" } });

    expect(await markSpareCardRefundVoids(NOW)).toBe(2);
    expect(mocks.candidates).toHaveBeenCalledWith(expect.anything(), { source: "STRIPE", includeNoneNeeded: true });
    expect(mocks.calls).toEqual(["lock(1)", "lock-payment:pay-1", "resolved-just-now", "lock-link", "mark:asked", "lock-link", "mark:answered"]);
    expect([outcomeOf("asked"), outcomeOf("answered")]).toEqual(["spare", "spare"]);
    // An hour is what a resolve is given to settle.
    expect(db.xeroSyncOperation.count).toHaveBeenCalledWith({
      where: { localModel: "Payment", localId: "pay-1", manuallyResolvedAt: { gt: new Date(NOW.getTime() - HOUR_MS) } },
    });
  });

  it.each([
    ["the gap is still open", { refundRows: [[5_000]], coveredCents: 0 }],
    ["the refund failed, so its gap closed with no note", { refundRows: [[5_000, "failed"], [3_000]], coveredCents: 3_000 }],
    ["the refunded total holds more than the refund rows", { refundRows: [[5_000]], coveredCents: 5_000, refundedTotalCents: 9_000 }],
    ["no cash went back that a note may answer", { refundRows: [], coveredCents: 0 }],
  ] as Array<[string, Parameters<typeof payment>[0]]>)("marks nothing, and opens no transaction, when %s", async (_why, given) => {
    payment(given);
    voidedNote("n", 5_000);
    expect(await markSpareCardRefundVoids(NOW)).toBe(0);
    expect(transaction).not.toHaveBeenCalled();
    expect(outcomeOf("n")).toBeUndefined();
  });

  it("counts a close's money its receipt has not recorded yet, and not one that took no note", async () => {
    voidedNote("n", 5_000);
    // The refunded total falls short of what went back (#3640), so only the close's own record says so.
    payment({ refundRows: [[5_000]], coveredCents: 5_000, refundedTotalCents: 5_000 });
    mocks.paidAnotherWay.mockResolvedValue({ notedCents: 0, unnotedCents: 0, awaitingReceiptCents: 2_000 });
    expect(await markSpareCardRefundVoids(NOW)).toBe(0);
    payment({ refundRows: [[5_000]], coveredCents: 5_000, refundedTotalCents: 7_000 });
    mocks.paidAnotherWay.mockResolvedValue({ notedCents: 0, unnotedCents: 2_000, awaitingReceiptCents: 0 });
    expect(await markSpareCardRefundVoids(NOW)).toBe(1);
  });

  it("leaves a note whose link is still on, and every note while a card refund's reversal is on its way to Xero", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("on", 5_000, { active: true });
    expect(await markSpareCardRefundVoids(NOW)).toBe(0);
    links[0]!.active = false;
    mocks.pendingReversal.mockResolvedValue(1);
    expect(await markSpareCardRefundVoids(NOW)).toBe(0);
    expect(mocks.pendingReversal).toHaveBeenLastCalledWith(expect.anything(), "pay-1");
    mocks.pendingReversal.mockResolvedValue(0);
    expect(await markSpareCardRefundVoids(NOW)).toBe(1);
  });

  it.each([
    ["its own live notes answer it", { amountCents: 5_000, coveredCents: 5_000, cardNoteCoversCents: 0, uncoveredCents: 0 }, 1],
    ["part of it is unanswered", { amountCents: 5_000, coveredCents: 3_000, cardNoteCoversCents: 0, uncoveredCents: 2_000 }, 0],
    ["only a card note answers it", { amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 5_000, uncoveredCents: 0 }, 0],
    ["its record is gone", null, 0],
  ])("judges a Paid another way close's note on that close alone: %s", async (_why, share, marked) => {
    // The card side is wide open, and says nothing about the close.
    payment({ refundRows: [[4_000]], coveredCents: 0 });
    voidedNote("close", 5_000);
    closeOfNote = { "note-close": "task-1" };
    mocks.closeShare.mockResolvedValue(share);
    expect(await markSpareCardRefundVoids(NOW)).toBe(marked);
  });

  it("marks nothing on an officer's fresh resolve", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("n", 5_000);
    db.xeroSyncOperation.count.mockResolvedValueOnce(1);
    expect(await markSpareCardRefundVoidsOnPayment("pay-1", NOW)).toBe(0);
    expect(outcomeOf("n")).toBeUndefined();
  });

  it("marks nothing when the cover is withdrawn between the two locked reads", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("n", 5_000);
    db.xeroSyncOperation.count.mockImplementationOnce(async () => {
      payment({ refundRows: [[5_000]], coveredCents: 0 });
      return 0;
    });
    expect(await markSpareCardRefundVoidsOnPayment("pay-1", NOW)).toBe(0);
    expect(outcomeOf("n")).toBeUndefined();
  });

  it("marks only a note spare in both locked reads: one turned off between them waits for the next run", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("both", 5_000);
    voidedNote("second-only", 5_000, { active: true });
    db.xeroSyncOperation.count.mockImplementationOnce(async () => {
      links[1]!.active = false;
      return 0;
    });
    expect(await markSpareCardRefundVoidsOnPayment("pay-1", NOW)).toBe(1);
    expect([outcomeOf("both"), outcomeOf("second-only")]).toEqual(["spare", undefined]);
  });

  it("does not count a note somebody answered before its row was locked", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("n", 5_000);
    db.xeroObjectLink.findUnique.mockResolvedValueOnce({ ...links[0]!, metadata: { status: "VOIDED", bankRefundVoid: { outcome: "none-needed", at: NOW.toISOString() } } });
    expect(await markSpareCardRefundVoidsOnPayment("pay-1", NOW)).toBe(0);
    expect(db.xeroObjectLink.update).not.toHaveBeenCalled();
  });

  it("leaves a payment whose link row is busy to the next run, and any other failure never stops the rest", async () => {
    payment({ refundRows: [[5_000]], coveredCents: 5_000 });
    voidedNote("n", 5_000);
    linkRowBusy = true;
    expect(await markSpareCardRefundVoids(NOW)).toBe(0);
    expect(mocks.logWarn).toHaveBeenCalledWith({ paymentId: "pay-1" }, expect.stringContaining("next run"));
    expect(mocks.logError).not.toHaveBeenCalled();

    linkRowBusy = false;
    voidedNote("second", 5_000, { localId: "pay-2" });
    transaction.mockRejectedValueOnce(new Error("connection lost"));
    expect(await markSpareCardRefundVoids(NOW)).toBe(1);
    expect(mocks.logError).toHaveBeenCalledWith(expect.objectContaining({ paymentId: "pay-1" }), expect.any(String));
    expect([outcomeOf("n"), outcomeOf("second")]).toEqual([undefined, "spare"]);
  });

  it("has nothing to mark on a payment that is gone", async () => {
    expect(await markSpareCardRefundVoidsOnPayment("gone", NOW)).toBe(0);
  });
});
