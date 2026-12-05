import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  contentAdminSession,
  financeAdminSession,
  readOnlyAdminSession,
} from "./helpers/admin-area-gate-sessions";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  requireActiveSessionUser: vi.fn(),
  getMemberCreditBalance: vi.fn(),
  getAdminMemberCreditHistory: vi.fn(),
  getPendingAdminAdjustmentRequests: vi.fn(),
  createAdminAdjustmentRequest: vi.fn(),
  reviewAdminAdjustmentRequest: vi.fn(),
  getClientIp: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: mocks.auth,
}));

vi.mock("@/lib/session-guards", async () => ({
  requireAdmin: (await import("./helpers/require-admin-mock"))
    .evaluateRequireAdminMock,
  requireActiveSessionUser: mocks.requireActiveSessionUser,
}));

vi.mock("@/lib/member-credit", () => ({
  getMemberCreditBalance: mocks.getMemberCreditBalance,
  getAdminMemberCreditHistory: mocks.getAdminMemberCreditHistory,
  getPendingAdminAdjustmentRequests: mocks.getPendingAdminAdjustmentRequests,
  createAdminAdjustmentRequest: mocks.createAdminAdjustmentRequest,
  reviewAdminAdjustmentRequest: mocks.reviewAdminAdjustmentRequest,
  // #3369: the one home for the account-credit refusal four settlement paths
  // share. Real, not stubbed: the mock must not turn a refusal into a pass.
  requireMemberCreditRecipient: (memberId: string | null) => {
    if (!memberId) throw new Error("no account to credit (#3369)");
    return memberId;
  },
}));

vi.mock("@/lib/rate-limit", () => ({
  getClientIp: mocks.getClientIp,
}));

vi.mock("@/lib/logger", () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  POST as createAdjustmentRequest,
} from "@/app/api/admin/members/[id]/credits/route";
import { PATCH as reviewAdjustmentRequest } from "@/app/api/admin/members/[id]/credits/[requestId]/route";
import {
  expectDefaultInvalidJsonAnswer,
  jsonRequest,
  MALFORMED_JSON_BODY,
} from "./helpers";

// #5407 item 26: both credit routes read the body inside a catch-all that logs
// and answers 500, so a malformed body used to be a 500. It is now the shared
// invalid-JSON 400, answered before anything is written; every other error
// still reaches the catch-all unchanged.
describe("malformed body on the admin credit routes (#5407)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(financeAdminSession);
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.getClientIp.mockReturnValue("127.0.0.1");
  });

  it("answers a malformed POST body with the shared 400 and creates no request", async () => {
    const response = await createAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits", MALFORMED_JSON_BODY),
      { params: Promise.resolve({ id: "member-1" }) },
    );

    await expectDefaultInvalidJsonAnswer(response);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("answers a malformed PATCH body with the shared 400 and reviews nothing", async () => {
    const response = await reviewAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits/req-1", MALFORMED_JSON_BODY, {
        method: "PATCH",
      }),
      { params: Promise.resolve({ id: "member-1", requestId: "req-1" }) },
    );

    await expectDefaultInvalidJsonAnswer(response);
    expect(mocks.reviewAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("keeps the schema answer for a well-formed PATCH body of the wrong shape", async () => {
    const response = await reviewAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits/req-1", { decision: "MAYBE" }, {
        method: "PATCH",
      }),
      { params: Promise.resolve({ id: "member-1", requestId: "req-1" }) },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "Validation failed" });
    expect(mocks.reviewAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("still answers an unexpected failure through the catch-all 500", async () => {
    mocks.reviewAdminAdjustmentRequest.mockRejectedValue(new Error("db down"));

    const response = await reviewAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits/req-1", { decision: "APPROVE" }, {
        method: "PATCH",
      }),
      { params: Promise.resolve({ id: "member-1", requestId: "req-1" }) },
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Failed to review adjustment request" });
  });

  it("applies a valid PATCH body as before", async () => {
    mocks.reviewAdminAdjustmentRequest.mockResolvedValue({ decision: "APPROVE" });
    mocks.getMemberCreditBalance.mockResolvedValue(2500);

    const response = await reviewAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits/req-1", { decision: "APPROVE" }, {
        method: "PATCH",
      }),
      { params: Promise.resolve({ id: "member-1", requestId: "req-1" }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      success: true,
      balanceCents: 2500,
      message: "Adjustment approved and applied",
    });
  });

  it("passes the different-money confirmation through the approval route used by the browser and MCP", async () => {
    const ownMoneyConfirmation = { confirmed: true, snapshot: "a".repeat(64) };
    mocks.reviewAdminAdjustmentRequest.mockResolvedValue({ decision: "APPROVE" });
    mocks.getMemberCreditBalance.mockResolvedValue(2500);
    const response = await reviewAdjustmentRequest(
      jsonRequest("/api/admin/members/member-1/credits/req-1", { decision: "APPROVE", ownMoneyConfirmation }, { method: "PATCH" }),
      { params: Promise.resolve({ id: "member-1", requestId: "req-1" }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.reviewAdminAdjustmentRequest).toHaveBeenCalledWith("member-1", "req-1", "APPROVE", financeAdminSession.user.id, "127.0.0.1", ownMoneyConfirmation);
  });
});

describe("admin member credit routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mocks.auth.mockResolvedValue({
      user: { id: "admin-1", role: "ADMIN", accessRoles: [{ role: "ADMIN" }] },
    });
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.getClientIp.mockReturnValue("127.0.0.1");
  });

  it("requires an idempotency key when creating an adjustment request", async () => {
    const request = new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amountCents: 2500,
        description: "Goodwill credit",
      }),
    });

    const response = await createAdjustmentRequest(request, {
      params: Promise.resolve({ id: "member-1" }),
    });

    expect(response.status).toBe(400);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("rejects a positive grant that names no account, and a deduction that names one", async () => {
    const positive = new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountCents: 2500,
        description: "Goodwill credit",
        idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
      }),
    });
    const negative = new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountCents: -2500,
        description: "Correction",
        idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
        grantAccount: "GOODWILL",
      }),
    });
    expect((await createAdjustmentRequest(positive, { params: Promise.resolve({ id: "member-1" }) })).status).toBe(400);
    expect((await createAdjustmentRequest(negative, { params: Promise.resolve({ id: "member-1" }) })).status).toBe(400);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("returns 409 when the same key is reused for a different account", async () => {
    const { MemberCreditValidationError, ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT } = await import("@/lib/policies/member-credit");
    mocks.createAdminAdjustmentRequest.mockRejectedValue(new MemberCreditValidationError(ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT));
    const request = new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        amountCents: 2500,
        description: "Goodwill credit",
        idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
        grantAccount: "MEMBER_OWN_MONEY",
        ownMoneyReceiptAccount: "MEMBER_RECEIPTS_BANK",
      }),
    });
    const response = await createAdjustmentRequest(request, { params: Promise.resolve({ id: "member-1" }) });
    expect(response.status).toBe(409);
  });

  // #5527: a member's own money names where it arrived, and the route passes that, not the note account.
  it("forwards where a member's own money arrived, and refuses own money that does not say", async () => {
    const post = (body: Record<string, unknown>) => createAdjustmentRequest(new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
      body: JSON.stringify({ amountCents: 2500, description: "Paid twice", idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", ...body }),
    }), { params: Promise.resolve({ id: "member-1" }) });
    mocks.createAdminAdjustmentRequest.mockResolvedValue({ request: { id: "req-1", status: "PENDING" }, replayed: false });

    expect((await post({ grantAccount: "MEMBER_OWN_MONEY", ownMoneyReceiptAccount: "STRIPE_BANK" })).status).toBe(200);
    expect(mocks.createAdminAdjustmentRequest).toHaveBeenCalledWith(
      "member-1", 2500, "Paid twice", "admin-1", "9a13b0af-7ffc-451b-a50b-81f6fb8630f4", { ownMoneyReceiptAccount: "STRIPE_BANK" }, "127.0.0.1",
    );
    mocks.createAdminAdjustmentRequest.mockClear();
    expect((await post({ grantAccount: "MEMBER_OWN_MONEY" })).status).toBe(400);
    expect((await post({ grantAccount: "GOODWILL", ownMoneyReceiptAccount: "STRIPE_BANK" })).status).toBe(400);
    expect((await post({ amountCents: -2500, ownMoneyReceiptAccount: "STRIPE_BANK" })).status).toBe(400);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("passes the idempotency key through and returns replay metadata", async () => {
    mocks.createAdminAdjustmentRequest.mockResolvedValue({
      request: {
        id: "req-1",
        status: "PENDING",
      },
      replayed: true,
    });

    const request = new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "127.0.0.1",
      },
      body: JSON.stringify({
        amountCents: 2500,
        description: "Goodwill credit",
        idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
        grantAccount: "GOODWILL",
      }),
    });

    const response = await createAdjustmentRequest(request, {
      params: Promise.resolve({ id: "member-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(mocks.createAdminAdjustmentRequest).toHaveBeenCalledWith(
      "member-1",
      2500,
      "Goodwill credit",
      "admin-1",
      "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
      "GOODWILL",
      "127.0.0.1"
    );
    expect(body).toMatchObject({
      success: true,
      requestId: "req-1",
      requestStatus: "PENDING",
      replayed: true,
    });
  });
});

// ---------------------------------------------------------------------------
// Per-area gate (#2921 / the fork PR #2949 shape). The POST declares
// `{ area: "finance", level: "edit" }`. Before the sweep the mock never received
// it, so this route was exercised only as "is this person in the admin portal",
// and moving the literal to `{ area: "overview", level: "view" }` — the exact
// downgrade that left 83 tests green on #2949 — would not have been noticed here.
// ---------------------------------------------------------------------------
describe("per-area gate on POST /api/admin/members/[id]/credits (#2921)", () => {
  function creditRequest() {
    return new NextRequest(
      "http://localhost/api/admin/members/member-1/credits",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "127.0.0.1",
        },
        body: JSON.stringify({
          amountCents: 2500,
          description: "Goodwill credit",
          idempotencyKey: "9a13b0af-7ffc-451b-a50b-81f6fb8630f4",
          grantAccount: "GOODWILL",
        }),
      },
    );
  }

  const routeParams = { params: Promise.resolve({ id: "member-1" }) };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.getClientIp.mockReturnValue("127.0.0.1");
    mocks.createAdminAdjustmentRequest.mockResolvedValue({
      request: { id: "req-1", status: "PENDING" },
      replayed: false,
    });
  });

  it("refuses a view-only admin, so the level half of finance:edit is real", async () => {
    mocks.auth.mockResolvedValue(readOnlyAdminSession);

    const response = await createAdjustmentRequest(creditRequest(), routeParams);

    expect(response.status).toBe(403);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("refuses an admin with no finance access, so the area half is real", async () => {
    mocks.auth.mockResolvedValue(contentAdminSession);

    const response = await createAdjustmentRequest(creditRequest(), routeParams);

    expect(response.status).toBe(403);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("admits a finance-editing admin, so the gate is not simply shut", async () => {
    mocks.auth.mockResolvedValue(financeAdminSession);

    const response = await createAdjustmentRequest(creditRequest(), routeParams);

    expect(response.status).toBe(200);
    expect(mocks.createAdminAdjustmentRequest).toHaveBeenCalled();
  });
});

// #5204: Convert on the unallocated-payments queue is this POST naming the Xero
// overpayment or prepayment. Seeing a member's credit (and a conversion waiting
// for its second officer) needs finance view; converting needs finance edit.
describe("converting a Xero overpayment through POST /api/admin/members/[id]/credits (#5204)", () => {
  const routeParams = { params: Promise.resolve({ id: "member-1" }) };
  const convert = (body: Record<string, unknown> = {}) =>
    new NextRequest("http://localhost/api/admin/members/member-1/credits", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "127.0.0.1" },
      body: JSON.stringify({
        amountCents: 4_000,
        description: "Overpaid subscription",
        idempotencyKey: "3e6f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b",
        xeroCashCreditId: "cash-row",
        ...body,
      }),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveSessionUser.mockResolvedValue(null);
    mocks.getClientIp.mockReturnValue("127.0.0.1");
    mocks.createAdminAdjustmentRequest.mockResolvedValue({ request: { id: "req-1", status: "PENDING" }, replayed: false });
  });

  it("lets a finance editor convert, naming the document and no account", async () => {
    mocks.auth.mockResolvedValue(financeAdminSession);
    const response = await createAdjustmentRequest(convert(), routeParams);
    expect(response.status).toBe(200);
    expect(mocks.createAdminAdjustmentRequest).toHaveBeenCalledWith(
      "member-1", 4_000, "Overpaid subscription", expect.any(String), "3e6f1a2b-4c5d-4e6f-8a9b-0c1d2e3f4a5b",
      { xeroCashCreditId: "cash-row" }, "127.0.0.1",
    );
  });

  it("refuses Convert to a finance viewer and to an admin with no finance access", async () => {
    for (const session of [readOnlyAdminSession, contentAdminSession]) {
      mocks.auth.mockResolvedValue(session);
      expect((await createAdjustmentRequest(convert(), routeParams)).status).toBe(403);
    }
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("refuses a conversion that deducts or names a grant account, before anything is written", async () => {
    mocks.auth.mockResolvedValue(financeAdminSession);
    expect((await createAdjustmentRequest(convert({ amountCents: -4_000 }), routeParams)).status).toBe(400);
    expect((await createAdjustmentRequest(convert({ grantAccount: "MEMBER_OWN_MONEY" }), routeParams)).status).toBe(400);
    expect(mocks.createAdminAdjustmentRequest).not.toHaveBeenCalled();
  });

  it("answers a refused conversion with its reason", async () => {
    const { MemberCreditValidationError } = await import("@/lib/policies/member-credit");
    mocks.auth.mockResolvedValue(financeAdminSession);
    mocks.createAdminAdjustmentRequest.mockRejectedValue(new MemberCreditValidationError("Only $30.00 of this overpayment is left to convert."));
    const response = await createAdjustmentRequest(convert(), routeParams);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Only $30.00 of this overpayment is left to convert." });
  });
});
