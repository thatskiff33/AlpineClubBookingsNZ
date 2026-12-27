import { beforeEach, describe, expect, it, vi } from "vitest";
import { contentAdminSession, financeAdminSession, readOnlyAdminSession } from "./helpers/admin-area-gate-sessions";
import { MANUAL_PAYMENT_NOTE_MAX } from "@/lib/manual-payment-note";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { STEP_UP_OPERATIONS, STEP_UP_ROUTES } from "@/lib/step-up-routes";

const h = vi.hoisted(() => {
  class XeroSyncNowError extends Error { constructor(message: string, readonly status: number) { super(message); } }
  class UndoRetirementError extends Error { constructor(readonly original: unknown, readonly audit: Record<string, unknown>) { super("did not finish"); } }
  return { auth: vi.fn(), rate: vi.fn(), audit: vi.fn(), undo: vi.fn(), recent: vi.fn(), format: vi.fn(), log: vi.fn(), XeroSyncNowError, UndoRetirementError };
});
vi.mock("@/lib/auth", () => ({ auth: h.auth }));
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock")).evaluateRequireAdminMock,
  requireActiveSessionUser: async () => null,
}));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: h.rate, rateLimitedResponse: () => new Response("Too many requests", { status: 429 }) }));
vi.mock("@/lib/audit", () => ({ createAuditLog: h.audit }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: h.recent }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: h.format }));
vi.mock("@/lib/logger", () => ({ default: { error: h.log, warn: vi.fn() } }));
vi.mock("@/lib/xero-sync-now", () => ({
  XERO_SYNC_NOW_RATE_LIMIT: { id: "xero-sync-now", limit: 3, windowSeconds: 60 },
  xeroSyncNowRefusal: (error: unknown, fallback: string) => error instanceof h.XeroSyncNowError ? { message: error.message, status: error.status } : { message: fallback, status: 500 },
}));
vi.mock("@/lib/xero-refund-note-undo-retirement", () => ({ undoRefundNoteRetirement: h.undo, UndoRetirementError: h.UndoRetirementError }));
import * as route from "@/app/api/admin/xero/refund-notes/undo-retirement/route";

const body = { linkId: "link", tenantId: "tenant", reason: "The club organisation holds the original note." };
const format = { currencyCode: "NZD", locale: "en-NZ" };
const result = {
  message: "Retirement undone. The $120 refund is recorded once.",
  bookingId: "booking", paymentId: "payment", creditNoteId: "note", number: "CN-120", amountCents: 12000,
  tenantId: "tenant", organisationName: "Test Alpine Club", before: { refundedAmountCents: 0 }, after: { refundedAmountCents: 12000 },
  otherPayments: [], closedTaskIds: ["task"], recounted: true,
};
const request = (value: unknown = body) => new Request("http://localhost/api/admin/xero/refund-notes/undo-retirement", { method: "POST", body: JSON.stringify(value) });

describe("undo-retirement route (#5678, decision C)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    h.auth.mockResolvedValue({ user: { ...financeAdminSession.user, id: "officer" } });
    h.rate.mockResolvedValue({ success: true });
    h.recent.mockResolvedValue({ ok: true });
    h.format.mockResolvedValue(format);
    h.undo.mockResolvedValue(result);
  });

  it.each([null, readOnlyAdminSession, contentAdminSession])("refuses an unauthorised caller before sign-in proof, rate limit or service (%j)", async (session) => {
    h.auth.mockResolvedValue(session);
    expect((await route.POST(request())).status).toBe(session ? 403 : 401);
    expect(h.recent).not.toHaveBeenCalled();
    expect(h.rate).not.toHaveBeenCalled();
    expect(h.format).not.toHaveBeenCalled();
    expect(h.undo).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it("returns the fresh-proof refusal unchanged before reading the body or spending rate limit", async () => {
    const response = new Response(JSON.stringify({ error: "RECENT_AUTH_REQUIRED" }), { status: 403 });
    h.recent.mockResolvedValue({ ok: false, response });
    const req = request();
    const read = vi.spyOn(req, "json");
    expect(await route.POST(req)).toBe(response);
    expect(read).not.toHaveBeenCalled();
    expect(h.rate).not.toHaveBeenCalled();
    expect(h.undo).not.toHaveBeenCalled();
  });

  it("limits each officer in an undo bucket before reading the body", async () => {
    h.rate.mockResolvedValue({ success: false });
    const req = request();
    const read = vi.spyOn(req, "json");
    expect((await route.POST(req)).status).toBe(429);
    expect(h.rate).toHaveBeenCalledWith({ id: "xero-refund-note-undo-retirement", limit: 3, windowSeconds: 60 }, "officer");
    expect(read).not.toHaveBeenCalled();
    expect(h.undo).not.toHaveBeenCalled();
  });

  it("refuses malformed JSON", async () => {
    const response = await route.POST(new Request("http://localhost", { method: "POST", body: "{" }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid JSON." });
    expect(h.undo).not.toHaveBeenCalled();
  });

  it.each([
    null, [], {}, { tenantId: "tenant", reason: "why" }, { ...body, taskId: "task" },
    { ...body, linkId: "" }, { ...body, linkId: " " }, { ...body, linkId: "a".repeat(201) },
    { taskId: "", tenantId: "tenant", reason: "why" }, { taskId: " ", tenantId: "tenant", reason: "why" },
    { taskId: "a".repeat(201), tenantId: "tenant", reason: "why" },
    { ...body, tenantId: undefined }, { ...body, tenantId: " " }, { ...body, tenantId: "a".repeat(201) },
    { ...body, reason: undefined }, { ...body, reason: " " }, { ...body, reason: "a".repeat(MANUAL_PAYMENT_NOTE_MAX + 1) },
    { ...body, paymentId: "attacker-supplied-payment" }, { ...body, actorId: "someone-else" },
  ])("requires exactly one target, confirmed tenant and bounded reason (%j)", async (value) => {
    expect((await route.POST(request(value))).status).toBe(400);
    expect(h.undo).not.toHaveBeenCalled();
    expect(h.format).not.toHaveBeenCalled();
    expect(h.audit).not.toHaveBeenCalled();
  });

  it.each([{ linkId: "link" }, { taskId: "task" }])("admits Finance edit, resolves %j server-side and returns the service message", async (target) => {
    const response = await route.POST(request({ ...target, tenantId: "tenant", reason: `  ${body.reason}  ` }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(result);
    expect(h.undo).toHaveBeenCalledExactlyOnceWith({ target, confirmedTenantId: "tenant", reason: body.reason, actorId: "officer", format });
    expect(h.audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: "officer",
      entityType: "Booking", entityId: "booking", targetId: "booking", summary: result.message,
      metadata: expect.objectContaining({ ...result, ...target, reason: body.reason }),
    }));
  });

  it("accepts the shared maximum reason length", async () => {
    expect((await route.POST(request({ ...body, reason: "a".repeat(MANUAL_PAYMENT_NOTE_MAX) }))).status).toBe(200);
  });

  it("audits a refusal with its known facts, target and reason", async () => {
    h.undo.mockRejectedValue(new h.UndoRetirementError(new h.XeroSyncNowError("This note was never retired.", 409), { bookingId: "booking", paymentId: "payment", organisationName: "Test Alpine Club", before: result.before }));
    const response = await route.POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This note was never retired." });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: "xero.refund_note.retirement_undone", category: "xero", severity: "important", memberId: "officer",
      entityId: "booking", outcome: "failure", summary: "This note was never retired.",
      metadata: expect.objectContaining({ linkId: "link", tenantId: "tenant", reason: body.reason, paymentId: "payment", before: result.before }),
    }));
  });

  it("keeps domain refusals from the existing resolver, including before a booking is known", async () => {
    h.undo.mockRejectedValue(new h.UndoRetirementError(new ManualBookingPaymentError("A fresh note already replaced it.", 409), { bookingId: null }));
    const response = await route.POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "A fresh note already replaced it." });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure", metadata: expect.objectContaining({ reason: body.reason }) }));
  });

  it("reports contention as retryable without claiming earlier committed steps were rolled back", async () => {
    h.undo.mockRejectedValue(new h.UndoRetirementError({ code: "P2034" }, { closedTaskIds: ["task"], recounted: false }));
    const response = await route.POST(request());
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("2");
    expect(await response.json()).toMatchObject({ code: "TRANSACTION_CONTENDED", error: expect.stringContaining("check the current status") });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure", metadata: expect.objectContaining({ closedTaskIds: ["task"], recounted: false }) }));
  });

  it("returns a safe fallback for unexpected failures", async () => {
    h.undo.mockRejectedValue(new Error("private provider detail"));
    const response = await route.POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: expect.stringContaining("check its status") });
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failure" }));
  });

  it.each([false, true])("keeps the operation's response when audit storage fails (refused: %s)", async (refused) => {
    h.audit.mockRejectedValue(new Error("audit store down"));
    if (refused) h.undo.mockRejectedValue(new h.UndoRetirementError(new h.XeroSyncNowError("Organisation changed.", 409), {}));
    const response = await route.POST(request());
    expect(response.status).toBe(refused ? 409 : 200);
    expect(await response.json()).toEqual(refused ? { error: "Organisation changed." } : result);
    expect(h.log).toHaveBeenCalled();
  });

  it("offers POST alone and registers the undo operation and fresh-proof route", () => {
    expect(Object.keys(route)).toEqual(["POST"]);
    expect(STEP_UP_OPERATIONS).toContainEqual({ file: "src/lib/xero-refund-note-undo-retirement.ts", exportName: "undoRefundNoteRetirement" });
    expect(STEP_UP_ROUTES).toContainEqual({ method: "POST", file: "src/app/api/admin/xero/refund-notes/undo-retirement/route.ts" });
  });
});
