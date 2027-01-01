/**
 * #5433 (round 3, item 2): the retry job's "still wanted?" seam answers for
 * the templates that register a check and passes every other one straight
 * through, loading no domain code for it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const check = vi.hoisted(() => ({ waitlist: vi.fn(), complaint: vi.fn(), paymentRequest: vi.fn(), lodgeFull: vi.fn() }));
const db = vi.hoisted(() => ({ retired: 1, tx: { tx: true } }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (run: (tx: unknown) => unknown) => run(db.tx) } }));
vi.mock("@/lib/email/retire-replayable", () => ({ retireReplayableEmailRow: async (_row: unknown, client: unknown) => ({ count: client === db.tx ? db.retired : 0 }) }));
vi.mock("@/lib/waitlist-offer-email-state", () => ({ waitlistOfferEmailStillWanted: check.waitlist }));
vi.mock("@/lib/email/complaint-alert-wanted", () => ({ complaintAlertStillWanted: check.complaint }));
vi.mock("@/lib/silent-edit-payment-request", () => ({ silentEditPaymentRequestStillWanted: check.paymentRequest }));
vi.mock("@/lib/lodge-full-cancellation-notices", () => ({ lodgeFullCancelledEmailStillWanted: check.lodgeFull }));

import { BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME } from "@/lib/email/booking-change-payment-request-template";
import { EMAIL_COMPLAINT_TEMPLATE_NAME } from "@/lib/email/complaint-alert-template";
import { BOOKING_LODGE_FULL_CANCELLED_TEMPLATE, WAITLIST_OFFER_BLOCKED_TEMPLATE } from "@/lib/email/owed-notice-templates";
import { emailStillWanted, replayStillWanted, STILL_WANTED_TEMPLATE_NAMES } from "@/lib/email/retry-still-wanted";
import { WAITLIST_OFFER_TEMPLATE_NAME } from "@/lib/email/waitlist-offer-template";

const AT = new Date("2026-06-30T00:00:00.000Z");

beforeEach(() => {
  vi.clearAllMocks();
});

describe("emailStillWanted", () => {
  it("registers the waitlist offer email, the complaint alert (#5568), a silent edit's payment request, a lodge-full cancellation and a waitlist refusal, by their template constants, and only them (round 4, item 5; ALP-1069; ALP-1376; ALP-1447)", () => {
    expect(STILL_WANTED_TEMPLATE_NAMES).toEqual([WAITLIST_OFFER_TEMPLATE_NAME, EMAIL_COMPLAINT_TEMPLATE_NAME, BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME, BOOKING_LODGE_FULL_CANCELLED_TEMPLATE, WAITLIST_OFFER_BLOCKED_TEMPLATE]);
  });

  it("asks the payment request's own check, and only that one, with the row's id, booking and age", async () => {
    check.paymentRequest.mockResolvedValue("money has arrived on the booking's invoice");
    await expect(
      emailStillWanted({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT, templateName: BOOKING_CHANGE_PAYMENT_REQUEST_TEMPLATE_NAME }),
    ).resolves.toBe("money has arrived on the booking's invoice");
    expect(check.paymentRequest).toHaveBeenCalledWith({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT });
    expect(check.waitlist).not.toHaveBeenCalled();
    expect(check.complaint).not.toHaveBeenCalled();
  });

  it("asks the waitlist offer email's check, with the row's id and booking", async () => {
    check.waitlist.mockResolvedValue("the booking is WAITLISTED");
    await expect(emailStillWanted({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT, templateName: WAITLIST_OFFER_TEMPLATE_NAME })).resolves.toBe("the booking is WAITLISTED");
    expect(check.waitlist).toHaveBeenCalledWith({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT });
  });

  it("asks the complaint alert's check, with the block its row reports (#5568)", async () => {
    check.complaint.mockResolvedValue("the block it reports was lifted");
    const row = { id: "row", bookingId: null, reportedSuppressionId: "sup-1", reportedBlockLiftCount: 2, createdAt: AT };
    await expect(emailStillWanted({ ...row, templateName: EMAIL_COMPLAINT_TEMPLATE_NAME })).resolves.toBe("the block it reports was lifted");
    expect(check.complaint).toHaveBeenCalledWith(row);
    expect(check.waitlist).not.toHaveBeenCalled();
  });

  it.each([["booking-confirmed"], ["waitlist-offer-expired"], ["constructor"], ["toString"]])(
    "passes %s straight through, asking nothing",
    async (templateName) => {
      await expect(emailStillWanted({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT, templateName })).resolves.toBe(true);
      expect(check.waitlist).not.toHaveBeenCalled();
      expect(check.complaint).not.toHaveBeenCalled();
      expect(check.paymentRequest).not.toHaveBeenCalled();
    },
  );

  it("lets a failing check throw, so the job leaves the row as found", async () => {
    check.waitlist.mockRejectedValue(new Error("db down"));
    await expect(emailStillWanted({ id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT, templateName: "waitlist-offer" })).rejects.toThrow("db down");
  });
});

describe("replayStillWanted", () => {
  it.each([[1, 1], [0, 0]])("with a write that goes with the retirement: %i row retired, the write runs %i time(s), on the same transaction", async (retired, runs) => {
    db.retired = retired;
    const retireWith = vi.fn();
    check.waitlist.mockResolvedValue({ why: "over", retireWith });
    await expect(replayStillWanted({
      id: "row", bookingId: "bk", reportedSuppressionId: null, reportedBlockLiftCount: null, createdAt: AT,
      templateName: WAITLIST_OFFER_TEMPLATE_NAME, to: "sam@example.org", attempts: 1, htmlBody: null, bookingRetryHtmlBody: "<p>x</p>",
    })).resolves.toBe(false);
    expect(retireWith.mock.calls).toEqual(Array.from({ length: runs }, () => [db.tx]));
  });
});
