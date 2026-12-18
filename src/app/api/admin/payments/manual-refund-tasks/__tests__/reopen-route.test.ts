import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * POST /api/admin/payments/manual-refund-tasks/[id]/reopen — #3498, owner
 * decision D2.
 *
 * The route is a door: guard, parse, hand over, answer. What it pins here is the
 * boundary — that undoing a money decision needs the same permission as taking
 * one, that it cannot happen by a single unconfirmed click, and that the
 * library's refusals reach the officer as their own sentences rather than as a
 * 500. Every rule about WHICH closures may be reopened is
 * `manual-refund-task-reopen.test.ts`, because it is a rule about the row and
 * not about the request.
 */

const mocks = vi.hoisted(() => {
  class ManualBookingPaymentError extends Error {
    status: number;
    constructor(message: string, status = 400) {
      super(message);
      this.name = "ManualBookingPaymentError";
      this.status = status;
    }
  }
  return {
    requireAdmin: vi.fn(),
    reopenManualRefundTask: vi.fn(),
    ManualBookingPaymentError,
  };
});

vi.mock("@/lib/require-recent-auth", () => ({
  requireRecentAuth: async () => ({ ok: true }),
}));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));
vi.mock("@/lib/manual-booking-payment-error", () => ({
  ManualBookingPaymentError: mocks.ManualBookingPaymentError,
}));
vi.mock("@/lib/club-format-server", async () => {
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { clubFormatValues: async () => CLUB_FORMAT_TEST };
});
vi.mock("@/lib/manual-refund-task-reopen", () => ({
  reopenManualRefundTask: mocks.reopenManualRefundTask,
  MANUAL_PAYMENT_NOTE_MAX: 500,
}));

import { revalidatePath } from "next/cache";
import { expectRevalidatesPageFile } from "@/lib/__tests__/support/revalidated-page";
import { REOPENED_MESSAGE } from "@/lib/manual-refund-task-copy";
import { POST } from "../[id]/reopen/route";

function request(body: unknown) {
  return new Request(
    "http://localhost/api/admin/payments/manual-refund-tasks/task-1/reopen",
    {
      method: "POST",
      body: JSON.stringify(body),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    },
  ) as any;
}

const params = Promise.resolve({ id: "task-1" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue({
    ok: true,
    session: { user: { id: "admin-1" } },
  });
  mocks.reopenManualRefundTask.mockResolvedValue({
    taskId: "task-1",
    bookingId: "booking-1",
    kind: "EDIT_FINANCIAL_REVIEW",
    status: "OPEN",
    reopenedForLess: null,
  });
});

const message = async (response: Response) => ((await response.json()) as { message: string }).message;

describe("POST manual-refund-tasks/[id]/reopen (#3498 D2)", () => {
  it("needs finance:edit — the same permission as closing one", async () => {
    // Undoing a decision is not a lesser act than taking it, so it is not a
    // `finance:view` affordance with a write behind it.
    await POST(request({ confirmed: true, note: "Closed by mistake." }), {
      params,
    });
    expect(mocks.requireAdmin).toHaveBeenCalledWith({
      permission: { area: "finance", level: "edit" },
    });
  });

  it("hands the library the task, the actor and the note", async () => {
    const response = await POST(
      request({ confirmed: true, note: "  Closed by mistake.  " }),
      { params },
    );
    expect(response.status).toBe(200);
    expect(mocks.reopenManualRefundTask).toHaveBeenCalledWith({
      taskId: "task-1",
      actingMemberId: "admin-1",
      note: "  Closed by mistake.  ",
    });
    // #3635: the booking detail page is refreshed - the pattern must name its
    // file, route group included, or it refreshes nothing.
    expectRevalidatesPageFile(
      vi.mocked(revalidatePath),
      "src/app/(authenticated)/bookings/[id]/page.tsx",
    );
  });

  it("says a task went back as it was dismissed", async () => {
    const response = await POST(request({ confirmed: true, note: "Closed by mistake." }), { params });
    expect(await message(response)).toBe(REOPENED_MESSAGE);
  });

  it("says plainly when a cancellation refund went back for less, with both amounts and why (ALP-907)", async () => {
    mocks.reopenManualRefundTask.mockResolvedValue({
      taskId: "task-1", bookingId: "booking-1", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN",
      reopenedForLess: { dismissedCents: 2250, reopenedCents: 1500, raisedCents: 1500, payee: "member" },
    });
    const response = await POST(request({ confirmed: true, note: "Closed by mistake." }), { params });
    expect(response.status).toBe(200);
    expect(await message(response)).toBe(
      "Put back on the queue for $15.00, not the $22.50 it was dismissed at. Since it was dismissed, the other $7.50 has been refunded or promised back another way, so $15.00 is all the booking's payment still has free. Check the booking's payments before paying anything further.",
    );
  });

  it("names the group organiser where the smaller refund goes to them (INV-PAY-137)", async () => {
    mocks.reopenManualRefundTask.mockResolvedValue({
      taskId: "task-1", bookingId: "booking-1", kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN",
      reopenedForLess: { dismissedCents: 2250, reopenedCents: 1500, raisedCents: 1500, payee: "organiser" },
    });
    const response = await POST(request({ confirmed: true, note: "Closed by mistake." }), { params });
    expect(await message(response)).toBe(
      "Put back on the queue for $15.00, not the $22.50 it was dismissed at. Since it was dismissed, the other $7.50 it would return to the group organiser has been refunded or promised back another way, so $15.00 is all the group booking's payment still has free. Check the group booking's payments before paying anything further.",
    );
  });

  it("refuses an unconfirmed body, so this is never a single-click accident", async () => {
    const response = await POST(request({ note: "Closed by mistake." }), {
      params,
    });
    expect(response.status).toBe(400);
    expect(mocks.reopenManualRefundTask).not.toHaveBeenCalled();
  });

  it("refuses an unrecognised field rather than ignoring it", async () => {
    // `.strict()`, for the reason every money body here is: a field this door
    // never agreed to must not reach the library as if it had.
    const response = await POST(
      request({ confirmed: true, note: "x", settleInstead: true }),
      { params },
    );
    expect(response.status).toBe(400);
    expect(mocks.reopenManualRefundTask).not.toHaveBeenCalled();
  });

  it("passes the library's own refusal through, with its status", async () => {
    // The note requirement and the COMPLETED refusal are the library's, so the
    // officer must read ITS sentence - a schema failure here would answer
    // "Invalid reopen request." and a field dump, which is the bare refusal the
    // owner's 31 Aug 2026 decision rejected on the sibling route.
    mocks.reopenManualRefundTask.mockRejectedValue(
      new mocks.ManualBookingPaymentError("Only a closure that was dismissed…", 409),
    );
    const response = await POST(request({ confirmed: true, note: "x" }), {
      params,
    });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe(
      "Only a closure that was dismissed…",
    );
  });

  it("answers 500 for anything else, without leaking it", async () => {
    mocks.reopenManualRefundTask.mockRejectedValue(new Error("boom"));
    const response = await POST(request({ confirmed: true, note: "x" }), {
      params,
    });
    expect(response.status).toBe(500);
    expect(((await response.json()) as { error: string }).error).not.toContain(
      "boom",
    );
  });
});
