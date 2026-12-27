import { beforeEach, describe, expect, it, vi } from "vitest";
import { bookingsAdminSession, financeAdminSession, readOnlyAdminSession } from "./helpers/admin-area-gate-sessions";
import { evaluateRequireAdminMock } from "./helpers/require-admin-mock";
const h = vi.hoisted(() => {
  class XeroSyncNowError extends Error { constructor(message: string, readonly status: number) { super(message); } }
  class RefundNoteRetirementError extends Error { constructor(readonly original: unknown, readonly audit: Record<string, unknown>) { super("did not finish"); } }
  return { auth: vi.fn(), guard: vi.fn(), rate: vi.fn(), audit: vi.fn(), organisation: vi.fn(), retire: vi.fn(), recent: vi.fn(), XeroSyncNowError, RefundNoteRetirementError };
});
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: h.guard, requireActiveSessionUser: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: h.rate, rateLimitedResponse: () => new Response("Too many requests", { status: 429 }) }));
vi.mock("@/lib/audit", () => ({ createAuditLog: h.audit }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: h.recent }));
vi.mock("@/lib/xero-sync-now", () => ({
  XERO_SYNC_NOW_RATE_LIMIT: { id: "xero-sync-now", limit: 3, windowSeconds: 60 },
  xeroSyncNowRefusal: (error: unknown, fallback: string) => error instanceof h.XeroSyncNowError ? { message: error.message, status: error.status } : { message: fallback, status: 500 },
}));
vi.mock("@/lib/xero-refund-note-not-found", () => ({
  missingRefundNoteOrganisation: h.organisation, retireRefundNoteXeroCannotFind: h.retire, RefundNoteRetirementError: h.RefundNoteRetirementError,
}));
import { GET, POST } from "@/app/api/admin/xero/refund-notes/retire-not-found/route";

const body = { bookingId: "booking", paymentId: "payment", creditNoteId: "note", role: "REFUND_CREDIT_NOTE", confirmed: true, confirmedTenantId: "tenant" };
const request = (value: unknown) => new Request("http://localhost/api/admin/xero/refund-notes/retire-not-found", { method: "POST", body: JSON.stringify(value) });

describe("retire-not-found route (#5233)", () => {
  beforeEach(() => {
    h.auth.mockResolvedValue({ user: { ...financeAdminSession.user, id: "officer" } });
    h.guard.mockImplementation(evaluateRequireAdminMock);
    h.rate.mockResolvedValue({ success: true });
    h.recent.mockResolvedValue({ ok: true });
    h.audit.mockResolvedValue(undefined);
    h.organisation.mockResolvedValue({ organisationName: "Test Alpine Club", tenantId: "tenant" });
    h.retire.mockResolvedValue({ message: "Refund-note link retired.", before: { refundedAmountCents: 5000 }, after: { refundedAmountCents: 2500 } });
  });
  it("needs Finance edit on both methods, before the rate limit or Xero", async () => {
    h.auth.mockResolvedValue(bookingsAdminSession);
    expect((await GET()).status).toBe(403); expect((await POST(request(body))).status).toBe(403);
    expect(h.guard).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(h.rate).not.toHaveBeenCalled(); expect(h.organisation).not.toHaveBeenCalled(); expect(h.retire).not.toHaveBeenCalled();
  });
  it("rate-limits both methods per officer, in a bucket apart from the sync itself", async () => {
    h.rate.mockResolvedValue({ success: false });
    expect((await GET()).status).toBe(429); expect((await POST(request(body))).status).toBe(429);
    expect(h.rate).toHaveBeenCalledWith({ id: "xero-refund-note-retire", limit: 6, windowSeconds: 60 }, "officer");
    expect(h.retire).not.toHaveBeenCalled();
  });
  it("refuses view-only officers on both methods before the rate limit or Xero", async () => {
    h.auth.mockResolvedValue(readOnlyAdminSession);
    expect((await GET()).status).toBe(403);
    expect((await POST(request(body))).status).toBe(403);
    expect(h.rate).not.toHaveBeenCalled(); expect(h.organisation).not.toHaveBeenCalled(); expect(h.retire).not.toHaveBeenCalled();
  });
  it("asks for a fresh sign-in before retiring (#5233, #5678)", async () => {
    h.recent.mockResolvedValue({ ok: false, response: new Response("{}", { status: 403 }) });
    expect((await POST(request(body))).status).toBe(403);
    expect(h.retire).not.toHaveBeenCalled(); expect(h.rate).not.toHaveBeenCalled();
  });
  it("reports a committed retirement as done even when its audit row cannot be written", async () => {
    h.audit.mockRejectedValue(new Error("audit store down"));
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ message: "Refund-note link retired." });
  });
  it("returns the connected organisation the dialog names", async () => {
    expect(await (await GET()).json()).toEqual({ organisationName: "Test Alpine Club", tenantId: "tenant" });
    expect(h.recent).not.toHaveBeenCalled();
  });
  it.each([{ ...body, confirmed: false }, { ...body, confirmed: undefined }, { ...body, role: "ACCOUNT_CREDIT_NOTE" }])(
    "refuses without the tick or for a role outside the refund-note pair, retiring nothing", async (value) => {
      expect((await POST(request(value))).status).toBe(400);
      expect(h.retire).not.toHaveBeenCalled(); expect(h.audit).not.toHaveBeenCalled();
    });
  it("retires with the confirmed tenant and writes an important xero audit row", async () => {
    const response = await POST(request(body));
    expect(response.status).toBe(200);
    expect(h.retire).toHaveBeenCalledWith({ bookingId: "booking", paymentId: "payment", creditNoteId: "note", role: "REFUND_CREDIT_NOTE", confirmedTenantId: "tenant", actorId: "officer" });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "xero.refund_note.retired_not_found", category: "xero", severity: "important", memberId: "officer", entityId: "booking",
      metadata: expect.objectContaining({ confirmedTenantId: "tenant", after: { refundedAmountCents: 2500 } }),
    }));
  });
  it("audits a refusal with the facts known so far and answers with its status", async () => {
    h.retire.mockRejectedValue(new h.RefundNoteRetirementError(new h.XeroSyncNowError("Xero still holds this note.", 409), { organisationName: "Test Alpine Club" }));
    const response = await POST(request(body));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Xero still holds this note." });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "xero.refund_note.retired_not_found", outcome: "failure", metadata: expect.objectContaining({ organisationName: "Test Alpine Club" }),
    }));
  });
});
