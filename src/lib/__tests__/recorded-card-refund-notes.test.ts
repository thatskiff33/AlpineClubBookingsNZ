import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Payment } from "@prisma/client";

const { late, unrecorded, ordinaryNote, lateNote, invoiceFor, neverReceived, audit, warn } = vi.hoisted(() => ({
  late: vi.fn(), unrecorded: vi.fn(), ordinaryNote: vi.fn(), lateNote: vi.fn(),
  invoiceFor: vi.fn(async () => null as string | null),
  neverReceived: vi.fn(), audit: vi.fn(), warn: vi.fn(),
}));
vi.mock("@/lib/captures-xero-never-received", () => ({ findCapturesXeroNeverReceived: neverReceived }));
vi.mock("@/lib/audit", () => ({ logAudit: audit }));
vi.mock("@/lib/logger", () => ({ default: { warn } }));
vi.mock("@/lib/late-capture-xero-receipt", () => ({ findLateCapturePaymentIntents: late }));
vi.mock("@/lib/late-capture-unrecorded-refunds", () => ({ readUnrecordedLateCaptureRefund: unrecorded }));
vi.mock("@/lib/card-refund-own-note", () => ({ queueWebhookCardRefundNotes: ordinaryNote, invoiceACardRefundCredits: invoiceFor }));
vi.mock("@/lib/late-capture-refund-credit-note", () => ({ queueLateCaptureRefundCreditNote: lateNote }));
import { queueRecordedCardRefundNotes, RecordedCardRefundNoteEnqueueError } from "@/lib/recorded-card-refund-notes";

const input = { payment: { id: "payment-test", bookingId: "booking-test", source: "INTERNET_BANKING" } as Payment, paymentIntentId: "pi_test", deltaCents: 4000, newlyCountedRefundIds: ["re_test"], refunds: [{ id: "re_test", amount: 4000, metadata: {} }] };
beforeEach(() => {
  late.mockReset().mockResolvedValue(new Set());
  unrecorded.mockReset().mockResolvedValue("none");
  invoiceFor.mockReset().mockResolvedValue(null);
  ordinaryNote.mockReset().mockResolvedValue({ queueOperationId: "note-test" });
  lateNote.mockReset().mockResolvedValue(undefined);
  neverReceived.mockReset().mockResolvedValue(new Map());
  audit.mockReset();
  warn.mockReset();
});
describe("recorded card refund accounting", () => {
  it("queues the existing dashboard-own-note rule even if the total did not increase", async () => {
    await expect(queueRecordedCardRefundNotes({ ...input, deltaCents: 0 })).resolves.toEqual({ queueOperationId: "note-test" });
    expect(invoiceFor).toHaveBeenCalledExactlyOnceWith("pi_test");
    expect(ordinaryNote).toHaveBeenCalledExactlyOnceWith({ payment: input.payment, deltaCents: 0, refunds: input.refunds, newlyCountedRefundIds: ["re_test"] });
  });
  it("names the invoice the shared helper returns (#4493)", async () => {
    invoiceFor.mockResolvedValue("invoice-test");
    await queueRecordedCardRefundNotes(input);
    expect(invoiceFor).toHaveBeenCalledExactlyOnceWith("pi_test");
    expect(ordinaryNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ creditsInvoiceId: "invoice-test" }));
  });
  it("routes late captures to their own receipt correction", async () => {
    late.mockResolvedValue(new Set(["pi_test"]));
    await queueRecordedCardRefundNotes(input);
    expect(lateNote).toHaveBeenCalledExactlyOnceWith({ paymentId: "payment-test", paymentIntentId: "pi_test" });
    expect(invoiceFor).not.toHaveBeenCalled();
    expect(ordinaryNote).not.toHaveBeenCalled();
  });
  it("does not issue a generic note while the late-capture receipt is missing", async () => {
    unrecorded.mockResolvedValue("unrecorded");
    await queueRecordedCardRefundNotes(input);
    expect(invoiceFor).not.toHaveBeenCalled();
    expect(ordinaryNote).not.toHaveBeenCalled();
  });
  it("preserves the webhook's retry boundary for a failed routing read", async () => {
    late.mockRejectedValue(new Error("routing unavailable"));
    await expect(queueRecordedCardRefundNotes(input)).rejects.toThrow("routing unavailable");
    await expect(queueRecordedCardRefundNotes(input)).rejects.not.toBeInstanceOf(RecordedCardRefundNoteEnqueueError);
    expect(ordinaryNote).not.toHaveBeenCalled();
  });
  it("identifies an ordinary note enqueue failure for the existing alert path", async () => {
    ordinaryNote.mockRejectedValue(new Error("outbox unavailable"));
    await expect(queueRecordedCardRefundNotes(input)).rejects.toBeInstanceOf(RecordedCardRefundNoteEnqueueError);
  });
  it("queues nothing for an already counted delivery", async () => {
    await queueRecordedCardRefundNotes({ ...input, deltaCents: 0, newlyCountedRefundIds: [] });
    expect(ordinaryNote).not.toHaveBeenCalled();
    expect(lateNote).not.toHaveBeenCalled();
    expect(neverReceived).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  describe("#4322: a capture the booking's invoice never received", () => {
    it("asks the one classifier about the refunded capture, and queues as before where it names none", async () => {
      await queueRecordedCardRefundNotes(input);
      expect(neverReceived).toHaveBeenCalledExactlyOnceWith(input.payment, ["pi_test"]);
      expect(ordinaryNote).toHaveBeenCalledTimes(1);
      expect(audit).not.toHaveBeenCalled();
    });
    it("MUTATION: queues no note for one it names, and writes the entry that says so", async () => {
      neverReceived.mockResolvedValue(new Map([["pi_test", "duplicate-refund"]]));
      const refunds = [{ id: "re_earlier", amount: 1000, metadata: {} }, ...input.refunds];
      await expect(queueRecordedCardRefundNotes({ ...input, refunds })).resolves.toEqual({ queueOperationId: null });
      expect(invoiceFor).not.toHaveBeenCalled();
      expect(ordinaryNote).not.toHaveBeenCalled();
      expect(lateNote).not.toHaveBeenCalled();
      expect(audit).toHaveBeenCalledExactlyOnceWith({
        action: "booking.payment.unreceived_capture_refunded",
        category: "payment",
        severity: "important",
        entityType: "Booking",
        entityId: "booking-test",
        targetId: "booking-test",
        details: JSON.stringify({ paymentIntentId: "pi_test", refundIds: ["re_test"], refundedCents: 4000, reason: "duplicate-refund", creditNoteQueued: false }),
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        { bookingId: "booking-test", paymentId: "payment-test", paymentIntentId: "pi_test", refundedCents: 4000, reason: "duplicate-refund" },
        expect.stringContaining("no refund credit note is queued"),
      );
    });
    it("leaves a late capture to its own routing: the classifier is never asked about one", async () => {
      neverReceived.mockResolvedValue(new Map([["pi_test", "not-on-invoice"]]));
      late.mockResolvedValue(new Set(["pi_test"]));
      await queueRecordedCardRefundNotes(input);
      unrecorded.mockResolvedValue("unrecorded");
      late.mockResolvedValue(new Set());
      await queueRecordedCardRefundNotes(input);
      expect(neverReceived).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
    it("a failed classifier read is a routing failure the webhook retries, never a note", async () => {
      neverReceived.mockRejectedValue(new Error("classifier unavailable"));
      await expect(queueRecordedCardRefundNotes(input)).rejects.toThrow("classifier unavailable");
      await expect(queueRecordedCardRefundNotes(input)).rejects.not.toBeInstanceOf(RecordedCardRefundNoteEnqueueError);
      expect(ordinaryNote).not.toHaveBeenCalled();
    });
  });
});
