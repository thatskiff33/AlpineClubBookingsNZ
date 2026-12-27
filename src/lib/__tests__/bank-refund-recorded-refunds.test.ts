/**
 * #5678 (`INV-PAY-189`): what a bank payment's own records say was refunded, and which of it a refund credit note never
 * answers. An undo measures the notes on the payment against these figures, so an amount left in makes false room for a
 * replaced note, and one left out refuses a good undo. The real-database suite
 * (`xero-refund-note-undo-retirement.realdb.test.ts`) proves the undo itself; this file pins the sums on a fake client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ eligible: vi.fn(), paidAnotherWay: vi.fn(), accountCredit: vi.fn() }));
vi.mock("@/lib/refund-note-eligible-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/refund-note-eligible-cash")), resolveRefundNoteEligibleCash: h.eligible,
}));
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-paid-another-way-cash")), readPaidAnotherWayCash: h.paidAnotherWay,
}));
vi.mock("@/lib/stripe-cash-refund-evidence", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/stripe-cash-refund-evidence")), accountCreditDispositionCents: h.accountCredit,
}));

import { bankRefundsOfOtherNotesCents, noteHandBackTaskId, recordedBankRefundsCents } from "@/lib/bank-refund-void-scan";
import { EDIT_REFUND_HAND_BACK_KEY_PREFIX, REFUND_REQUEST_HAND_BACK_KEY_PREFIX } from "@/lib/manual-refund-task-settlement-rules";

type Task = { id: string; kind: string; status: string; occurrenceKey: string | null; amountCents: number | null };
type Line = { id: string; reversesLineId: string | null; anchorKind: string; anchorId: string; sign: number; quantity: number; unitCents: number };

const PAYMENT = { id: "pay-1", bookingId: "booking-1", refundedAmountCents: 0 };
let tasks: Task[];
let lines: Line[];
/** The note rows that raised a credit note, by their stored request. */
let noteRows: Array<{ requestPayload: unknown }>;

const db = {
  manualRefundTask: { findMany: async () => tasks },
  bookingLedgerLine: { findMany: async () => lines },
  xeroSyncOperation: { findMany: async () => noteRows, findFirst: async () => noteRows[0] ?? null },
} as unknown as Parameters<typeof recordedBankRefundsCents>[0];

function task(id: string, amountCents: number | null, given: Partial<Task> = {}) {
  tasks.push({ id, kind: "CANCELLED_BOOKING_HAND_BACK", status: "COMPLETED", occurrenceKey: `hand-back:${id}`, amountCents, ...given });
}
function bankLine(id: string, cents: number, given: Partial<Line> = {}) {
  lines.push({ id, reversesLineId: null, anchorKind: "MANUAL_REFUND_TASK", anchorId: id, sign: -1, quantity: 1, unitCents: cents, ...given });
}

beforeEach(() => {
  tasks = []; lines = []; noteRows = [];
  h.eligible.mockResolvedValue({ evidence: { source: "mirror" }, lateCaptureExcludedCents: 0, neverReceivedExcludedCents: 0, eligibleCashCents: 0 });
  h.paidAnotherWay.mockResolvedValue({ notedCents: 0 });
  h.accountCredit.mockResolvedValue(0);
});

describe("recordedBankRefundsCents", () => {
  it("lists each completed refund item and each live bank line, and neither an item of no amount nor a reversed line", async () => {
    task("a", 120_00);
    task("review", null, { kind: "EDIT_FINANCIAL_REVIEW" });
    task("late", 50_00, { kind: "DELETED_BOOKING_LATE_CAPTURE" });
    bankLine("a", 120_00);
    bankLine("undone", 70_00);
    bankLine("reversal", 70_00, { reversesLineId: "undone", sign: 1 });
    expect(await recordedBankRefundsCents(db, PAYMENT)).toEqual([120_00, 120_00]);
  });
});

describe("bankRefundsOfOtherNotesCents", () => {
  it("MUTATION: counts an edit's and a refund request's hand-back, whose notes have another role, and not a cancellation's own", async () => {
    task("cancel", 120_00);
    task("edit", 30_00, { occurrenceKey: `${EDIT_REFUND_HAND_BACK_KEY_PREFIX}edit` });
    task("request", 20_00, { occurrenceKey: `${REFUND_REQUEST_HAND_BACK_KEY_PREFIX}request` });
    for (const [id, cents] of [["cancel", 120_00], ["edit", 30_00], ["request", 20_00]] as const) bankLine(id, cents);
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 170_00)).toBe(50_00);
  });

  it("MUTATION: a review's refund counts by its bank line, unless a refund note recorded it", async () => {
    task("review", null, { kind: "EDIT_FINANCIAL_REVIEW" });
    bankLine("review-line", 40_00, { anchorKind: "REVIEW_TASK", anchorId: "review" });
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 40_00)).toBe(40_00);
    noteRows = [{ requestPayload: { reviewTaskId: "review" } }];
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 40_00)).toBe(0);
  });

  it("MUTATION: leaves out account credit only up to what bank lines and card refunds leave unexplained", async () => {
    task("cancel", 120_00);
    bankLine("cancel", 120_00);
    h.accountCredit.mockResolvedValue(80_00);
    // The refund detail holds $150: $120 went by bank, so $30 of the $80 credit is in it.
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 150_00)).toBe(30_00);
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 120_00)).toBe(0);
  });

  it("MUTATION: counts card refunds of money Xero never had, and never takes a noted card refund for account credit", async () => {
    h.accountCredit.mockResolvedValue(80_00);
    h.eligible.mockResolvedValue({ evidence: { source: "provider-ledger" }, lateCaptureExcludedCents: 10_00, neverReceivedExcludedCents: 5_00, eligibleCashCents: 60_00 });
    h.paidAnotherWay.mockResolvedValue({ notedCents: 20_00 });
    // $55 on record: $40 of card refunds a note answers, and $15 Xero never had.
    expect(await bankRefundsOfOtherNotesCents(db, PAYMENT, 55_00)).toBe(15_00);
  });
});

describe("noteHandBackTaskId", () => {
  const link = (metadata: unknown) => ({ xeroObjectId: "note-1", metadata }) as Parameters<typeof noteHandBackTaskId>[2];

  it("reads the hand-back off the link first, then off the row that raised the note, by each name a row uses", async () => {
    noteRows = [{ requestPayload: { handBackTaskId: "from-row" } }];
    expect(await noteHandBackTaskId(db, PAYMENT.id, link({ handBackTaskId: "from-link" }))).toBe("from-link");
    expect(await noteHandBackTaskId(db, PAYMENT.id, link({}))).toBe("from-row");
    noteRows = [{ requestPayload: { reviewTaskId: "review" } }];
    expect(await noteHandBackTaskId(db, PAYMENT.id, link({}))).toBe("review");
    noteRows = [{ requestPayload: { paidAnotherWayTaskId: "another-way" } }];
    expect(await noteHandBackTaskId(db, PAYMENT.id, link(null))).toBe("another-way");
    noteRows = [];
    expect(await noteHandBackTaskId(db, PAYMENT.id, link({}))).toBeNull();
  });
});
