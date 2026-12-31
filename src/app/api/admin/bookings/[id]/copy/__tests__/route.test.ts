import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  copyBookingToDraft: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: h.requireAdmin }));
vi.mock("@/lib/admin-booking-copy", async () => ({
  copyBookingToDraft: h.copyBookingToDraft,
  CopySupervisionReasonRequiredError: class CopySupervisionReasonRequiredError extends Error {},
}));
vi.mock("@/lib/logger", () => ({ default: h.logger }));

import { POST } from "@/app/api/admin/bookings/[id]/copy/route";
import { ApiError } from "@/lib/api-error";
import { TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";

const copy = () =>
  POST(
    new NextRequest("http://localhost/api/admin/bookings/booking-1/copy", {
      method: "POST",
      body: JSON.stringify({ checkIn: "2026-09-10" }),
    }),
    { params: Promise.resolve({ id: "booking-1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  h.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "officer-1" } } });
});

describe("POST /api/admin/bookings/[id]/copy", () => {
  // ALP-1092: the fault may have followed the commit. A 400 told the officer and
  // an AI app the copy had been refused, so both could make a second draft.
  it("answers 500 for an unexpected fault, with its message kept in the log", async () => {
    const fault = new Error("connection to db-1 lost");
    h.copyBookingToDraft.mockRejectedValue(fault);

    const res = await copy();

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to copy booking" });
    expect(h.logger.error).toHaveBeenCalledWith(
      { err: fault, bookingId: "booking-1" },
      "Failed to copy booking",
    );
  });

  it("keeps a clear refusal's own status and words", async () => {
    h.copyBookingToDraft.mockRejectedValue(new ApiError("The booking member is inactive", 400));

    const res = await copy();

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "The booking member is inactive" });
  });

  it("keeps the busy 503, which says nothing was saved", async () => {
    h.copyBookingToDraft.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("write conflict", {
        code: "P2034",
        clientVersion: "test",
      }),
    );

    const res = await copy();

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: TRANSACTION_CONTENDED_MESSAGE });
  });
});
