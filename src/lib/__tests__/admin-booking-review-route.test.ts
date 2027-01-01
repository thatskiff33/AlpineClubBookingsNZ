import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  transaction: vi.fn(),
  executeRaw: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacityForGuestRanges: vi.fn(),
  bookingFindUnique: vi.fn(),
  bookingUpdateMany: vi.fn(),
  cancelBooking: vi.fn(),
  sendApprovedEmail: vi.fn(),
  reasonRequired: vi.fn(() => false),
  sendRejectedEmail: vi.fn(),
  logAudit: vi.fn(),
  releaseBookingPromoRedemptions: vi.fn(),
}));

// The nights on the card and its key have their own suites
// (`children-need-an-adult.realdb.test.ts`); here nothing is left uncovered.
vi.mock("@/lib/adult-supervision-card", () => ({
  loadSupervisionDecision: async () => ({
    card: { key: "nothing-shown", uncoveredNights: [], hostingNights: [], hostingPending: false, reasonRequired: mocks.reasonRequired() },
    evidence: { version: 1, uncovered: [], decided: [] },
  }),
}));
vi.mock("@/lib/require-recent-auth", () => ({
  requireRecentAuth: async () => ({ ok: true }),
}));
vi.mock("@/lib/session-guards", () => ({
  requireAdmin: mocks.requireAdmin,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    booking: {
      findUnique: mocks.bookingFindUnique,
      updateMany: mocks.bookingUpdateMany,
    },
  },
}));

vi.mock("@/lib/promo", () => ({
  releaseBookingPromoRedemptions: mocks.releaseBookingPromoRedemptions,
}));

vi.mock("@/lib/capacity", () => ({
  acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
  checkCapacityForGuestRanges: mocks.checkCapacityForGuestRanges,
}));

vi.mock("@/lib/booking-cancel", () => ({
  cancelBooking: mocks.cancelBooking,
}));

vi.mock("@/lib/email", () => ({
  sendBookingReviewRejectedEmail: mocks.sendRejectedEmail,
}));
vi.mock("@/lib/booking-review-approved-notice", () => ({
  sendReviewApprovedNotice: mocks.sendApprovedEmail,
}));

vi.mock("@/lib/audit", () => ({
  logAudit: mocks.logAudit,
}));

vi.mock("@/lib/bed-allocation-lifecycle", () => ({
  reconcileBedAllocationsForBookingWithLodgeLockHeld: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

// A parked booking that still has something to pay: booking a free one has its own suites (ALP-1324).
vi.mock("@/lib/booking-amount-owed", () => ({ readBookingAmountOwed: async () => ({ dueCents: 10_000 }) }));
vi.mock("@/lib/club-time/server", async (importOriginal) => ({ ...(await importOriginal<object>()), clubTimeZone: async () => "Pacific/Auckland" }));
vi.mock("@/lib/member-money/doors", () => ({ resolveBookingMoneyPostingContext: async () => "journal" }));

import { PATCH } from "@/app/api/admin/bookings/[id]/review/route";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import {
  HOSTING_COVERAGE_RETRY_CODE,
  HOSTING_COVERAGE_RETRY_MESSAGE,
  HostingCoverageParticipantRetryError,
} from "@/lib/adult-member-hosting-queue-participants";
import {
  TRANSACTION_CONTENDED_CODE,
  TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
} from "@/lib/transaction-contended-response";

function makeRequest(body: unknown) {
  return new NextRequest("https://example.test/api/admin/bookings/b1/review", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const adminSession = {
  ok: true as const,
  session: { user: { id: "admin1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } },
};

const params = Promise.resolve({ id: "b1" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation(async (callback) =>
    callback({
      $executeRaw: mocks.executeRaw,
      booking: {
        findUnique: mocks.bookingFindUnique,
        updateMany: mocks.bookingUpdateMany,
      },
    }),
  );
  mocks.requireAdmin.mockResolvedValue(adminSession);
  mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: true });
  mocks.sendApprovedEmail.mockResolvedValue("sent");
  mocks.sendRejectedEmail.mockResolvedValue(undefined);
});

describe("PATCH /api/admin/bookings/[id]/review", () => {
  it("rejects a REJECTED decision missing adminNotes", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      member: { email: "a@b.co", firstName: "A" },
      checkIn: new Date(),
      checkOut: new Date(),
    });
    const res = await PATCH(makeRequest({ status: "REJECTED", adminNotes: "" }), { params });
    expect(res.status).toBe(400);
  });

  it("approves without adminNotes and stores null review notes", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      member: { email: "a@b.co", firstName: "A" },
      checkIn: new Date(),
      checkOut: new Date(),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(makeRequest({ status: "APPROVED" }), { params });

    expect(res.status).toBe(200);
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ adminReviewNotes: null }),
      }),
    );
  });

  // `INV-HOST-060`: a group join with nights listed.
  it("asks for the officer's own reason when the card needs one, and writes nothing without it", async () => {
    mocks.reasonRequired.mockReturnValueOnce(true).mockReturnValueOnce(true);
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1", memberId: "m1", adminReviewStatus: "PENDING", status: "AWAITING_REVIEW", memberReviewJustification: "Their aunt is there.",
      member: { email: "a@b.co", firstName: "A" }, checkIn: new Date(), checkOut: new Date(),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    const refused = await PATCH(makeRequest({ status: "APPROVED", adminNotes: "  ", reviewKey: "nothing-shown" }), { params });
    expect(refused.status).toBe(400);
    await expect(refused.json()).resolves.toMatchObject({ error: expect.stringMatching(/stays with no adult. Add admin notes/) });
    expect(mocks.bookingUpdateMany).not.toHaveBeenCalled();
    expect((await PATCH(makeRequest({ status: "APPROVED", adminNotes: "I rang them.", reviewKey: "nothing-shown" }), { params })).status).toBe(200);
  });

  it("409s when booking is not pending review", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "APPROVED",
      status: "PAYMENT_PENDING",
      member: { email: "a@b.co", firstName: "A" },
      checkIn: new Date(),
      checkOut: new Date(),
    });
    const res = await PATCH(
      makeRequest({ status: "APPROVED", adminNotes: "ok" }),
      { params },
    );
    expect(res.status).toBe(409);
  });

  it("approves: transitions to PAYMENT_PENDING and emails member", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(
      makeRequest({ status: "APPROVED", adminNotes: "Approved on the condition that..." }),
      { params },
    );
    expect(res.status).toBe(200);

    const updateArgs = mocks.bookingUpdateMany.mock.calls[0][0];
    expect(updateArgs.where).toMatchObject({
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
    });
    expect(updateArgs.data).toMatchObject({
      adminReviewStatus: "APPROVED",
      status: "PAYMENT_PENDING",
      adminReviewedById: "admin1",
    });

    expect(mocks.sendApprovedEmail).toHaveBeenCalledWith(
      "b1", "Approved on the condition that...", CLUB_FORMAT_TEST, undefined, undefined,
    );
    expect(mocks.cancelBooking).not.toHaveBeenCalled();
    // Approval moves toward payment, so the member keeps the code (#4909).
    expect(mocks.releaseBookingPromoRedemptions).not.toHaveBeenCalled();
  });

  // ALP-1255 (`INV-MOD-013`): PENDING is the status that keeps its beds.
  it.each([
    ["an approved request's booking to PENDING", "AWAITING_REVIEW", { originBookingRequest: { id: "request_1" } }, "PENDING"],
    ["any other parked booking to PAYMENT_PENDING", "AWAITING_REVIEW", {}, "PAYMENT_PENDING"],
    ["a request booking with no deadline left to PAYMENT_PENDING", "AWAITING_REVIEW", { originBookingRequest: { id: "request_1" }, nonMemberHoldUntil: null }, "PAYMENT_PENDING"],
    ["a request booking with credit to spend to PAYMENT_PENDING", "AWAITING_REVIEW", { originBookingRequest: { id: "request_1" }, creditElectionCents: 1_000 }, "PAYMENT_PENDING"],
    ["a paid request booking nowhere", "PAID", { originBookingRequest: { id: "request_1" } }, undefined],
  ])("releases %s, leaving any deadline alone", async (_what, status, row, released) => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status,
      originBookingRequest: null,
      nonMemberHoldUntil: new Date("2026-07-10"),
      creditElectionCents: null,
      ...row,
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(makeRequest({ status: "APPROVED" }), { params });

    expect(res.status).toBe(200);
    const { data } = mocks.bookingUpdateMany.mock.calls[0][0];
    expect(data.status).toBe(released);
    expect(data).not.toHaveProperty("nonMemberHoldUntil");
  });

  // ALP-1255 (`INV-MOD-013`): a booking parked before the fix was deployed can
  // carry a deadline although its beds were sold, so its nights are checked.
  const officerAct = new Date("2026-06-30");
  it.each([
    ["to PAYMENT_PENDING, and tells the officer, when its beds are taken", {}, "PAYMENT_PENDING", true],
    ["to PAYMENT_PENDING, saying nothing, when an admin capacity hold keeps its beds", { adminCapacityHoldAt: officerAct }, "PAYMENT_PENDING", undefined],
    ["to PENDING when an officer let it in over capacity", { capacityOverriddenAt: officerAct }, "PENDING", undefined],
  ])("releases an approved request's booking on full nights %s", async (_what, officerSet, released, bedsNotGivenBack) => {
    const guests = [{ id: "g1", nights: [] }];
    const [checkIn, checkOut] = [new Date("2026-07-01"), new Date("2026-07-03")];
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      lodgeId: "lodge-1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      originBookingRequest: { id: "request_1" },
      nonMemberHoldUntil: new Date("2026-07-10"),
      creditElectionCents: null,
      capacityOverriddenAt: null,
      adminCapacityHoldAt: null,
      ...officerSet,
      guests,
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn,
      checkOut,
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.checkCapacityForGuestRanges.mockResolvedValue({ available: false });

    const res = await PATCH(makeRequest({ status: "APPROVED" }), { params });

    expect(res.status).toBe(200);
    expect(mocks.bookingUpdateMany.mock.calls[0][0].data.status).toBe(released);
    expect(mocks.logAudit.mock.calls[0][0].metadata.bedsNotGivenBack).toBe(bedsNotGivenBack);
    expect(await res.json()).toEqual({ success: true, decision: "APPROVED", approvalEmail: "sent", ...(bedsNotGivenBack && { bedsNotGivenBack }) });
    expect(mocks.sendApprovedEmail.mock.calls[0][3]).toBe(bedsNotGivenBack);
    if (bedsNotGivenBack) {
      // Its own nights, leaving the booking itself out, under the lodge lock.
      expect(mocks.checkCapacityForGuestRanges).toHaveBeenCalledWith("lodge-1", checkIn, checkOut, guests, "b1", expect.anything());
      expect(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.checkCapacityForGuestRanges.mock.invocationCallOrder[0],
      );
    }
  });

  it("claims approval in global then lodge order before the authoritative re-read", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      lodgeId: "lodge-1",
      deletedAt: null,
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(makeRequest({ status: "APPROVED" }), { params });

    expect(res.status).toBe(200);
    expect(mocks.executeRaw).toHaveBeenCalledTimes(1);
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(
      expect.anything(),
      "lodge-1",
    );
    expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0],
    );
    expect(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.bookingFindUnique.mock.invocationCallOrder[1],
    );
    expect(mocks.bookingFindUnique.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.bookingUpdateMany.mock.invocationCallOrder[0],
    );
  });

  it("approves a flagged paid booking without touching its status (#1100)", async () => {
    // A removal left this PAID booking minors-only: it is flagged
    // (adminReviewStatus PENDING) but not parked. Approval clears the review
    // and must never release captured money into PAYMENT_PENDING.
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(
      makeRequest({ status: "APPROVED", adminNotes: "Supervisor confirmed." }),
      { params },
    );
    expect(res.status).toBe(200);

    const updateArgs = mocks.bookingUpdateMany.mock.calls[0][0];
    expect(updateArgs.where).toMatchObject({
      adminReviewStatus: "PENDING",
      status: "PAID",
    });
    expect(updateArgs.data).toMatchObject({ adminReviewStatus: "APPROVED" });
    expect(updateArgs.data.status).toBeUndefined();
    expect(mocks.cancelBooking).not.toHaveBeenCalled();
  });

  it("rejects a flagged paid booking by cancelling through the shared flow (#1100)", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockResolvedValue({ status: 200, data: { success: true } });

    const res = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );
    expect(res.status).toBe(200);
    // The shared cancel flow handles the policy refund for the captured payment.
    expect(mocks.cancelBooking).toHaveBeenCalledWith(
      "b1",
      "admin1",
      "ADMIN",
      expect.anything(),
      CLUB_FORMAT_TEST,
      "card",
    );
  });

  it("reports that rejection committed when cancellation participant fencing contends", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockRejectedValue(
      new HostingCoverageParticipantRetryError(),
    );

    const response = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: HOSTING_COVERAGE_RETRY_MESSAGE,
      code: HOSTING_COVERAGE_RETRY_CODE,
      reviewRecorded: true,
      cancellationPending: true,
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ adminReviewStatus: "REJECTED" }),
      }),
    );
    expect(mocks.sendRejectedEmail).not.toHaveBeenCalled();
  });

  it("reports the committed rejection when an ordinary cancellation failure leaves status unconfirmed", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockRejectedValue(new Error("private database detail"));

    const response = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error:
        "The rejection was recorded, but the booking's cancellation status could not be confirmed. Open the booking and check its status before retrying.",
      reviewRecorded: true,
      cancellationStatusUnconfirmed: true,
    });
    expect(mocks.sendRejectedEmail).not.toHaveBeenCalled();
  });

  it.each(["P2028", "P2034"])(
    "answers a contended cancellation (%s) with a retryable 503 that keeps the committed rejection",
    async (code) => {
      mocks.bookingFindUnique.mockResolvedValue({
        id: "b1",
        memberId: "m1",
        adminReviewStatus: "PENDING",
        status: "PAID",
        member: { email: "member@example.com", firstName: "Alex" },
        checkIn: new Date("2026-07-01"),
        checkOut: new Date("2026-07-03"),
      });
      mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
      mocks.cancelBooking.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("private detail", { code, clientVersion: "test" }),
      );

      const response = await PATCH(
        makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
        { params },
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("2");
      await expect(response.json()).resolves.toEqual({
        error: TRANSACTION_CONTENDED_STATUS_CHECK_MESSAGE,
        code: TRANSACTION_CONTENDED_CODE,
        reviewRecorded: true,
        cancellationStatusUnconfirmed: true,
      });
      expect(mocks.sendRejectedEmail).not.toHaveBeenCalled();
    },
  );

  it("keeps committed-rejection facts on an ordinary cancellation 409", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockImplementation(async () => {
      mocks.bookingFindUnique.mockRejectedValue(new Error("Database unavailable after conflict"));
      return { status: 409, error: "This booking is already being cancelled" };
    });

    const response = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "This booking is already being cancelled",
      reviewRecorded: true,
      cancellationStatusUnconfirmed: true,
    });
    expect(mocks.sendRejectedEmail).not.toHaveBeenCalled();
  });

  // ALP-1356: a member's cancel can land between the decline's commit and its own cancel.
  it.each([
    ["had already ended, so it is a benign 409", "CANCELLED", 409, { cancellationStatusUnconfirmed: true }],
    ["has not ended, so it is still a fault", "PAID", 500, { cancellationPending: true }],
  ])("the cancellation is refused and the booking %s", async (_name, statusAfter, http, flags) => {
    const booking = {
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "PAID",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    };
    mocks.bookingFindUnique.mockResolvedValue(booking);
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockImplementation(async () => {
      mocks.bookingFindUnique.mockResolvedValue({ ...booking, status: statusAfter });
      return { status: 400, error: "Only some bookings can be cancelled" };
    });

    const response = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );

    expect(response.status).toBe(http);
    await expect(response.json()).resolves.toMatchObject({ reviewRecorded: true, ...flags });
    expect(mocks.sendRejectedEmail).not.toHaveBeenCalled();
  });

  it("rejects: records decision, cancels booking, sends rejection email", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.cancelBooking.mockResolvedValue({
      status: 200,
      data: { success: true, refundAmountCents: 0, refundPercentage: 0, refundMethod: "card" },
    });

    const res = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "Need an adult on the booking — sorry." }),
      { params },
    );
    expect(res.status).toBe(200);

    expect(mocks.bookingUpdateMany.mock.calls[0][0].data).toMatchObject({
      adminReviewStatus: "REJECTED",
      adminReviewNotes: "Need an adult on the booking — sorry.",
    });
    expect(mocks.cancelBooking).toHaveBeenCalledWith(
      "b1",
      "admin1",
      "ADMIN",
      expect.any(String),
      CLUB_FORMAT_TEST,
      "card",
    );
    expect(mocks.sendRejectedEmail).toHaveBeenCalled();
  });

  it("rejects a legacy DRAFT-status queue entry without 500ing (#2266)", async () => {
    // Pre-#2266 rows only: a member draft edit that tripped the no-adult rule
    // used to write adminReviewStatus PENDING while the booking stayed DRAFT.
    // cancelBooking rightly refuses DRAFT, so the route must cancel the draft
    // directly (guarded DRAFT -> CANCELLED) instead of recording-then-500ing.
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "DRAFT",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });

    const res = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );
    expect(res.status).toBe(200);

    expect(mocks.cancelBooking).not.toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).toHaveBeenCalledTimes(1);
    const claimArgs = mocks.bookingUpdateMany.mock.calls[0][0];
    expect(claimArgs.where).toMatchObject({ id: "b1", status: "DRAFT" });
    expect(claimArgs.data).toMatchObject({
      adminReviewStatus: "REJECTED",
      status: "CANCELLED",
      draftExpiresAt: null,
    });
    // The draft's promo uses go back with CANCELLED, in the claim's tx (#4909).
    expect(mocks.releaseBookingPromoRedemptions).toHaveBeenCalledTimes(1);
    expect(mocks.releaseBookingPromoRedemptions).toHaveBeenCalledWith(
      expect.objectContaining({ $executeRaw: mocks.executeRaw }),
      "b1",
    );
    expect(mocks.sendRejectedEmail).toHaveBeenCalled();
    expect(mocks.logAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "booking.review.reject" }),
    );
  });

  it("409s when the legacy DRAFT changes before the guarded combined claim (#2266)", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "DRAFT",
      member: { email: "member@example.com", firstName: "Alex" },
      checkIn: new Date("2026-07-01"),
      checkOut: new Date("2026-07-03"),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 0 });

    const res = await PATCH(
      makeRequest({ status: "REJECTED", adminNotes: "No adult attending." }),
      { params },
    );
    expect(res.status).toBe(409);
    expect(mocks.cancelBooking).not.toHaveBeenCalled();
    expect(mocks.releaseBookingPromoRedemptions).not.toHaveBeenCalled();
  });

  it("returns 409 if another admin already claimed the review (race)", async () => {
    mocks.bookingFindUnique.mockResolvedValue({
      id: "b1",
      memberId: "m1",
      adminReviewStatus: "PENDING",
      status: "AWAITING_REVIEW",
      member: { email: "a@b.co", firstName: "A" },
      checkIn: new Date(),
      checkOut: new Date(),
    });
    mocks.bookingUpdateMany.mockResolvedValue({ count: 0 });

    const res = await PATCH(
      makeRequest({ status: "APPROVED", adminNotes: "noted" }),
      { params },
    );
    expect(res.status).toBe(409);
  });
});
