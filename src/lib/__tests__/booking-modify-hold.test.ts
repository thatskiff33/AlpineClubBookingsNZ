import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { holdPolicy } = vi.hoisted(() => ({ holdPolicy: vi.fn() }));
vi.mock("@/lib/cancellation", () => ({ getNonMemberHoldPolicy: holdPolicy }));

import { resolveEditedBookingHold } from "@/lib/booking-modify-hold";
import { editDoorBooking, type EditDoorBookingOverrides } from "./support/edit-door-booking";

// ALP-1255: where an edit leaves a booking's status and hold (`INV-MOD-018`).
// The same rule over real rows is request-booking-edit-keeps-beds.realdb.test.ts.

const CHECK_IN = new Date("2026-09-01T00:00:00.000Z");
const DEADLINE = new Date("2026-08-20T00:00:00.000Z");
const RECALCULATED = new Date("2026-08-25T00:00:00.000Z");
const HOLD_OFF = { enabled: false, holdDays: 7, source: "default" };
const HOLD_ON = { enabled: true, holdDays: 7, source: "default" };

const resolve = (
  booking: EditDoorBookingOverrides,
  edit: { hasNonMembers?: boolean; parkForReview?: boolean; reviewOpen?: boolean } = {},
) =>
  resolveEditedBookingHold({} as Prisma.TransactionClient, {
    booking: editDoorBooking({ status: "PENDING", hasNonMembers: true, nonMemberHoldUntil: DEADLINE, checkIn: CHECK_IN, ...booking }),
    newCheckIn: CHECK_IN,
    hasNonMembers: edit.hasNonMembers ?? true,
    parkForReview: edit.parkForReview ?? false,
    reviewOpen: edit.reviewOpen ?? edit.parkForReview ?? false,
    skipBookingLifecycleRules: false,
  });

beforeEach(() => {
  holdPolicy.mockReset().mockResolvedValue(HOLD_OFF);
});

describe("an unpaid approved request booking", () => {
  const request = { originBookingRequest: { id: "request_1" } };

  it.each([
    ["the hold is off", HOLD_OFF, {}],
    ["the hold would give another deadline", HOLD_ON, {}],
    ["every guest is now a member", HOLD_ON, { hasNonMembers: false }],
  ])("keeps PENDING and its deadline when %s", async (_when, policy, edit) => {
    holdPolicy.mockResolvedValue(policy);
    expect(await resolve(request, edit)).toEqual({ newStatus: "PENDING", newNonMemberHoldUntil: DEADLINE, clearDraftExpiresAt: false });
  });

  it("still parks for review, and keeps its deadline there", async () => {
    expect(await resolve(request, { parkForReview: true })).toEqual({
      newStatus: "AWAITING_REVIEW", newNonMemberHoldUntil: DEADLINE, clearDraftExpiresAt: false,
    });
  });

  it("is only the exception while it is PENDING", async () => {
    expect(await resolve({ ...request, status: "PAYMENT_PENDING" })).toMatchObject({ newStatus: "PAYMENT_PENDING", newNonMemberHoldUntil: null });
  });

  it("parked from PAYMENT_PENDING gets no deadline, even with the hold on", async () => {
    holdPolicy.mockResolvedValue(HOLD_ON);
    expect(await resolve({ ...request, status: "PAYMENT_PENDING" }, { parkForReview: true })).toEqual({
      newStatus: "AWAITING_REVIEW", newNonMemberHoldUntil: null, clearDraftExpiresAt: false,
    });
  });
});

describe("any other PENDING booking", () => {
  // ALP-1276 (`INV-MOD-013`): the hold recalculation never moves a parked booking.
  it.each([
    ["the hold is off", HOLD_OFF, null],
    ["check-in is inside the hold days", { ...HOLD_ON, holdDays: 90 }, null],
    ["the hold is on", HOLD_ON, RECALCULATED],
  ])("parks for review and stays parked when %s", async (_when, policy, deadline) => {
    holdPolicy.mockResolvedValue(policy);
    expect(await resolve({}, { parkForReview: true })).toMatchObject({ newStatus: "AWAITING_REVIEW", newNonMemberHoldUntil: deadline });
  });

  // ALP-1276: someone left it and a full lodge had no beds to park it in.
  it.each([
    ["the hold is off", HOLD_OFF, {}],
    ["the hold would give another deadline", HOLD_ON, {}],
    ["every guest is now a member", HOLD_ON, { hasNonMembers: false }],
  ])("under review but not parked, keeps PENDING and its deadline when %s", async (_when, policy, edit) => {
    holdPolicy.mockResolvedValue(policy);
    expect(await resolve({}, { ...edit, reviewOpen: true })).toEqual({ newStatus: "PENDING", newNonMemberHoldUntil: DEADLINE, clearDraftExpiresAt: false });
  });

  it("moves to PAYMENT_PENDING with no deadline when the hold is off", async () => {
    expect(await resolve({})).toEqual({ newStatus: "PAYMENT_PENDING", newNonMemberHoldUntil: null, clearDraftExpiresAt: false });
  });

  it("takes the recalculated deadline when the hold is on", async () => {
    holdPolicy.mockResolvedValue(HOLD_ON);
    expect(await resolve({})).toMatchObject({ newStatus: "PENDING", newNonMemberHoldUntil: RECALCULATED });
  });

  it("loses its deadline when every guest is a member", async () => {
    expect(await resolve({}, { hasNonMembers: false })).toMatchObject({ newStatus: "PENDING", newNonMemberHoldUntil: null });
  });
});
