import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `INV-PAY-176`: POST /api/admin/payments/card-refunds/[id]/dashboard-answer, the door of the officer's answer and of
 * the Undo. The rules are `card-refund-dashboard-answer-store.test.ts`'s.
 */

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireRecentAuth: vi.fn(),
  answerDashboardRefund: vi.fn(),
  undoDashboardRefundAnswer: vi.fn(),
}));

vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: mocks.requireRecentAuth }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/card-refund-dashboard-answer-officer", () => ({
  answerDashboardRefund: mocks.answerDashboardRefund,
  undoDashboardRefundAnswer: mocks.undoDashboardRefundAnswer,
}));
import { revalidatePath } from "next/cache";
import type { NextRequest } from "next/server";
import { DeadCardRefundActionError } from "@/lib/card-refund-dead-row";
import { POST } from "../[id]/dashboard-answer/route";

const post = (body: unknown) =>
  POST(
    new Request("http://localhost/api/admin/payments/card-refunds/op-1/dashboard-answer", { method: "POST", body: JSON.stringify(body) }) as unknown as NextRequest,
    { params: Promise.resolve({ id: "op-1" }) },
  );
const undo = { stripeRefundId: "re_dash", answer: "undo", answerId: "ans-1", confirmed: true };
const answer = { stripeRefundId: "re_dash", answer: "this-debt", debtOperationId: "op-2", expectedOwedCents: 8_000, expectedSendCents: 3_000, confirmed: true };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "treasurer-1" } } });
  mocks.requireRecentAuth.mockResolvedValue({ ok: true });
  mocks.answerDashboardRefund.mockResolvedValue([]);
});

describe("the dashboard answer route", () => {
  it("MUTATION: an Undo and an answer both need finance:edit and a recent sign-in, checked before anything is written", async () => {
    for (const body of [undo, answer]) {
      mocks.requireAdmin.mockResolvedValueOnce({ ok: false, response: Response.json({ error: "Forbidden" }, { status: 403 }) });
      expect((await post(body)).status).toBe(403);
      mocks.requireRecentAuth.mockResolvedValueOnce({ ok: false, response: Response.json({ error: "Confirm it's you" }, { status: 401 }) });
      expect((await post(body)).status).toBe(401);
    }
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(mocks.undoDashboardRefundAnswer).not.toHaveBeenCalled();
    expect(mocks.answerDashboardRefund).not.toHaveBeenCalled();
  });

  it("MUTATION: an Undo needs no owed figure (#5535), and takes the one the row's own dialog sends", async () => {
    for (const body of [undo, { ...undo, expectedOwedCents: 0 }]) {
      expect((await post(body)).status).toBe(200);
      expect(mocks.undoDashboardRefundAnswer).toHaveBeenLastCalledWith({ operationId: "op-1", stripeRefundId: "re_dash", answerId: "ans-1", actingMemberId: "treasurer-1" });
    }
    expect(revalidatePath).toHaveBeenCalledWith("/admin/system/stuck-states");
    expect(mocks.answerDashboardRefund).not.toHaveBeenCalled();
  });

  it("MUTATION: an answer needs the owed figure, what it was told would be sent, and which debt was repaid", async () => {
    const { debtOperationId, ...unnamed } = answer;
    const goodwill = { ...unnamed, answer: "pays-none" };
    for (const body of [
      { ...answer, expectedOwedCents: undefined },
      { ...answer, expectedSendCents: undefined },
      { ...answer, expectedSendCents: -1 },
      unnamed,
      { ...goodwill, expectedSendCents: undefined },
      { ...goodwill, debtOperationId },
    ]) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    expect(mocks.answerDashboardRefund).not.toHaveBeenCalled();

    expect((await post(answer)).status).toBe(200);
    expect(mocks.answerDashboardRefund).toHaveBeenLastCalledWith({
      operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "treasurer-1", expectedOwedCents: 8_000, expectedSendCents: 3_000, paysNone: false, debtOperationId: "op-2",
    });
    expect((await post(goodwill)).status).toBe(200);
    expect(mocks.answerDashboardRefund).toHaveBeenLastCalledWith({
      operationId: "op-1", stripeRefundId: "re_dash", actingMemberId: "treasurer-1", expectedOwedCents: 8_000, expectedSendCents: 3_000, paysNone: true,
    });
  });

  it("says what became of each card refund, with a time only while it is still to come", async () => {
    const row = { operationId: "op-2", kind: "part", sendCents: 3_000, on: [], reason: null };
    const later = new Date(Date.now() + 20 * 60_000);
    mocks.answerDashboardRefund.mockResolvedValueOnce([{ ...row, sendAt: later }, { ...row, operationId: "op-3", sendAt: new Date(Date.now() - 60_000) }]);
    await expect((await post(answer)).json()).resolves.toEqual({ success: true, rows: [{ ...row, sendAt: later.toISOString() }, { ...row, operationId: "op-3", sendAt: null }] });
  });

  it.each([
    ["no confirmation", { ...undo, confirmed: undefined }],
    ["no refund", { ...undo, stripeRefundId: "" }],
    ["no record of which answer its screen showed", { ...undo, answerId: undefined }],
    ["an answer it does not know", { ...undo, answer: "resend" }],
    ["a field it does not know", { ...undo, amountCents: 100 }],
  ])("refuses an Undo with %s", async (_label, body) => {
    expect((await post(body)).status).toBe(400);
    expect(mocks.undoDashboardRefundAnswer).not.toHaveBeenCalled();
  });

  it("answers a refusal with its own status and sentence, and anything else with a plain 500", async () => {
    mocks.undoDashboardRefundAnswer.mockRejectedValueOnce(new DeadCardRefundActionError("There is nothing to undo.", 409));
    const refused = await post(undo);
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toEqual({ error: "There is nothing to undo." });
    mocks.undoDashboardRefundAnswer.mockRejectedValueOnce(new Error("connection reset"));
    expect((await post(undo)).status).toBe(500);
  });
});
