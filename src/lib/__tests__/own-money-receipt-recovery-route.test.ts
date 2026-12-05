import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), requireActiveSessionUser: vi.fn(), recover: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock")).evaluateRequireAdminMock,
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));
vi.mock("@/lib/own-money-receipt-recovery", () => ({ recoverOwnMoneyReceipt: mocks.recover }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn() } }));
import { POST } from "@/app/api/admin/xero/operations/[id]/receipt-recovery/route";

const params = { params: Promise.resolve({ id: "receipt" }) };
const request = (body: unknown = { action: "withdraw", reason: "Money never arrived" }) => new NextRequest("http://localhost/api/admin/xero/operations/receipt/receipt-recovery", { method: "POST", body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "officer", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] } });
  mocks.requireActiveSessionUser.mockResolvedValue(null);
  mocks.recover.mockResolvedValue(undefined);
});

describe("own-money receipt recovery route", () => {
  it("refuses an unauthenticated caller before recovery", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await POST(request(), params)).status).toBe(401);
    expect(mocks.recover).not.toHaveBeenCalled();
  });
  it("requires finance edit access", async () => {
    mocks.auth.mockResolvedValue({ user: { id: "viewer", role: "USER", canLogin: true, adminPermissionMatrix: { finance: "view" } } });
    expect((await POST(request(), params)).status).toBe(403);
    expect(mocks.recover).not.toHaveBeenCalled();
  });
  it.each(["withdraw", "record-again"])("passes %s and its audit reason to recovery", async (action) => {
    expect((await POST(request({ action, reason: "Checked Xero" }), params)).status).toBe(200);
    expect(mocks.recover).toHaveBeenCalledWith({ operationId: "receipt", adminId: "officer", action, reason: "Checked Xero" });
  });
  it("requires a reason and a recognised action", async () => {
    expect((await POST(request({ action: "withdraw", reason: " " }), params)).status).toBe(400);
    expect((await POST(request({ action: "ignore", reason: "Checked" }), params)).status).toBe(400);
    expect(mocks.recover).not.toHaveBeenCalled();
  });
  it("shows the refusal when the credit has been spent", async () => {
    mocks.recover.mockRejectedValue(new MemberCreditValidationError("Restore the booking's credit first."));
    const response = await POST(request(), params);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Restore the booking's credit first." });
  });
  it("keeps unexpected provider details private", async () => {
    mocks.recover.mockRejectedValue(new Error("Private Xero detail"));
    const response = await POST(request(), params);
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("Private Xero detail");
  });
});
