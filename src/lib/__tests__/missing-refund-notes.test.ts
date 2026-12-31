import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ recover: vi.fn(), waiting: vi.fn(), enqueue: vi.fn(), gap: vi.fn(), unrecorded: vi.fn(), unanswered: vi.fn() }));
vi.mock("@/lib/late-capture-record-recovery", () => ({ recoverLostLateCaptureRecordsForPayment: m.recover }));
vi.mock("@/lib/paid-another-way-receipt-note", () => ({ queueWaitingPaidAnotherWayNotesForPayment: m.waiting }));
vi.mock("@/lib/xero-operation-outbox", () => ({ enqueueXeroRefundCreditNoteOperation: m.enqueue }));
vi.mock("@/lib/xero-refund-credit-note-gap", () => ({ readRefundCreditNoteGap: m.gap }));
vi.mock("@/lib/xero-refund-note-in-flight", () => ({ findUnrecordedRefundNoteOperation: m.unrecorded }));
vi.mock("@/lib/xero-unanswered-write", () => ({ findUnansweredRefundNote: m.unanswered }));

import { queueMissingRefundNotes } from "@/lib/missing-refund-notes";

const MISSING = { paymentId: "pay_1", bookingId: "booking_1", refundedAmountCents: 15_000, paidAnotherWayUncoveredCents: 0, cardNoteRaisableCents: 15_000 };

describe("queueMissingRefundNotes (ALP-1294)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.recover.mockResolvedValue({ recovered: [], unresolved: false });
    m.unrecorded.mockResolvedValue(null);
    m.unanswered.mockResolvedValue(null);
  });

  it("queues the card note, and names who asked", async () => {
    m.enqueue.mockResolvedValue({ queueOperationId: "op_1" });
    expect(await queueMissingRefundNotes(MISSING, { createdByMemberId: "officer" })).toEqual({ queued: 1, refusedCents: 0 });
    expect(m.enqueue).toHaveBeenCalledWith("pay_1", 15_000, { createdByMemberId: "officer" });
  });

  it("MUTATION: a note that is refused is a person's only while the refund is still uncovered: another run may have just raised it", async () => {
    m.enqueue.mockResolvedValue({ queueOperationId: null });
    m.gap.mockResolvedValueOnce({ cardNoteRaisableCents: 15_000 }).mockResolvedValueOnce({ cardNoteRaisableCents: 0 });
    expect(await queueMissingRefundNotes(MISSING)).toEqual({ queued: 0, refusedCents: 15_000 });
    expect(await queueMissingRefundNotes(MISSING)).toEqual({ queued: 0, refusedCents: 0 });
  });

  it.each([
    ["one Xero holds that the app could not record", () => m.unrecorded.mockResolvedValue({ id: "op_note" })],
    ["one Xero never answered for", () => m.unanswered.mockResolvedValue({ id: "op_note" })],
    ["a late capture whose record cannot be checked", () => m.recover.mockResolvedValue({ recovered: [], unresolved: true })],
  ])("queues nothing beside %s, and calls nothing refused: that one's own row asks an officer", async (_what, arrange) => {
    arrange();
    expect(await queueMissingRefundNotes(MISSING)).toEqual({ queued: 0, refusedCents: 0 });
    expect(m.enqueue).not.toHaveBeenCalled();
  });
});
