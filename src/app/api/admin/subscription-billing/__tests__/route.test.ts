import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  heldCents: vi.fn(async () => new Map<string, number>()),
  SubscriptionBillingError: class SubscriptionBillingError extends Error {},
  requireAdmin: vi.fn(),
  buildPreview: vi.fn(),
  confirmPreview: vi.fn(),
  reconcile: vi.fn(),
  enqueue: vi.fn(),
  excludeInvoice: vi.fn(),
  audit: vi.fn(),
  revalidatePath: vi.fn(),
  charges: { findMany: vi.fn(), count: vi.fn() },
  exceptions: { findMany: vi.fn() },
  settings: { findUnique: vi.fn(), upsert: vi.fn() },
  familyGroup: { findUnique: vi.fn() },
  familyMarker: { findFirst: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
  transaction: vi.fn(),
  clubTimeSettings: { findUnique: vi.fn() },
  clubFinancialYearEndMonth: vi.fn(),
  closeAlreadyPaid: vi.fn(),
}));

vi.mock("@/lib/xero-invoicing-guard", () =>
  import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"),
);
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/membership-subscription-billing", () => ({
  buildSubscriptionBillingPreview: mocks.buildPreview,
  confirmSubscriptionBillingPreview: mocks.confirmPreview,
  reconcileSubscriptionBillingExceptions: mocks.reconcile,
  SubscriptionBillingError: mocks.SubscriptionBillingError,
}));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), warn: vi.fn() },
}));
vi.mock("@/lib/xero-subscription-invoices", () => ({ enqueueMembershipSubscriptionChargeOperation: mocks.enqueue }));
vi.mock("@/lib/subscription-other-live-invoice", () => ({ excludeOtherSubscriptionInvoice: mocks.excludeInvoice }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/member-money", () => ({ readSubscriptionHeldCents: mocks.heldCents }));
// #4098: the close's own guards are pinned in its service test; the route owns
// the edit guard, the payload schema and the error mapping.
vi.mock("@/lib/membership-subscription-charge-close", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/membership-subscription-charge-close")),
  closeAlreadyPaidSubscriptionCharge: mocks.closeAlreadyPaid,
}));
// REFRESH_PREVIEW resolves the club's financial year-end before reconciling, so
// the reconcile transaction is never the thing that reads settings or calls Xero
// under the season's advisory lock (#3116). Mocked here because the real module
// reaches Prisma and the provider, neither of which this route test stands up.
vi.mock("@/lib/financial-year-server", () => ({
  clubFinancialYearEndMonth: mocks.clubFinancialYearEndMonth,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    membershipSubscriptionCharge: mocks.charges,
    membershipBillingException: mocks.exceptions,
    membershipSubscriptionBillingSettings: mocks.settings,
    familyGroup: mocks.familyGroup,
    familyGroupSeasonInvoiceMarker: mocks.familyMarker,
    clubTimeSettings: mocks.clubTimeSettings,
    $transaction: mocks.transaction,
  },
}));

import { setXeroInvoicingEnabled } from "@/lib/__tests__/helpers/xero-invoicing-guard-mock";
import {
  SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE,
  SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE,
  XERO_SWITCHED_OFF_DURING_CONFIRM_MESSAGE,
  XeroInvoicingOffError,
} from "@/lib/xero-invoicing-off";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { ENVIRONMENT_CLUB_ZONE } from "@/lib/__tests__/helpers/environment-club-zone";
import { GET, POST } from "@/app/api/admin/subscription-billing/route";

const preview = {
  seasonYear: 2026,
  decisionDate: "2026-07-13",
  dueDays: 30,
  scopeMemberIds: null,
  entries: [],
  exceptions: [],
  alreadyCoveredMemberIds: [],
  exemptMemberIds: [],
  exemptMembers: [],
  alreadyInvoiced: [],
  alreadyInvoicedFamilies: [],
  ungroupedCategoryMembers: [],
  totalCents: 0,
  confirmationToken: "a".repeat(64),
  uncheckedForOtherInvoices: 0,
  couldNotCheckForOtherInvoices: [],
};

function request(body: unknown) {
  return new NextRequest("http://localhost/api/admin/subscription-billing", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("admin subscription billing route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "admin-1" } } });
    mocks.buildPreview.mockResolvedValue(preview);
    mocks.confirmPreview.mockResolvedValue({ chargeIds: ["charge-1"], exceptionCount: 0 });
    mocks.reconcile.mockResolvedValue({ resolvedCount: 0 });
    mocks.clubFinancialYearEndMonth.mockResolvedValue(3);
    mocks.enqueue.mockResolvedValue({ queueOperationId: "op-1", message: "queued" });
    mocks.charges.findMany.mockResolvedValue([]);
    mocks.exceptions.findMany.mockResolvedValue([]);
    mocks.settings.findUnique.mockResolvedValue(null);
    mocks.familyGroup.findUnique.mockResolvedValue({ id: "family-1" });
    mocks.familyMarker.findFirst.mockResolvedValue(null);
    mocks.familyMarker.create.mockResolvedValue({ id: "marker-1" });
    mocks.familyMarker.updateMany.mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({ membershipSubscriptionBillingSettings: mocks.settings, familyGroupSeasonInvoiceMarker: mocks.familyMarker }));
  });

  it("requires finance-view permission for previews", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    expect(response.status).toBe(200);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "view" } });
  });

  it.each([
    [3, 2026],
    [6, 2025],
    [12, 2026],
  ])(
    "with no seasonYear, previews the decision date's season under a year-end of month %i (#5259)",
    async (yearEndMonth, seasonYear) => {
      // 15 June 2026: inside season 2026 for a March or December club, and the
      // last month of season 2025 for a June club, which the Subscriptions
      // screen now selects too.
      mocks.clubFinancialYearEndMonth.mockResolvedValue(yearEndMonth);
      const response = await GET(
        new NextRequest("http://localhost/api/admin/subscription-billing?decisionDate=2026-06-15"),
      );
      expect(response.status).toBe(200);
      expect(mocks.buildPreview).toHaveBeenCalledWith(
        expect.objectContaining({ seasonYear }),
      );
    },
  );

  it("returns the default 30 due days with preview and visible queues", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    await expect(response.json()).resolves.toMatchObject({ preview, charges: [], exceptions: [], settings: { invoiceDueDays: 30 } });
  });

  it("preserves typed billing guidance but hides unexpected preview errors", async () => {
    mocks.buildPreview.mockRejectedValueOnce(
      new mocks.SubscriptionBillingError(
        "Decision date must fall within membership year 2026."
      )
    );
    const domainResponse = await GET(
      new NextRequest(
        "http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"
      )
    );
    expect(domainResponse.status).toBe(409);
    await expect(domainResponse.json()).resolves.toEqual({
      error: "Decision date must fall within membership year 2026.",
    });

    mocks.buildPreview.mockRejectedValueOnce(
      new Error('password authentication failed for user "app_rw"')
    );
    const unexpectedResponse = await GET(
      new NextRequest(
        "http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"
      )
    );
    expect(unexpectedResponse.status).toBe(500);
    await expect(unexpectedResponse.json()).resolves.toEqual({
      error: "Could not build subscription billing preview.",
    });
  });

  it("deduplicates a persisted exception already present in the current preview", async () => {
    mocks.buildPreview.mockResolvedValue({
      ...preview,
      exceptions: [{ fingerprint: "same", message: "Current exception" }],
    });
    mocks.exceptions.findMany.mockResolvedValue([
      { id: "persisted-same", fingerprint: "same", message: "Current exception" },
      { id: "persisted-other", fingerprint: "other", message: "Earlier exception" },
    ]);
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    await expect(response.json()).resolves.toMatchObject({
      exceptions: [{ id: "persisted-other", fingerprint: "other" }],
    });
  });

  it("rejects an annual run without the literal explicit confirmation", async () => {
    const response = await POST(request({
      action: "CONFIRM_ANNUAL_BATCH", seasonYear: 2026, decisionDate: "2026-07-13",
      confirmationToken: "a".repeat(64), confirmed: false,
    }));
    expect(response.status).toBe(400);
    expect(mocks.confirmPreview).not.toHaveBeenCalled();
  });

  it("rejects a stale preview and creates no charge or provider work", async () => {
    const response = await POST(request({
      action: "CONFIRM_ANNUAL_BATCH", seasonYear: 2026, decisionDate: "2026-07-13",
      confirmationToken: "b".repeat(64), confirmed: true,
    }));
    expect(response.status).toBe(409);
    expect(mocks.confirmPreview).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("confirms the unchanged snapshot and reports durable queue feedback", async () => {
    const response = await POST(request({
      action: "CONFIRM_ANNUAL_BATCH", seasonYear: 2026, decisionDate: "2026-07-13",
      confirmationToken: "a".repeat(64), confirmed: true,
    }));
    expect(response.status).toBe(200);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(mocks.confirmPreview).toHaveBeenCalledWith(expect.objectContaining({ source: "ANNUAL_BATCH", confirmedByMemberId: "admin-1" }));
    expect(mocks.enqueue).toHaveBeenCalledWith("charge-1", { createdByMemberId: "admin-1" });
    // The page's file path: under the hub since C5 (#4802), whichever URL serves it.
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/finance/subscriptions");
  });

  it("updates due days and audits the finance mutation", async () => {
    const response = await POST(request({ action: "UPDATE_SETTINGS", invoiceDueDays: 45 }));
    expect(response.status).toBe(200);
    expect(mocks.settings.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ invoiceDueDays: 45 }) }));
    // A plain due-days save never writes the family billing mode.
    expect(mocks.settings.upsert.mock.calls[0][0].update.familyBillingMode).toBeUndefined();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "membership-subscription-billing.settings.update" }), expect.anything());
  });

  it("defaults the family billing mode in the preview settings", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    await expect(response.json()).resolves.toMatchObject({ settings: { familyBillingMode: "BILL_FAMILY_VIA_BILLING_MEMBER" } });
  });

  it("persists and audits the family billing mode when provided", async () => {
    const response = await POST(request({ action: "UPDATE_SETTINGS", invoiceDueDays: 30, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" }));
    expect(response.status).toBe(200);
    expect(mocks.settings.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ invoiceDueDays: 30, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" }),
      create: expect.objectContaining({ id: "default", familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ details: JSON.stringify({ invoiceDueDays: 30, familyBillingMode: "BILL_MEMBERS_INDIVIDUALLY" }) }),
      expect.anything(),
    );
  });

  it("rejects an invalid family billing mode", async () => {
    const response = await POST(request({ action: "UPDATE_SETTINGS", invoiceDueDays: 30, familyBillingMode: "NONSENSE" }));
    expect(response.status).toBe(400);
    expect(mocks.settings.upsert).not.toHaveBeenCalled();
  });

  it("queues email/invoice retry without creating provider work inline", async () => {
    const response = await POST(request({ action: "RETRY_CHARGE", chargeId: "charge-1" }));
    expect(response.status).toBe(200);
    expect(mocks.enqueue).toHaveBeenCalledWith("charge-1", { createdByMemberId: "admin-1" });
  });

  it("does not return unexpected provider queue details from a billing action", async () => {
    mocks.enqueue.mockRejectedValueOnce(
      new Error("Xero tenant secret-tenant-id rejected the invoice")
    );
    const response = await POST(
      request({ action: "RETRY_CHARGE", chargeId: "charge-1" })
    );
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Subscription billing action failed.",
    });
  });

  it("returns the guard response before reading any billing data", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing"));
    expect(response.status).toBe(403);
    expect(mocks.buildPreview).not.toHaveBeenCalled();
  });

  // #2148 (D2 / constraint 3): the read-only GET must never reconcile.
  it("the finance-view GET never reconciles (no mutation)", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    expect(response.status).toBe(200);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  it("REFRESH_PREVIEW is finance-edit gated, reconciles, and returns the refreshed billing data", async () => {
    mocks.reconcile.mockResolvedValue({ resolvedCount: 3 });
    const response = await POST(request({ action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: "2026-07-13" }));
    expect(response.status).toBe(200);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    // The year-end is resolved HERE and handed to reconcile, so the reconcile
    // transaction never resolves it under the season's advisory lock (#3116).
    expect(mocks.reconcile).toHaveBeenCalledWith({ seasonYear: 2026, decisionDate: expect.any(Date), yearEndMonth: 3, format: CLUB_FORMAT_TEST, xeroInvoicingOff: false });
    expect(mocks.clubFinancialYearEndMonth).toHaveBeenCalled();
    const body = await response.json();
    expect(body).toMatchObject({ success: true, reconciledCount: 3, preview, settings: { invoiceDueDays: 30 } });
    // Audits the reconciliation when it resolved rows.
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "membership-subscription-billing.reconcile" }),
    );
  });

  it("REFRESH_PREVIEW skips the audit log when nothing was reconciled", async () => {
    mocks.reconcile.mockResolvedValue({ resolvedCount: 0 });
    const response = await POST(request({ action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: "2026-07-13" }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ success: true, reconciledCount: 0 });
    expect(mocks.audit).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "membership-subscription-billing.reconcile" }),
    );
  });

  // #5458: the refresh waits on the season key behind a confirm. Losing that
  // wait rolled its transaction back, so the officer is told to retry, and the
  // route records and reloads nothing.
  it.each(["P2028", "P2034"])("REFRESH_PREVIEW answers 503 with a retry message when the reconcile loses the wait (%s)", async (code) => {
    mocks.reconcile.mockRejectedValue(Object.assign(new Error("Transaction API error"), { code }));
    const response = await POST(request({ action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: "2026-07-13" }));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.error).toMatch(/Nothing was changed; try again/);
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.buildPreview).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  // #4519: the last is a deadlock with a cancellation, lost by the raw `FOR SHARE` read of the billed members.
  it.each([
    ["the wait", { code: "P2028" }],
    ["a deadlock", { code: "P2034" }],
    ["a deadlock in a raw statement", { code: "P2010", meta: { driverAdapterError: { cause: { originalCode: "40P01", kind: "TransactionWriteConflict" } } } }],
  ])("CONFIRM_ANNUAL_BATCH answers 503 when the confirm transaction loses %s, and queues nothing (#5458)", async (_name, lost) => {
    mocks.confirmPreview.mockRejectedValue(Object.assign(new Error("Transaction API error"), lost));
    const response = await POST(request({ action: "CONFIRM_ANNUAL_BATCH", seasonYear: 2026, decisionDate: "2026-07-13", confirmationToken: preview.confirmationToken, confirmed: true }));
    expect(response.status).toBe(503);
    expect((await response.json()).error).toMatch(/Nothing was changed; try again/);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("REFRESH_PREVIEW still answers 500 for a reconcile failure that is not contention", async () => {
    mocks.reconcile.mockRejectedValue(new Error("boom"));
    const response = await POST(request({ action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: "2026-07-13" }));
    expect(response.status).toBe(500);
  });

  it("REFRESH_PREVIEW rejects a malformed decision date", async () => {
    const response = await POST(request({ action: "REFRESH_PREVIEW", seasonYear: 2026, decisionDate: "13-07-2026" }));
    expect(response.status).toBe(400);
    expect(mocks.reconcile).not.toHaveBeenCalled();
  });

  // #2161 (D2): mark/unmark family invoice markers.
  it("MARK_FAMILY_INVOICED is finance-edit gated, creates a marker, and audits", async () => {
    const response = await POST(request({ action: "MARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1", note: "  INV-9  " }));
    expect(response.status).toBe(200);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    // The note is trimmed before persistence.
    expect(mocks.familyMarker.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ familyGroupId: "family-1", seasonYear: 2026, note: "INV-9", markedByMemberId: "admin-1" }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "membership-subscription-billing.mark-family" }));
  });

  it("MARK_FAMILY_INVOICED is idempotent — an already-active marker is a no-op success (no create, no audit)", async () => {
    mocks.familyMarker.findFirst.mockResolvedValue({ id: "existing-marker" });
    const response = await POST(request({ action: "MARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1" }));
    expect(response.status).toBe(200);
    expect(mocks.familyMarker.create).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "membership-subscription-billing.mark-family" }));
  });

  it("MARK_FAMILY_INVOICED returns 404 for an unknown family group", async () => {
    mocks.familyGroup.findUnique.mockResolvedValue(null);
    const response = await POST(request({ action: "MARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "ghost" }));
    expect(response.status).toBe(404);
    expect(mocks.familyMarker.create).not.toHaveBeenCalled();
  });

  it("requires finance edit to exclude another invoice and supplies the signed-in officer", async () => {
    const body = { action: "EXCLUDE_OTHER_INVOICE", seasonYear: 2026, memberId: "member-1", invoiceId: "invoice-1" };
    mocks.requireAdmin.mockResolvedValueOnce({ ok: false, response: new NextResponse(null, { status: 403 }) });
    expect((await POST(request(body))).status).toBe(403);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(mocks.excludeInvoice).not.toHaveBeenCalled();
    expect((await POST(request(body))).status).toBe(200);
    expect(mocks.excludeInvoice).toHaveBeenCalledWith(body, "admin-1");
  });

  it("UNMARK_FAMILY_INVOICED releases the active marker and audits", async () => {
    const response = await POST(request({ action: "UNMARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1" }));
    expect(response.status).toBe(200);
    expect(mocks.familyMarker.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { familyGroupId: "family-1", seasonYear: 2026, releasedAt: null },
      data: expect.objectContaining({ releasedByMemberId: "admin-1" }),
    }));
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ action: "membership-subscription-billing.unmark-family" }));
  });

  it("UNMARK_FAMILY_INVOICED is idempotent — releasing an unmarked family is a no-op success (no audit)", async () => {
    mocks.familyMarker.updateMany.mockResolvedValue({ count: 0 });
    const response = await POST(request({ action: "UNMARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1" }));
    expect(response.status).toBe(200);
    expect(mocks.audit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "membership-subscription-billing.unmark-family" }));
  });

  it("CLOSE_ALREADY_PAID passes the charge, the trimmed reason and the officer, and refreshes the pages", async () => {
    mocks.closeAlreadyPaid.mockResolvedValue({ closed: true, message: "Charge closed as already paid. No Xero invoice will be raised for it." });
    const response = await POST(request({ action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "  Paid in cash  " }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      closed: true,
      message: "Charge closed as already paid. No Xero invoice will be raised for it.",
    });
    expect(mocks.closeAlreadyPaid).toHaveBeenCalledWith({ chargeId: "charge-1", reason: "Paid in cash", actorMemberId: "admin-1" });
    // The page's file path: under the hub since C5 (#4802), whichever URL serves it.
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/finance/subscriptions");
  });

  it("CLOSE_ALREADY_PAID returns an idempotent repeat as a success", async () => {
    mocks.closeAlreadyPaid.mockResolvedValue({ closed: false, message: "This charge is already closed as paid." });
    const response = await POST(request({ action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "Paid in cash" }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ success: true, closed: false });
  });

  it.each([
    ["no reason", { action: "CLOSE_ALREADY_PAID", chargeId: "charge-1" }],
    ["a blank reason", { action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "   " }],
    ["an overlong reason", { action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "x".repeat(501) }],
    ["no charge", { action: "CLOSE_ALREADY_PAID", reason: "Paid in cash" }],
    ["an unknown field", { action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "Paid in cash", force: true }],
  ])("CLOSE_ALREADY_PAID rejects %s before closing anything", async (_label, body) => {
    const response = await POST(request(body));
    expect(response.status).toBe(400);
    expect(mocks.closeAlreadyPaid).not.toHaveBeenCalled();
  });

  it.each([404, 409] as const)("CLOSE_ALREADY_PAID maps a %s refusal to its status and message", async (status) => {
    const { CloseAlreadyPaidChargeError } = await import("@/lib/membership-subscription-charge-close");
    mocks.closeAlreadyPaid.mockRejectedValue(new CloseAlreadyPaidChargeError("A covered subscription is no longer paid.", status));
    const response = await POST(request({ action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "Paid in cash" }));
    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toEqual({ error: "A covered subscription is no longer paid." });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("GET returns each charge's active coverage with its subscription status, so the panel offers Close only where it can succeed (#4098)", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    expect(response.status).toBe(200);
    expect(mocks.charges.findMany).toHaveBeenCalledWith(expect.objectContaining({
      include: { coverage: { select: expect.objectContaining({ memberName: true, releasedAt: true, subscription: { select: { status: true } } }) } },
    }));
  });

  it("CLOSE_ALREADY_PAID requires finance edit — a denied guard closes nothing", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    const response = await POST(request({ action: "CLOSE_ALREADY_PAID", chargeId: "charge-1", reason: "Paid in cash" }));
    expect(response.status).toBe(403);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(mocks.closeAlreadyPaid).not.toHaveBeenCalled();
  });

  it("mark/unmark require the edit guard — a denied guard blocks the write", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
    const response = await POST(request({ action: "MARK_FAMILY_INVOICED", seasonYear: 2026, familyGroupId: "family-1" }));
    expect(response.status).toBe(403);
    expect(mocks.familyGroup.findUnique).not.toHaveBeenCalled();
    expect(mocks.familyMarker.create).not.toHaveBeenCalled();
  });
});

// #4986, #4519 (INV-INT-040): with the xeroIntegration module off, nothing can reach
// the Xero outbox from this screen — the worker would not run it, so it would
// wait and go out unchecked the day Xero comes back.
describe("subscription billing with Xero off (#4986)", () => {
  const confirmBody = {
    action: "CONFIRM_ANNUAL_BATCH", seasonYear: 2026, decisionDate: "2026-07-13",
    confirmationToken: "a".repeat(64), confirmed: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    setXeroInvoicingEnabled(false);
    mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "admin-1" } } });
    mocks.buildPreview.mockResolvedValue(preview);
    mocks.confirmPreview.mockResolvedValue({ chargeIds: ["charge-1"], exceptionCount: 0 });
    mocks.enqueue.mockResolvedValue({ queueOperationId: "op-1", message: "queued" });
    mocks.charges.findMany.mockResolvedValue([]);
    mocks.charges.count.mockResolvedValue(2);
    mocks.exceptions.findMany.mockResolvedValue([]);
    mocks.settings.findUnique.mockResolvedValue(null);
  });

  afterEach(() => setXeroInvoicingEnabled(true));

  it("CONFIRM_ANNUAL_BATCH bills in the app only: the charges are confirmed, nothing is queued, and the answer says so (#4519)", async () => {
    const response = await POST(request(confirmBody));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true, chargeIds: ["charge-1"], queued: [],
      message: `1 immutable charge created; 0 exceptions recorded. ${SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE}`,
    });
    expect(mocks.buildPreview).toHaveBeenCalledWith(expect.objectContaining({ xeroInvoicingOff: true }));
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("CONFIRM_ANNUAL_BATCH answers changed, and confirms nothing, when the officer previewed with Xero on (#4519)", async () => {
    mocks.buildPreview.mockResolvedValue({ ...preview, confirmationToken: "b".repeat(64) });
    const response = await POST(request(confirmBody));
    expect(response.status).toBe(409);
    expect(mocks.confirmPreview).not.toHaveBeenCalled();
  });

  it("GET sends each charge's app-only flag and the cash held on it (#4519)", async () => {
    mocks.charges.findMany.mockResolvedValue([{ id: "charge-1", appOnly: true }, { id: "charge-2", appOnly: false }]);
    mocks.heldCents.mockResolvedValue(new Map([["charge-1", 11_500]]));
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    expect((await response.json()).charges).toEqual([{ id: "charge-1", appOnly: true, heldCents: 11_500 }, { id: "charge-2", appOnly: false, heldCents: 0 }]);
  });

  // Review finding: a switch-off racing a confirm that already passed the entry
  // check. The charges are committed, so the answer must not say "refused".
  it("Xero switched off between the check and the enqueue: 200, says the charges wait for Xero", async () => {
    setXeroInvoicingEnabled(true);
    mocks.enqueue.mockRejectedValueOnce(new XeroInvoicingOffError());
    const response = await POST(request(confirmBody));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      chargeIds: ["charge-1"],
      queued: [],
      xeroSwitchedOffDuringConfirm: true,
      message: `1 immutable charge created; 0 exceptions recorded. ${XERO_SWITCHED_OFF_DURING_CONFIRM_MESSAGE}`,
    });
    expect(mocks.confirmPreview).toHaveBeenCalled();
  });

  it("RETRY_CHARGE refuses without queueing", async () => {
    const response = await POST(request({ action: "RETRY_CHARGE", chargeId: "charge-1" }));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE });
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("GET still previews, and reports Xero off with the season's charges waiting for it", async () => {
    const response = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      preview,
      xeroInvoicing: { enabled: false, awaitingXeroCount: 2 },
    });
    expect(mocks.charges.count).toHaveBeenCalledWith({
      where: { seasonYear: 2026, appOnly: false, status: { in: ["QUEUED", "PROCESSING", "INVOICE_CREATED"] } },
    });
    // The preview shows what is owed rather than the unset-mapping exception.
    expect(mocks.buildPreview).toHaveBeenCalledWith(expect.objectContaining({ xeroInvoicingOff: true }));
  });

  it("with Xero on, the same confirm goes through and GET counts nothing (control)", async () => {
    setXeroInvoicingEnabled(true);
    const response = await POST(request(confirmBody));
    expect(response.status).toBe(200);
    expect(mocks.confirmPreview).toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenCalledWith("charge-1", { createdByMemberId: "admin-1" });

    const getResponse = await GET(new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13"));
    await expect(getResponse.json()).resolves.toMatchObject({ xeroInvoicing: { enabled: true, awaitingXeroCount: 0 } });
    expect(mocks.charges.count).not.toHaveBeenCalled();
    expect(mocks.buildPreview).toHaveBeenCalledWith(expect.objectContaining({ xeroInvoicingOff: false }));
  });
});

/*
  CT-4 (#2870), epic #2988 — the default decision date is the CLUB's day.

  Omit `?decisionDate=` and the billing preview is dated "today". Which today
  that is decides which members are already covered, which are due, and
  therefore what a treasurer is about to invoice — so it is a business decision,
  and `INV-CONFIG-002` says a business decision reads the persisted
  `ClubTimeSettings.timeZone` rather than the container's `TZ`.

  The value's SHAPE matters as much as its day. An explicit `?decisionDate=` is
  parsed to a date-only value at UTC midnight, and the default has to be the same
  kind of thing: the billing engine and the `@db.Date` columns it compares
  against both hold UTC midnight as the encoding of a calendar day
  (`INV-DATE-010`). A club-midnight instant would be the previous day once
  narrowed — that is `INV-DATE-026`'s corollary, which is the rule for a bound
  against one of these columns.
*/
describe("subscription billing — the default decision date is the club's day (CT-4, #2870)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdmin.mockResolvedValue({
      ok: true,
      session: { user: { id: "admin-1" } },
    });
    mocks.buildPreview.mockResolvedValue(preview);
    mocks.charges.findMany.mockResolvedValue([]);
    mocks.exceptions.findMany.mockResolvedValue([]);
    mocks.settings.findUnique.mockResolvedValue(null);
    mocks.clubTimeSettings.findUnique.mockResolvedValue({
      timeZone: "America/Denver",
      updatedByMemberId: null,
      updatedAt: new Date(0),
    });
  });

  it("defaults to the club's calendar day, encoded as UTC midnight", async () => {
    // The premise, measured as an ANSWER rather than as a zone identifier. What
    // has to hold for the assertion below to discriminate is that the
    // ENVIRONMENT authority names a different day; comparing the two zone NAMES
    // does not establish that, because two different names can agree
    // (`America/Chicago` gives Denver's answer at this instant) and the check
    // would then pass while the assertion went vacuous.
    const { getTodayDateOnly } = await import("@/lib/date-only");
    expect(
      getTodayDateOnly(ENVIRONMENT_CLUB_ZONE).toISOString(),
      "INV-CONFIG-002: the environment authority now names the same day as the " +
        "persisted club zone, so this default cannot tell which of the two " +
        "produced it. Pick a persisted zone the environment disagrees with.",
    ).not.toBe("2026-06-30T00:00:00.000Z");

    const response = await GET(
      new NextRequest("http://localhost/api/admin/subscription-billing?seasonYear=2026"),
    );
    expect(response.status).toBe(200);

    // The suite runs on the repository's frozen clock, 2026-07-01T00:00:00Z.
    // That is midday on 1 July in New Zealand and still the evening of 30 JUNE
    // in Denver, so the two candidate authorities name different days — which
    // is what makes this assertion worth making.
    const { decisionDate } = mocks.buildPreview.mock.calls[0][0] as {
      decisionDate: Date;
    };
    expect(decisionDate.toISOString()).toBe("2026-06-30T00:00:00.000Z");
  });

  it("leaves an explicitly supplied decision date alone", async () => {
    const response = await GET(
      new NextRequest(
        "http://localhost/api/admin/subscription-billing?seasonYear=2026&decisionDate=2026-07-13",
      ),
    );
    expect(response.status).toBe(200);

    const { decisionDate } = mocks.buildPreview.mock.calls[0][0] as {
      decisionDate: Date;
    };
    expect(decisionDate.toISOString()).toBe("2026-07-13T00:00:00.000Z");
  });
});
