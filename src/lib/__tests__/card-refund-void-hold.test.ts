/**
 * #6010 (`INV-ADDPAY-069`): how one payment's gap is shared among its voided
 * notes, and what the note's own run and Retry make of the share. The
 * real-PostgreSQL suites (`card-refund-void-hold.realdb.test.ts`,
 * `card-refund-void-queued-note.realdb.test.ts`) prove the same over the real
 * coverage; this pins the order of sharing and each door's answer.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { refundCreditNoteGap } from "./helpers/refund-credit-note-gap";

const NOW = new Date("2026-07-01T00:00:00.000Z");
const ASKED = "the app asks an officer before making another";
const NONE_NEEDED = "an officer said no other is needed";

const mocks = vi.hoisted(() => ({ closesUncovered: vi.fn(), closeShare: vi.fn(), eligibleCash: vi.fn(), readGap: vi.fn(), covered: vi.fn() }));

interface FakeLink {
  id: string;
  localId: string;
  xeroObjectId: string;
  updatedAt: Date;
  metadata: Record<string, unknown>;
}
let links: FakeLink[] = [];
/** What each note's create row asked for, by note id. */
let raisedBy: Record<string, Record<string, string>> = {};
let source: string | null = "STRIPE";

const db = {
  payment: { findUnique: vi.fn(async () => (source === null ? null : { id: "pay-1", bookingId: "booking-1", refundedAmountCents: 0, source })) },
  xeroObjectLink: { findMany: vi.fn(async () => links) },
  xeroSyncOperation: {
    findFirst: vi.fn(async ({ where: { xeroObjectId } }: { where: { xeroObjectId: string } }) =>
      raisedBy[xeroObjectId] ? { id: "row", correlationKey: null, requestPayload: raisedBy[xeroObjectId] } : null),
  },
};

vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_target, key) => db[key as keyof typeof db] }) }));
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-cash")),
  readPaidAnotherWayUncoveredCents: mocks.closesUncovered,
  readPaidAnotherWayCloseShare: mocks.closeShare,
}));
vi.mock("@/lib/refund-note-eligible-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refund-note-eligible-cash")),
  resolveRefundNoteEligibleCash: mocks.eligibleCash,
}));
vi.mock("@/lib/xero-resolved-in-xero-fences", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-resolved-in-xero-fences")),
  readResolvedRefundCreditNoteCoverage: vi.fn(async () => []),
  sumRefundCreditNoteCoverageCents: mocks.covered,
}));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({ readRefundCreditNoteGap: mocks.readGap }));

import { CARD_REFUND_VOID_SHARE_KEY } from "@/lib/bank-refund-void-marker";
import { sizeCardRefundNote, sizeCloseRefundNote } from "@/lib/card-refund-note-size";
import { readCardRefundVoidHold, readUnheldCardGap, readUnheldCloseGap } from "@/lib/card-refund-void-hold";
import { heldCardNoteRetryRefusal } from "@/lib/card-refund-void-retry";

type HoldDb = Parameters<typeof readCardRefundVoidHold>[0];
const store = db as unknown as HoldDb;

/** A voided note, found `hoursAgo`; `cents` null is an amount nobody can read. */
function voided(id: string, cents: number | null, given: { hoursAgo?: number; status?: string; marker?: Record<string, unknown>; shareCents?: unknown } = {}) {
  links.push({
    id, localId: "pay-1", xeroObjectId: `note-${id}`, updatedAt: new Date(NOW.getTime() - (given.hoursAgo ?? 0) * 60 * 60 * 1000),
    metadata: {
      status: given.status ?? "VOIDED", ...(cents === null ? {} : { amountCents: cents }),
      ...(given.shareCents === undefined ? {} : { [CARD_REFUND_VOID_SHARE_KEY]: given.shareCents }),
      ...(given.marker ? { bankRefundVoid: { at: NOW.toISOString(), ...given.marker } } : {}),
    },
  });
}

/** What each note holds of a card gap: [waiting on an officer, none needed]. */
async function heldOf(cardGapCents: number) {
  const { notes } = await readCardRefundVoidHold(store, "pay-1", cardGapCents);
  return Object.fromEntries(notes.map((note) => [note.link.id, [note.awaitingOfficerCents, note.noneNeededCents]]));
}

beforeEach(() => {
  vi.clearAllMocks();
  links = [];
  raisedBy = {};
  source = "STRIPE";
  mocks.closesUncovered.mockResolvedValue(0);
  mocks.closeShare.mockResolvedValue(null);
  mocks.covered.mockReset().mockResolvedValue(0);
});

describe("how a payment's gap is shared among its voided notes (#6010)", () => {
  it("each up to its own amount, newest void first, and the ones nobody answered before a none needed", async () => {
    voided("answered", 5_000, { marker: { outcome: "none-needed" } });
    voided("older", 4_000, { hoursAgo: 2 });
    voided("newer", 3_000, { hoursAgo: 1 });
    expect(await heldOf(6_000)).toEqual({ newer: [3_000, 0], older: [3_000, 0], answered: [0, 0] });
    expect(await heldOf(9_000)).toEqual({ newer: [3_000, 0], older: [4_000, 0], answered: [0, 2_000] });
    // Beyond what the notes were for, the rest was never raised: nobody holds it.
    expect((await readCardRefundVoidHold(store, "pay-1", 20_000)).card).toEqual({ awaitingOfficerCents: 7_000, noneNeededCents: 5_000 });
  });

  it("a note whose amount cannot be read goes after those that can, and takes all that is left", async () => {
    voided("unreadable", null);
    voided("readable", 3_000, { hoursAgo: 5 });
    expect(await heldOf(8_000)).toEqual({ readable: [3_000, 0], unreadable: [5_000, 0] });
  });

  it("two notes found voided at the same moment are always shared in one order", async () => {
    voided("a", 3_000);
    voided("b", 3_000);
    const first = await heldOf(4_000);
    links.reverse();
    expect(await heldOf(4_000)).toEqual(first);
    expect(first).toEqual({ a: [1_000, 0], b: [3_000, 0] });
  });

  it("a none needed answer smaller than its note holds back only what it covers", async () => {
    voided("part", 5_000, { marker: { outcome: "none-needed", amountCents: 2_000 } });
    expect(await heldOf(5_000)).toEqual({ part: [0, 2_000] });
  });

  it("a note another answer froze is asked about for its share then, and for its whole amount when that cannot be read", async () => {
    voided("frozen", 5_000, { shareCents: 2_000 });
    voided("nothing", 3_000, { shareCents: 0 });
    expect(await heldOf(9_000)).toEqual({ frozen: [2_000, 0], nothing: [0, 0] });
    links = [];
    voided("frozen", 5_000, { shareCents: -1 });
    expect(await heldOf(9_000)).toEqual({ frozen: [5_000, 0] });
  });

  it("names what each note answered: from its create row, else from a hand-made note's own link", async () => {
    voided("app", 5_000);
    voided("hand", 3_000, { hoursAgo: 1 });
    raisedBy = { "note-app": { paymentIntentId: "pi_late", creditsInvoiceId: "invoice-late" } };
    Object.assign(links[1].metadata, { paymentIntentId: "pi_hand", creditsInvoiceId: "invoice-hand", paidAnotherWayTaskId: null });
    const { notes } = await readCardRefundVoidHold(store, "pay-1", 8_000);
    expect(notes.map(({ link, paymentIntentId, creditsInvoiceId, paidAnotherWayTaskId }) => [link.id, paymentIntentId, creditsInvoiceId, paidAnotherWayTaskId]))
      .toEqual([["app", "pi_late", "invoice-late", null], ["hand", "pi_hand", "invoice-hand", null]]);
  });

  it("a live note, one done with, and a bank payment's hold nothing", async () => {
    voided("live", 5_000, { status: "AUTHORISED" });
    for (const outcome of ["spare", "fresh-note", "recorded-in-xero"]) voided(outcome, 5_000, { marker: { outcome } });
    expect(await heldOf(5_000)).toEqual({});
    expect(db.payment.findUnique).not.toHaveBeenCalled();

    voided("bank", 5_000);
    source = "INTERNET_BANKING";
    expect(await heldOf(5_000)).toEqual({});
  });

  it("a Paid another way close's note holds back that close alone, never the card's", async () => {
    voided("close", 5_000);
    voided("card", 3_000);
    raisedBy = { "note-close": { paidAnotherWayTaskId: "task-1" }, "note-card": { paymentIntentId: "pi_late" } };
    mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 1_000, cardNoteCoversCents: 0, uncoveredCents: 4_000 });

    const hold = await readCardRefundVoidHold(store, "pay-1", 3_000);
    expect(hold.card).toEqual({ awaitingOfficerCents: 3_000, noneNeededCents: 0 });
    expect(hold.closes).toEqual({ awaitingOfficerCents: 4_000, noneNeededCents: 0 });
    expect(hold.notes.map(({ link, paidAnotherWayTaskId, paymentIntentId }) => [link.id, paidAnotherWayTaskId, paymentIntentId]))
      .toEqual([["close", "task-1", null], ["card", null, "pi_late"]]);
    expect(await readUnheldCloseGap(store, "pay-1", "task-1", 4_000)).toEqual({ unheldCents: 0, heldMessage: expect.stringContaining(ASKED), heldBy: "officer" });
    expect(await readUnheldCloseGap(store, "pay-1", "task-2", 4_000)).toEqual({ unheldCents: 4_000, heldMessage: null, heldBy: null });

    mocks.closeShare.mockResolvedValue(null);
    expect((await readCardRefundVoidHold(store, "pay-1", 3_000)).closes).toEqual({ awaitingOfficerCents: 0, noneNeededCents: 0 });
  });

  it("a payment-wide gap keeps its closes' cash while nothing is held, and loses it once something is", async () => {
    mocks.closesUncovered.mockResolvedValue(2_000);
    expect(await readUnheldCardGap(store, "pay-1", 0)).toEqual({ unheldCents: 0, heldMessage: null, heldBy: null });
    expect(await readUnheldCardGap(store, "pay-1", 8_000)).toEqual({ unheldCents: 8_000, heldMessage: null, heldBy: null });
    voided("n", 5_000, { marker: { outcome: "none-needed" } });
    expect(await readUnheldCardGap(store, "pay-1", 8_000)).toEqual({ unheldCents: 1_000, heldMessage: expect.stringContaining(NONE_NEEDED), heldBy: "none-needed" });
  });
});

describe("what a card note may be raised for when it runs (#6010)", () => {
  const payment = { id: "pay-1", bookingId: "booking-1", refundedAmountCents: 8_000 };
  const cash = (eligibleCashCents: number) => ({ eligibleCashCents, evidence: { cashRefundCents: eligibleCashCents, source: "refund-ledger" } });

  it("the uncovered cash less the closes' and less what a voided note holds, which it logs", async () => {
    mocks.eligibleCash.mockResolvedValue(cash(10_000));
    mocks.closesUncovered.mockResolvedValue(2_000);
    mocks.covered.mockResolvedValue(1_000);
    voided("n", 5_000);
    expect(await sizeCardRefundNote(payment, 1_000)).toEqual({
      unheldCents: 2_000,
      heldMessage: expect.stringContaining(ASKED),
      heldBy: "officer",
      evidenceLog: { heldAfterVoidCents: 5_000, cashRefundCents: 10_000, cashEvidenceSource: "refund-ledger", paidAnotherWayUncoveredCents: 2_000 },
    });
  });

  it("MUTATION: raises nothing, and waits for the next run, when the cover it was given has moved by the time the hold is read", async () => {
    mocks.eligibleCash.mockResolvedValue(cash(5_000));
    // "I've already made one" committed between the two: cover for the $50, and the hold let go.
    mocks.covered.mockImplementation(async () => (db.xeroObjectLink.findMany.mock.calls.length > 0 ? 5_000 : 0));
    await expect(sizeCardRefundNote(payment, 0)).rejects.toThrow("The notes covering payment pay-1 changed while its credit note was sized; the note waits for the next run");
  });

  it("a Paid another way close: its uncovered share less its own voided note's hold, and nothing where its record is not on the payment", async () => {
    const share = (coveredCents: number, uncoveredCents: number) => ({ amountCents: 8_000, coveredCents, cardNoteCoversCents: 0, uncoveredCents });
    expect(await sizeCloseRefundNote("pay-1", "task-1")).toBeNull();
    voided("close", 5_000);
    raisedBy = { "note-close": { paidAnotherWayTaskId: "task-1" } };
    mocks.closeShare.mockResolvedValue(share(1_000, 7_000));
    expect(await sizeCloseRefundNote("pay-1", "task-1")).toEqual({
      unheldCents: 2_000, heldMessage: expect.stringContaining(ASKED), heldBy: "officer", closeCoveredCents: 1_000,
      evidenceLog: { paidAnotherWayTaskId: "task-1", closeAmountCents: 8_000, closeCoveredCents: 1_000 },
    });
    // MUTATION: a note recorded while it was sized, or the record gone, has the run raise nothing and wait for the next.
    for (const after of [share(6_000, 2_000), null]) {
      mocks.closeShare.mockReset().mockResolvedValueOnce(share(1_000, 7_000)).mockResolvedValueOnce(share(1_000, 7_000)).mockResolvedValue(after);
      await expect(sizeCloseRefundNote("pay-1", "task-1")).rejects.toThrow("The notes covering payment pay-1 changed while its credit note was sized");
    }
  });

  it("reads the cash again when a close commits beside it, and gives up when it never settles", async () => {
    mocks.eligibleCash.mockResolvedValueOnce(cash(8_000)).mockResolvedValueOnce(cash(10_000));
    mocks.closesUncovered.mockResolvedValueOnce(0).mockResolvedValue(2_000);
    expect(await sizeCardRefundNote(payment, 0)).toMatchObject({ unheldCents: 8_000, heldMessage: null, evidenceLog: { paidAnotherWayUncoveredCents: 2_000 } });

    let closes = 0;
    mocks.eligibleCash.mockResolvedValue(cash(8_000));
    mocks.closesUncovered.mockImplementation(async () => (closes += 1));
    await expect(sizeCardRefundNote(payment, 0)).rejects.toThrow("kept changing while its card note was sized");
  });
});

describe("Retry on a card note a voided note holds back (#6010)", () => {
  const row = (requestPayload: Record<string, unknown> = {}, given: Record<string, unknown> = {}) => ({
    id: "row-1", status: "FAILED", direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: "pay-1",
    queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000, ...requestPayload },
    responsePayload: null, correlationKey: null, xeroObjectId: null, ...given,
  }) as Parameters<typeof heldCardNoteRetryRefusal>[0];

  it("is refused with the reason while the whole ask is held, and goes ahead when any of it may be raised", async () => {
    voided("n", 5_000);
    mocks.readGap.mockResolvedValue(refundCreditNoteGap({ uncoveredCents: 5_000, cardHold: { awaitingOfficerCents: 5_000, noneNeededCents: 0 } }));
    expect(await heldCardNoteRetryRefusal(row())).toContain(ASKED);
    mocks.readGap.mockResolvedValue(refundCreditNoteGap({ uncoveredCents: 5_000, cardHold: { awaitingOfficerCents: 0, noneNeededCents: 5_000 } }));
    expect(await heldCardNoteRetryRefusal(row())).toContain(NONE_NEEDED);
    mocks.readGap.mockResolvedValue(refundCreditNoteGap({ uncoveredCents: 6_000, cardHold: { awaitingOfficerCents: 5_000, noneNeededCents: 0 } }));
    expect(await heldCardNoteRetryRefusal(row())).toBeNull();
    mocks.readGap.mockResolvedValue(refundCreditNoteGap({}));
    expect(await heldCardNoteRetryRefusal(row())).toBeNull();
  });

  it("asks a Paid another way close's note of that close alone", async () => {
    voided("close", 5_000);
    raisedBy = { "note-close": { paidAnotherWayTaskId: "task-1" } };
    const closeRow = row({ paidAnotherWayTaskId: "task-1" });
    mocks.closeShare.mockResolvedValue({ amountCents: 5_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 5_000 });
    expect(await heldCardNoteRetryRefusal(closeRow)).toContain(ASKED);
    mocks.closeShare.mockResolvedValue({ amountCents: 7_000, coveredCents: 0, cardNoteCoversCents: 0, uncoveredCents: 7_000 });
    expect(await heldCardNoteRetryRefusal(closeRow)).toBeNull();
    mocks.closeShare.mockResolvedValue(null);
    expect(await heldCardNoteRetryRefusal(closeRow)).toBeNull();
    expect(mocks.readGap).not.toHaveBeenCalled();
  });

  it("measures nothing for a row that names its note, a refund request's, or a payment with no voided note", async () => {
    voided("n", 5_000);
    expect(await heldCardNoteRetryRefusal(row({}, { xeroObjectId: "note-made" }))).toBeNull();
    expect(await heldCardNoteRetryRefusal(row({ refundRequestId: "request-1" }))).toBeNull();
    links = [];
    expect(await heldCardNoteRetryRefusal(row())).toBeNull();
    expect(mocks.readGap).not.toHaveBeenCalled();
  });

  it("refuses nothing on a payment that is gone", async () => {
    voided("n", 5_000);
    source = null;
    expect(await heldCardNoteRetryRefusal(row())).toBeNull();
  });
});
