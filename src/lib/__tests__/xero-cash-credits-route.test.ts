import { beforeEach, describe, expect, it, vi } from "vitest";
import { bookingsAdminSession, contentAdminSession, financeAdminSession } from "./helpers/admin-area-gate-sessions";
import { evaluateRequireAdminMock } from "./helpers/require-admin-mock";
const h = vi.hoisted(() => ({ auth: vi.fn(), guard: vi.fn(), rate: vi.fn(), audit: vi.fn(), logError: vi.fn(), refresh: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: h.guard, requireActiveSessionUser: async () => null }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: h.rate, rateLimitedResponse: () => new Response("Too many requests", { status: 429 }) }));
// The real audit writer and Xero error mapping run; only the row
// insert and the logger are stubbed, so a failed audit write is seen logged.
vi.mock("@/lib/prisma", () => ({ prisma: { auditLog: { create: h.audit } } }));
vi.mock("@/lib/logger", () => ({ default: { error: h.logError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/xero-cash-credits", () => ({
  refreshXeroCashCredits: h.refresh,
  listXeroCashCreditQueue: h.list,
  XeroCashCreditReadError: class XeroCashCreditReadError extends Error {},
  XeroCashCreditSnapshotError: class XeroCashCreditSnapshotError extends Error {},
  XeroCashCreditStoredListError: class XeroCashCreditStoredListError extends Error {},
}));
import { NextRequest } from "next/server";
import { GET as getQueue, POST as postRefresh } from "@/app/api/admin/xero/cash-credits/route";
import { XeroCashCreditReadError, XeroCashCreditSnapshotError, XeroCashCreditStoredListError } from "@/lib/xero-cash-credits";

const queue = { refreshedAt: null, rows: [] };
const CASH_CREDITS_URL = "http://localhost/api/admin/xero/cash-credits";
const GET = () => getQueue(new NextRequest(CASH_CREDITS_URL));
const POST = () => postRefresh(new NextRequest(CASH_CREDITS_URL, { method: "POST" }));
/** The audit rows the route asked to write, as the insert received them. */
const audited = () => h.audit.mock.calls.map(([arg]) => (arg as { data: Record<string, unknown> }).data);
const AUDIT_FAILURE_LOG = [{ err: expect.objectContaining({ message: "audit unavailable" }) }, "Could not audit the Xero cash-credit refresh"];

describe("Xero cash-credit queue route (#5204)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.auth.mockResolvedValue({ user: { ...financeAdminSession.user, id: "officer" } });
    h.guard.mockImplementation(evaluateRequireAdminMock);
    h.rate.mockResolvedValue({ success: true });
    h.list.mockResolvedValue(queue);
    h.audit.mockResolvedValue({});
    h.refresh.mockResolvedValue({ open: 2, written: 2, zeroed: 1, current: true });
  });

  it("lists the queue for finance view, and refuses an officer of another area", async () => {
    h.auth.mockResolvedValue(contentAdminSession);
    expect((await GET()).status).toBe(403);
    expect(h.list).not.toHaveBeenCalled();
    h.auth.mockResolvedValue({ user: { ...financeAdminSession.user, id: "officer" } });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(queue);
    expect(h.guard).toHaveBeenCalledWith({ permission: { area: "finance", level: "view" } });
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it.each([["finance view only", bookingsAdminSession], ["another area", contentAdminSession]])("refuses Refresh to %s before rate limiting or reading Xero", async (_who, session) => {
    h.auth.mockResolvedValue(session);
    expect((await POST()).status).toBe(403);
    expect(h.guard).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(h.rate).not.toHaveBeenCalled();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it("returns 429 without reading Xero or auditing when the officer's limit is reached", async () => {
    h.rate.mockResolvedValue({ success: false });
    expect((await POST()).status).toBe(429);
    expect(h.rate).toHaveBeenCalledWith(expect.objectContaining({ id: "xero-cash-credits-refresh-post", limit: 3 }), "officer");
    expect(h.refresh).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("refreshes once, audits the success and returns the fresh queue", async () => {
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: { open: 2, written: 2, zeroed: 1, current: true }, queue });
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(audited()).toEqual([expect.objectContaining({
      action: "XERO_CASH_CREDITS_REFRESH", category: "xero", memberId: "officer", metadata: { open: 2, written: 2, zeroed: 1, current: true },
    })]);
    expect(audited()[0]?.outcome ?? "success").toBe("success");
  });

  it("reports and audits an unreadable Xero page as a failure, never as success", async () => {
    h.refresh.mockRejectedValue(new XeroCashCreditReadError("Xero returned an overpayment the app cannot read (x); nothing was refreshed."));
    const response = await POST();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Xero returned an overpayment the app cannot read (x); nothing was refreshed." });
    expect(audited()).toEqual([expect.objectContaining({ action: "XERO_CASH_CREDITS_REFRESH", outcome: "failure" })]);
  });

  it("never reports a fault after the snapshot was saved as a failed refresh", async () => {
    h.list.mockRejectedValue(new Error("queue read failed"));
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { current: true }, queue: null });
    expect(audited()).toHaveLength(1);
    expect(audited()[0]?.outcome ?? "success").toBe("success");
    expect(h.logError).toHaveBeenCalledWith({ err: expect.objectContaining({ message: "queue read failed" }) }, "Could not reload the saved Xero cash-credit queue");
  });

  it("returns the saved queue even if its audit failed", async () => {
    h.audit.mockRejectedValueOnce(new Error("audit unavailable"));
    const response = await POST();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { current: true }, queue });
    expect(h.logError).toHaveBeenCalledWith(...AUDIT_FAILURE_LOG);
  });

  it("reports an uncertain snapshot write, without claiming a lost response, even if its failure audit also fails", async () => {
    h.refresh.mockRejectedValue(new XeroCashCreditSnapshotError("Could not verify the Xero cash-credit snapshot write: connection lost"));
    h.audit.mockRejectedValueOnce(new Error("audit unavailable"));
    const response = await POST();
    expect(response.status).toBe(500);
    const UNCONFIRMED = "We could not confirm whether the refresh from Xero was saved. Reload the page to see the list as it is now.";
    expect(await response.json()).toEqual({ error: UNCONFIRMED });
    expect(audited()).toEqual([expect.objectContaining({ outcome: "failure", summary: UNCONFIRMED })]);
    expect(h.logError).toHaveBeenCalledWith(...AUDIT_FAILURE_LOG);
  });

  it("reports an unreadable stored list with its own message: nothing was written", async () => {
    const message = "The stored list could not be read. Nothing was changed; it is safe to try again.";
    h.refresh.mockRejectedValue(new XeroCashCreditStoredListError(message));
    const response = await POST();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: message });
    expect(audited()).toEqual([expect.objectContaining({ outcome: "failure", summary: message })]);
  });

  it("keeps \"Nothing was changed\" for a Xero read failure only, word for word", async () => {
    h.refresh.mockRejectedValue(new Error("socket hang up"));
    const response = await POST();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Xero could not be read. Nothing was changed; it is safe to try again." });
  });

  it("reports a recognised provider failure with the shared Xero error answer", async () => {
    h.refresh.mockRejectedValue(Object.assign(new Error("expired"), { name: "XeroReconnectRequiredError" }));
    const response = await POST();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Xero connection expired. Please reconnect Xero from the admin panel." });
    expect(audited()).toEqual([expect.objectContaining({ outcome: "failure", summary: "Xero connection expired. Please reconnect Xero from the admin panel." })]);
  });
});
