import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/** #5292: the statement route's guards and its answer for each download outcome. */
const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActive: vi.fn(),
  checkRateLimit: vi.fn(),
  prepare: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ auth: () => mocks.auth() }));
vi.mock("@/lib/session-guards", () => ({ requireActiveSessionUser: mocks.requireActive }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getClientIp: () => "203.0.113.9",
  rateLimitedResponse: () => new Response(null, { status: 429 }),
}));
vi.mock("@/app/(authenticated)/bookings/[id]/_lib/booking-invoice-download", () => ({
  prepareBookingInvoiceDownload: mocks.prepare,
}));

import { GET } from "../route";
import { BOOKING_INVOICE_DOWNLOAD_BOOKING_LIMIT, BOOKING_INVOICE_DOWNLOAD_MEMBER_LIMIT } from "@/lib/booking-invoice-rate-limits";

const call = (query = "") =>
  GET(new NextRequest(`http://localhost/api/bookings/b1/invoice/statement${query}`), {
    params: Promise.resolve({ id: "b1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "member-1" } });
  mocks.requireActive.mockResolvedValue(null);
  mocks.checkRateLimit.mockResolvedValue({ success: true });
});

describe("GET /api/bookings/[id]/invoice/statement", () => {
  it("refuses a signed-out caller before any read", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("refuses an inactive account and a throttled caller before any read", async () => {
    mocks.requireActive.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await call()).status).toBe(403);
    mocks.checkRateLimit.mockResolvedValueOnce({ success: false });
    expect((await call()).status).toBe(429);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("spends the invoice downloads' budgets: per member first, per booking only once on offer", async () => {
    mocks.prepare.mockResolvedValue({ kind: "NOT_FOUND" });
    await call();
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(BOOKING_INVOICE_DOWNLOAD_MEMBER_LIMIT, "member-1");
    const { chargeBookingLimit } = mocks.prepare.mock.calls[0][3];
    await chargeBookingLimit();
    expect(mocks.checkRateLimit).toHaveBeenLastCalledWith(BOOKING_INVOICE_DOWNLOAD_BOOKING_LIMIT, "b1");
  });

  it("asks for the statement with only the booking id and the session", async () => {
    mocks.prepare.mockResolvedValue({ kind: "NOT_FOUND" });
    await call("?creditNoteId=someone-elses-note");
    expect(mocks.prepare).toHaveBeenCalledWith(
      "b1",
      { user: { id: "member-1" } },
      { kind: "STATEMENT" },
      { ipAddress: "203.0.113.9", chargeBookingLimit: expect.any(Function) },
    );
  });

  it("serves the PDF privately, uncached, as an attachment", async () => {
    mocks.prepare.mockResolvedValue({ kind: "PDF", body: Buffer.from("%PDF"), fileName: "tac-statement-INV-0042.pdf" });
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="tac-statement-INV-0042.pdf"');
  });

  it.each([
    ["NOT_FOUND", 404],
    ["RATE_LIMITED", 429],
    ["AUDIT_FAILED", 503],
    ["SETTINGS_UNAVAILABLE", 503],
  ])("answers %s with %i", async (kind, status) => {
    mocks.prepare.mockResolvedValue({ kind, limit: { success: false } });
    expect((await call()).status).toBe(status);
  });

  it("names the statement in its refusal", async () => {
    mocks.prepare.mockResolvedValue({ kind: "AUDIT_FAILED" });
    expect(await (await call()).json()).toEqual({ error: "The statement could not be downloaded; please try again." });
  });
});
