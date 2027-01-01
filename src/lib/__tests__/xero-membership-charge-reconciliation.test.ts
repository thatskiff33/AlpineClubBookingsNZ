import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { Invoice } from "xero-node";

const mocks = vi.hoisted(() => ({
  memberFindUnique: vi.fn(),
  memberFindMany: vi.fn(),
  subscriptionFindUnique: vi.fn(),
  subscriptionFindFirst: vi.fn(),
  subscriptionFindMany: vi.fn(),
  subscriptionCount: vi.fn(async () => 0),
  subscriptionUpsert: vi.fn(),
  subscriptionUpdateMany: vi.fn(),
  subscriptionCreateMany: vi.fn(),
  subscriptionDeleteMany: vi.fn(),
  subscriptionUpdate: vi.fn(),
  objectLinkUpdateMany: vi.fn(),
  objectLinkFindMany: vi.fn(),
  transaction: vi.fn(),
  lockSeason: vi.fn(),
  coverageFindMany: vi.fn(),
  coverageFindFirst: vi.fn(),
  coverageUpdateMany: vi.fn(),
  chargeUpdateMany: vi.fn(),
  getInvoice: vi.fn(),
  getInvoices: vi.fn(),
  getOnlineInvoice: vi.fn(),
  startOperation: vi.fn(),
  completeOperation: vi.fn(),
  enqueueHostingCoverage: vi.fn().mockResolvedValue(0),
  settleHostingCoverage: vi.fn().mockResolvedValue(undefined),
}));

// #4519: which receipts each reverses is proved on PostgreSQL; here, when the sync asks for it.
const receiptMocks = vi.hoisted(() => ({ record: vi.fn(async (_input: unknown) => undefined), settle: vi.fn(async (..._args: unknown[]) => undefined), unsettle: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock("@/lib/subscription-xero-receipts", async (importOriginal) => ({ ...(await importOriginal<object>()), recordSubscriptionInvoicePayments: receiptMocks.record }));
vi.mock("@/lib/subscription-journal-postings", async (importOriginal) => ({ ...(await importOriginal<object>()), postManualSubscriptionReceiptWhenSettled: receiptMocks.settle, reverseUnsettledSubscriptionReceipts: receiptMocks.unsettle }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    member: { findUnique: mocks.memberFindUnique, findMany: mocks.memberFindMany },
    memberSubscription: {
      findUnique: mocks.subscriptionFindUnique,
      findFirst: mocks.subscriptionFindFirst,
      findMany: mocks.subscriptionFindMany,
      upsert: mocks.subscriptionUpsert,
      update: mocks.subscriptionUpdate,
      updateMany: mocks.subscriptionUpdateMany,
      createMany: mocks.subscriptionCreateMany,
      deleteMany: mocks.subscriptionDeleteMany,
    },
    xeroObjectLink: { updateMany: mocks.objectLinkUpdateMany, findMany: mocks.objectLinkFindMany },
    membershipSubscriptionChargeCoverage: {
      findMany: mocks.coverageFindMany,
      findFirst: mocks.coverageFindFirst,
      updateMany: mocks.coverageUpdateMany,
    },
    membershipSubscriptionCharge: { findUnique: vi.fn(async () => null), updateMany: mocks.chargeUpdateMany, findMany: vi.fn(async () => []) },
    // #5190 PR 3: the sweep maps top-up invoices to their adjustments; none here.
    memberSubscriptionAgeUpAdjustment: { findMany: vi.fn(async () => []) },
    // #5190: the sync reads the liability rule strictly; no row is NOT_CHOSEN.
    membershipLockoutSettings: { findUnique: vi.fn(async () => null) },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/member-subscription-defaults", () => ({
  roleNeverRequiresSubscription: vi.fn().mockReturnValue(false),
}));
vi.mock("@/lib/xero-api-client", () => ({
  XeroDailyLimitError: class XeroDailyLimitError extends Error {},
  getAuthenticatedXeroClient: vi.fn().mockResolvedValue({
    tenantId: "tenant-1",
    xero: {
      accountingApi: {
        getInvoice: mocks.getInvoice,
        getInvoices: mocks.getInvoices,
        getOnlineInvoice: mocks.getOnlineInvoice,
      },
    },
  }),
  callXeroApi: vi.fn(async (callback: () => Promise<unknown>) => callback()),
}));
vi.mock("@/lib/xero-sync", () => ({
  buildXeroIdempotencyKey: vi.fn().mockReturnValue("sync-key"),
  startXeroSyncOperation: mocks.startOperation,
  completeXeroSyncOperation: mocks.completeOperation,
  failXeroSyncOperation: vi.fn(),
}));
// #4519: the journal's postings run on PostgreSQL (`subscription-journal-writers.realdb.test.ts`).
vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/logger", () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
// ALP-1396: what each look decides is proved in its own suite; here, when the sync asks for one.
const settleMocks = vi.hoisted(() => ({ row: vi.fn(async (_row: unknown) => undefined), season: vi.fn(async (_seasonYear: number, _look: { pause: () => Promise<void>; askAgain?: object }): Promise<object | null> => ({})) }));
vi.mock("@/lib/subscription-void-cover-settle", () => ({ settleVoidedChargesOfRow: settleMocks.row, settleVoidedChargesOfSeason: settleMocks.season }));
const cursorMocks = vi.hoisted(() => ({ metadata: vi.fn((): object => ({ retryMemberIds: [] })), upsert: vi.fn(async (_input: { metadata?: object }) => undefined) }));
vi.mock("@/lib/xero-sync-cursors", () => ({
  getXeroSyncCursor: vi.fn().mockResolvedValue(null),
  getXeroSyncCursorMetadata: cursorMocks.metadata,
  parseXeroError: vi.fn((error: Error) => error.message),
  throttle: vi.fn().mockResolvedValue(undefined),
  upsertXeroSyncCursor: cursorMocks.upsert,
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueHostingCoverageReevaluationForMember: mocks.enqueueHostingCoverage,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));

import { SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS } from "@/lib/subscription-billing-season-lock";
import {
  checkMembershipStatus,
  flushMemberSubscriptionHistory,
  refreshAllMembershipStatuses,
} from "@/lib/xero-membership-sync";
import type { readReleasedVoidedBills } from "@/lib/subscription-cover-facts";
import { lockSubscriptionCharges, reverseSubscriptionManualReceipt } from "./support/subscription-doors-double";

describe("membership charge reconciliation", () => {
  beforeEach(() => {
    receiptMocks.record.mockClear();
    receiptMocks.settle.mockClear();
    vi.clearAllMocks();
    mocks.memberFindUnique.mockResolvedValue({
      id: "family-member-2",
      role: "USER",
      ageTier: "ADULT",
      xeroContactId: null,
    });
    mocks.subscriptionFindUnique.mockResolvedValue({
      id: "subscription-2",
      status: "UNPAID",
      xeroInvoiceId: "invoice-family",
      xeroInvoiceNumber: "INV-42",
      xeroOnlineInvoiceUrl: "https://in.xero.com/invoice-family",
      paidAt: null,
      chargeCoverage: [
        { charge: { xeroInvoiceId: "invoice-family" } },
      ],
    });
    mocks.startOperation.mockResolvedValue({ id: "operation-1" });
    mocks.subscriptionUpsert.mockResolvedValue({ id: "subscription-2" });
    mocks.subscriptionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.subscriptionCreateMany.mockResolvedValue({ count: 0 });
    mocks.subscriptionFindFirst.mockResolvedValue({
      status: "UNPAID", xeroInvoiceId: "invoice-family", paidAt: null,
      xeroOnlineInvoiceUrl: "https://in.xero.com/invoice-family",
    });
    mocks.coverageFindMany.mockResolvedValue([]);
    mocks.coverageFindFirst.mockResolvedValue(null);
    mocks.coverageUpdateMany.mockResolvedValue({ count: 1 });
    mocks.chargeUpdateMany.mockResolvedValue({ count: 1 });
    mocks.subscriptionUpdate.mockResolvedValue({ id: "subscription-2", voidGeneration: 1 });
    // #2147: releaseVoidedSubscriptionInvoice runs inside prisma.$transaction —
    // pass a tx client exposing the delegates it writes.
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => callback({
      $executeRaw: vi.fn(),
      membershipSubscriptionChargeCoverage: { findFirst: mocks.coverageFindFirst, findMany: vi.fn(async () => [{ chargeId: "charge-1" }]), updateMany: mocks.coverageUpdateMany },
      membershipSubscriptionCharge: { updateMany: mocks.chargeUpdateMany, findMany: vi.fn(async () => []) },
    // #5190 PR 3: the sweep maps top-up invoices to their adjustments; none here.
    memberSubscriptionAgeUpAdjustment: { findMany: vi.fn(async () => []) },
      memberSubscription: {
        count: mocks.subscriptionCount,
        findUnique: mocks.subscriptionFindUnique,
        findMany: vi.fn(async () => []),
        upsert: mocks.subscriptionUpsert,
        update: mocks.subscriptionUpdate,
        updateMany: mocks.subscriptionUpdateMany,
        createMany: mocks.subscriptionCreateMany,
      },
      xeroObjectLink: { updateMany: mocks.objectLinkUpdateMany },
    }));
    mocks.memberFindMany.mockResolvedValue([]);
    mocks.objectLinkFindMany.mockResolvedValue([]);
    mocks.getOnlineInvoice.mockResolvedValue({ body: { onlineInvoices: [{ onlineInvoiceUrl: "https://in.xero.com/invoice-family" }] } });
    mocks.getInvoice.mockResolvedValue({
      body: {
        invoices: [
          {
            invoiceID: "invoice-family",
            invoiceNumber: "INV-42",
            type: Invoice.TypeEnum.ACCREC,
            status: Invoice.StatusEnum.AUTHORISED,
            dueDate: new Date("2099-04-30T00:00:00.000Z"),
          },
        ],
      },
    });
  });

  it("never downgrades a manually marked-paid row lacking a Xero invoice link (#1944)", async () => {
    // A subscription marked paid outside the Xero pipeline carries a
    // manuallyMarkedPaidAt with no xeroInvoiceId. checkMembershipStatus must
    // return the manual PAID as-is and touch neither the local row nor Xero.
    mocks.subscriptionFindUnique.mockResolvedValue({
      id: "sub-manual",
      status: "PAID",
      manuallyMarkedPaidAt: new Date("2026-05-01T00:00:00.000Z"),
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      xeroOnlineInvoiceUrl: null,
      paidAt: new Date("2026-05-01T00:00:00.000Z"),
      chargeCoverage: [],
    });

    const result = await checkMembershipStatus("family-member-2", 2026);

    expect(result.status).toBe("PAID");
    expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
    expect(mocks.getInvoice).not.toHaveBeenCalled();
    expect(mocks.getInvoices).not.toHaveBeenCalled();
    expect(mocks.startOperation).not.toHaveBeenCalled();
  });

  it("releases a voided invoice: nulls the link, marks the charge VOIDED, bumps voidGeneration (#2147)", async () => {
    // The member's covering invoice is voided in Xero. checkMembershipStatus
    // must set NOT_INVOICED (no longer locked out), release the active coverage
    // claim, mark the covering charge VOIDED, and bump voidGeneration.
    mocks.subscriptionFindUnique.mockResolvedValue({
      id: "sub-void",
      status: "UNPAID",
      xeroInvoiceId: "invoice-void",
      xeroInvoiceNumber: "INV-V",
      xeroOnlineInvoiceUrl: "https://in.xero.com/invoice-void",
      paidAt: null,
      chargeCoverage: [{ charge: { xeroInvoiceId: "invoice-void" } }],
    });
    mocks.coverageFindFirst.mockResolvedValue({ id: "cov-void", chargeId: "charge-void" });
    mocks.getInvoice.mockResolvedValue({
      body: { invoices: [{
        invoiceID: "invoice-void",
        invoiceNumber: "INV-V",
        type: Invoice.TypeEnum.ACCREC,
        status: Invoice.StatusEnum.VOIDED,
      }] },
    });

    const result = await checkMembershipStatus("family-member-2", 2026);

    expect(result.status).toBe("NOT_INVOICED");
    // #4519: the invoice's payments come out of the journal before its season can be billed again.
    expect(receiptMocks.record).toHaveBeenCalledExactlyOnceWith({ tenantId: expect.any(String), invoice: expect.objectContaining({ invoiceID: "invoice-void", status: Invoice.StatusEnum.VOIDED }) });
    expect(receiptMocks.record.mock.invocationCallOrder[0]).toBeLessThan(mocks.coverageUpdateMany.mock.invocationCallOrder[0]!);
    // Coverage claim released, not deleted.
    expect(mocks.coverageUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "cov-void", releasedAt: null },
      data: { releasedAt: expect.any(Date) },
    }));
    // Charge marked VOIDED (kept for audit).
    expect(mocks.chargeUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "charge-void", status: { not: "VOIDED" } },
      data: expect.objectContaining({ status: "VOIDED" }),
    }));
    // voidGeneration bumped so a re-bill mints a new charge.
    expect(mocks.subscriptionUpdate).toHaveBeenCalledWith({
      where: { id: "sub-void" },
      data: { voidGeneration: { increment: 1 } },
    });
    // Subscription invoice link nulled, guarded on the voided invoice id.
    expect(mocks.subscriptionUpdateMany).toHaveBeenCalledWith({
      where: { memberId: "family-member-2", seasonYear: 2026, xeroInvoiceId: { in: ["invoice-void"] } },
      data: {
        status: "NOT_INVOICED",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        xeroOnlineInvoiceUrl: null,
        paidAt: null,
      },
    });
    // No blind PAID/UNPAID write of the voided invoice back onto the row.
    expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledWith(
      "family-member-2",
      expect.any(Object),
      // #3123: the club's day, resolved before the transaction opened.
      expect.any(Date),
      { cause: "SYSTEM_CHANGE" },
    );
    expect(mocks.settleHostingCoverage).toHaveBeenCalledWith({ limit: 50 });
  });

  it("a voided invoice also clears a row left on an other invoice already retired for it, and that invoice's link (ALP-1343)", async () => {
    mocks.subscriptionFindUnique.mockResolvedValue({
      id: "sub-void", status: "UNPAID", xeroInvoiceId: "invoice-void", xeroInvoiceNumber: "INV-V",
      xeroOnlineInvoiceUrl: null, paidAt: null, chargeCoverage: [{ charge: { xeroInvoiceId: "invoice-void" } }],
    });
    mocks.objectLinkFindMany.mockResolvedValue([{ xeroObjectId: "invoice-family-retired" }]);
    mocks.getInvoice.mockResolvedValue({
      body: { invoices: [{ invoiceID: "invoice-void", type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.VOIDED }] },
    });

    await checkMembershipStatus("family-member-2", 2026);

    const gone = { in: ["invoice-void", "invoice-family-retired"] };
    expect(mocks.objectLinkFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ localId: "sub-void", active: false }) }));
    expect(mocks.subscriptionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { memberId: "family-member-2", seasonYear: 2026, xeroInvoiceId: gone },
    }));
    expect(mocks.objectLinkUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ xeroObjectId: gone, active: true }) }));
  });

  it("refreshes a non-recipient family subscription by its immutable charge invoice", async () => {
    const result = await checkMembershipStatus("family-member-2", 2026);

    expect(result).toMatchObject({
      status: "UNPAID",
      xeroInvoiceId: "invoice-family",
    });
    expect(mocks.getInvoice).toHaveBeenCalledWith("tenant-1", "invoice-family");
    expect(mocks.getInvoices).not.toHaveBeenCalled();
    expect(mocks.subscriptionUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          status: "UNPAID",
          xeroInvoiceId: "invoice-family",
          // A write that links a real Xero invoice is authoritative and clears
          // any manual mark-paid provenance, so a row can never read e.g.
          // "UNPAID (manual)" (#1944).
          manuallyMarkedPaidAt: null,
          manuallyMarkedPaidByMemberId: null,
          manualPaymentNote: null,
        }),
      })
    );
  });

  it("takes the hand-recorded cash out with the mark it clears, holding the charges before the subscription's row (#4519)", async () => {
    mocks.subscriptionCount.mockResolvedValueOnce(1);
    await checkMembershipStatus("family-member-2", 2026);
    expect(reverseSubscriptionManualReceipt.mock.calls.map((call) => call[2])).toEqual([{ chargeId: "charge-1", actorMemberId: null }]);
    expect(lockSubscriptionCharges.mock.invocationCallOrder[0]).toBeLessThan(mocks.subscriptionUpsert.mock.invocationCallOrder[0]!);
  });

  it("reverses nothing where no payment was recorded by hand (#4519)", async () => {
    await checkMembershipStatus("family-member-2", 2026);
    expect(reverseSubscriptionManualReceipt).not.toHaveBeenCalled();
  });

  it("keeps a voided bill's season held when its payments could not be taken out (#4519)", async () => {
    mocks.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "invoice-family", type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.VOIDED }] } });
    receiptMocks.record.mockRejectedValueOnce(new Error("the journal refused"));
    await expect(checkMembershipStatus("family-member-2", 2026)).rejects.toThrow("the journal refused");
    expect(mocks.coverageUpdateMany).not.toHaveBeenCalled();
    expect(mocks.subscriptionUpdateMany).not.toHaveBeenCalled();
  });

  it("asks whether a family's marked cash can now be recorded once this member reads PAID, holding the charges, and not before (#4519)", async () => {
    await checkMembershipStatus("family-member-2", 2026);
    expect(receiptMocks.settle).not.toHaveBeenCalled();
    mocks.subscriptionUpsert.mockResolvedValue({ id: "subscription-2", status: "PAID" });
    await checkMembershipStatus("family-member-2", 2026);
    expect(receiptMocks.settle).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), { subscriptionId: "subscription-2", heldChargeIds: ["charge-1"], marking: false });
  });

  it.each<[string, () => void, () => { mock: { invocationCallOrder: number[] } }]>([
    ["reads unpaid on an invoice", () => {}, () => mocks.subscriptionUpsert],
    ["has no invoice in Xero any more", () => { mocks.getInvoice.mockResolvedValue({ body: { invoices: [] } }); }, () => mocks.subscriptionUpdateMany],
    ["has their invoice voided", () => { mocks.getInvoice.mockResolvedValue({ body: { invoices: [{ invoiceID: "invoice-family", type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.VOIDED }] } }); }, () => mocks.subscriptionUpdateMany],
  ])("asks whether a family's marked cash still stands once this member %s, holding the charges first (#4519)", async (_name, given, write) => {
    given();
    await checkMembershipStatus("family-member-2", 2026);
    expect(receiptMocks.unsettle).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), { heldChargeIds: ["charge-1"], actorMemberId: null });
    expect(lockSubscriptionCharges.mock.invocationCallOrder[0]).toBeLessThan(write().mock.invocationCallOrder[0]!);
    expect(write().mock.invocationCallOrder[0]).toBeLessThan(receiptMocks.unsettle.mock.invocationCallOrder[0]!);
  });

  it("preserves a manual mark-paid that lands mid-sync instead of blind-writing NOT_INVOICED (#1944)", async () => {
    // At the guard read the row is not yet manually paid…
    mocks.subscriptionFindUnique
      .mockResolvedValueOnce({
        id: "sub-mid",
        status: "NOT_INVOICED",
        manuallyMarkedPaidAt: null,
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        xeroOnlineInvoiceUrl: null,
        paidAt: null,
      })
      .mockResolvedValueOnce({
        id: "sub-mid",
        status: "NOT_INVOICED",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        xeroOnlineInvoiceUrl: null,
        paidAt: null,
        chargeCoverage: [{ charge: { xeroInvoiceId: "invoice-family" } }],
      })
      .mockResolvedValueOnce({ id: "sub-mid" })
      // …after the write fence skips the row, the surviving read shows the
      // manual PAID that a treasurer recorded during the Xero round-trips.
      .mockResolvedValueOnce({
        status: "PAID",
        paidAt: new Date("2026-07-15T00:00:00.000Z"),
        xeroOnlineInvoiceUrl: null,
      });
    // Xero no longer has the charge invoice, so discovery derives NOT_INVOICED…
    mocks.getInvoice.mockResolvedValue({ body: { invoices: [] } });
    // …but the fenced updateMany matches nothing (the row is now manual-PAID
    // with no invoice link) and create-if-missing hits the existing row.
    mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
    mocks.subscriptionCreateMany.mockResolvedValue({ count: 0 });

    const result = await checkMembershipStatus("family-member-2", 2026);

    expect(result.status).toBe("PAID");
    expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
    expect(mocks.subscriptionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ manuallyMarkedPaidAt: null }, { xeroInvoiceId: { not: null } }],
        }),
        data: expect.objectContaining({ status: "NOT_INVOICED" }),
      })
    );
    expect(mocks.subscriptionCreateMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true })
    );
    expect(mocks.completeOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "operation-1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          nextStatus: "PAID",
          preservedManualPayment: true,
        }),
      })
    );
  });

  it("maps a changed shared paid invoice to every active covered family member", async () => {
    const members = [
      { id: "recipient", email: "recipient@example.test", firstName: "Bill", lastName: "Member", xeroContactId: "contact-1", updatedAt: new Date() },
      { id: "non-recipient", email: "child@example.test", firstName: "Child", lastName: "Member", xeroContactId: null, updatedAt: new Date() },
    ];
    mocks.getInvoices.mockResolvedValue({
      body: { invoices: [{
        invoiceID: "invoice-family",
        contact: { contactID: "contact-1" },
        status: Invoice.StatusEnum.PAID,
        type: Invoice.TypeEnum.ACCREC,
      }] },
    });
    mocks.coverageFindMany.mockResolvedValue(members.map((member) => ({
      charge: { xeroInvoiceId: "invoice-family" },
      subscription: { member },
    })));
    mocks.memberFindMany.mockResolvedValue(members);
    mocks.memberFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      ...members.find((member) => member.id === where.id),
      role: "USER",
      ageTier: "ADULT",
    }));
    mocks.subscriptionFindUnique.mockResolvedValue({
      id: "subscription-family",
      status: "UNPAID",
      xeroInvoiceId: "invoice-family",
      xeroInvoiceNumber: "INV-42",
      xeroOnlineInvoiceUrl: "https://in.xero.com/invoice-family",
      paidAt: null,
      chargeCoverage: [{ charge: { xeroInvoiceId: "invoice-family" } }],
    });
    mocks.getInvoice.mockResolvedValue({
      body: { invoices: [{
        invoiceID: "invoice-family",
        invoiceNumber: "INV-42",
        type: Invoice.TypeEnum.ACCREC,
        status: Invoice.StatusEnum.PAID,
        fullyPaidOnDate: new Date("2026-07-14T00:00:00.000Z"),
      }] },
    });

    const result = await refreshAllMembershipStatuses(2026);

    expect(result).toMatchObject({ affectedMembers: 2, checked: 2, updated: 2, errors: 0 });
    expect(mocks.subscriptionUpsert).toHaveBeenCalledTimes(2);
    for (const member of members) {
      expect(mocks.subscriptionUpsert).toHaveBeenCalledWith(expect.objectContaining({
        where: { memberId_seasonYear: { memberId: member.id, seasonYear: 2026 } },
        update: expect.objectContaining({ status: "PAID", xeroInvoiceId: "invoice-family" }),
      }));
    }
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledTimes(2);
    expect(mocks.settleHostingCoverage).toHaveBeenCalledTimes(2);
  });
});

describe("a voided bill and the member's other invoices (ALP-1396)", () => {
  const YEAR = 2026;
  const line = (accountCode: string, itemCode?: string) => [{ accountCode, itemCode }];
  const listed = (invoiceID: string, over: Partial<Invoice> = {}): Invoice =>
    ({ invoiceID, invoiceNumber: invoiceID, type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.AUTHORISED, date: "2026-06-20", dueDate: "2099-04-30", lineItems: line("203"), ...over });
  const VOIDED = { status: Invoice.StatusEnum.VOIDED };
  /** Credited in full, which Xero shows as paid. */
  const CREDITED = { status: Invoice.StatusEnum.PAID, total: 300, amountCredited: 300 };
  /** Charges the app raised: the invoice id saved on each, if it was, and the reference it gave. */
  let ownCharges: (string | { id: string | null; reference: string })[] = [];
  /** The row's own bills that were voided and let go of it, as each charge keeps them (ALP-1445). */
  type VoidedBill = Awaited<ReturnType<typeof readReleasedVoidedBills>>[number];
  let voidedBills: VoidedBill[] = [];
  const component = (xeroAccountCode: string, xeroItemCode: string | null = null, description = "Adult 2026") => ({ chargedAmountCents: 11_500, xeroAccountCode, xeroItemCode, description });
  const voidedBill = (over: Partial<VoidedBill> = {}): VoidedBill => ({ xeroInvoiceId: "own", seasonYear: YEAR, coveredMonths: 12, chargedAmountCents: 11_500,
    membershipTypeName: "Adult", subscriptionCategoryName: null, xeroAccountCode: "203", xeroItemCode: null, components: [component("203")], ...over });

  beforeEach(async () => {
    vi.clearAllMocks();
    ownCharges = [];
    voidedBills = [];
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.membershipSubscriptionCharge.findMany).mockImplementation((async ({ where }: { where: { status?: string; ageUpAdjustment?: unknown; OR: [{ xeroInvoiceId: { in: string[] } }, { invoiceReference: { in: string[] } }] } }) =>
      where.status === "VOIDED" ? voidedBills : where.ageUpAdjustment ? [] : ownCharges.map((charge) => (typeof charge === "string" ? { xeroInvoiceId: charge, invoiceReference: `of-${charge}` } : { xeroInvoiceId: charge.id, invoiceReference: charge.reference }))
        .filter((charge) => where.OR[0].xeroInvoiceId.in.includes(charge.xeroInvoiceId ?? "") || where.OR[1].invoiceReference.in.includes(charge.invoiceReference))) as never);
    mocks.memberFindUnique.mockResolvedValue({ id: "sam", role: "USER", ageTier: "ADULT", xeroContactId: "sams-contact" });
    mocks.startOperation.mockResolvedValue({ id: "operation-1" });
    mocks.subscriptionUpsert.mockImplementation(async ({ update }: { update: object }) => ({ id: "row", ...update }));
    mocks.subscriptionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.objectLinkFindMany.mockResolvedValue([]);
    mocks.coverageFindFirst.mockResolvedValue(null);
    mocks.getOnlineInvoice.mockResolvedValue({ body: { onlineInvoices: [] } });
    rowNames(null);
  });
  /** No live charge bills the row, so his contact's invoices are searched. */
  const rowNames = (xeroInvoiceId: string | null, charge?: { xeroInvoiceId: string | null; invoiceReference: string }) => mocks.subscriptionFindUnique.mockResolvedValue({ id: "row", status: "NOT_INVOICED", xeroInvoiceId, xeroInvoiceNumber: null, xeroOnlineInvoiceUrl: null, paidAt: null, chargeCoverage: charge ? [{ charge }] : [] });
  /** The invoices a release takes the row off. */
  const rowLeft = () => mocks.subscriptionUpdateMany.mock.calls.flatMap(([{ where }]) => (where.xeroInvoiceId?.in ? [where.xeroInvoiceId.in] : []));
  async function checked(...invoices: Invoice[]) {
    mocks.getInvoices.mockResolvedValue({ body: { invoices } });
    return checkMembershipStatus("sam", YEAR, { yearEndMonth: 3 });
  }

  /** The club's fee schedule also marks a subscription by a code its hut fees share. */
  async function withSharedFeeCode(run: () => Promise<void>, textFallbackEnabled = false) {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.membershipLockoutSettings.findUnique).mockResolvedValue({ useFeeScheduleItemCodes: true, textFallbackEnabled } as never);
    const codes = vi.spyOn(await import("@/lib/xero-mappings"), "getSubscriptionItemCodes").mockResolvedValue(["SHARED"]);
    try {
      await run();
    } finally {
      codes.mockRestore();
      vi.mocked(prisma.membershipLockoutSettings.findUnique).mockResolvedValue(null);
    }
  }

  it("links the live invoice raised later, not the voided one before it on the contact", async () => {
    ownCharges = ["voided"];
    expect(await checked(listed("voided", VOIDED), listed("family"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "family" });
    // Raised by hand and voided: the same.
    ownCharges = [];
    expect(await checked(listed("voided", VOIDED), listed("family"))).toMatchObject({ xeroInvoiceId: "family" });
  });

  it("prefers a hand-made invoice to one the app raised for somebody else's charge", async () => {
    ownCharges = ["anns"];
    expect(await checked(listed("anns"), listed("family"))).toMatchObject({ xeroInvoiceId: "family" });
  });

  it("still sees and releases the void of the invoice the row is on, then links the live one beside it from the same list", async () => {
    rowNames("voided");
    expect(await checked(listed("voided", VOIDED), listed("family"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "family" });
    expect(rowLeft()).toEqual([["voided"]]);
    expect(mocks.subscriptionUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.subscriptionUpsert.mock.invocationCallOrder[0]!);
    expect(mocks.getInvoices).toHaveBeenCalledOnce();
    expect(mocks.completeOperation).toHaveBeenCalledOnce();
  });

  describe("an invoice credited in full, which Xero shows as paid", () => {
    it.each<[string, string | null, Invoice[]]>([
      ["after the voided one", null, [listed("voided", VOIDED), listed("family", CREDITED)]],
      ["before it", null, [listed("family", CREDITED), listed("voided", VOIDED)]],
      ["and the row names it", "family", [listed("voided", VOIDED), listed("family", CREDITED)]],
    ])("beside a voided one, never reads as this member's: %s", async (_name, named, invoices) => {
      rowNames(named);
      expect(await checked(...invoices)).toEqual({ status: "NOT_INVOICED" });
      expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
      expect(rowLeft()).toEqual([named ? ["voided", named] : ["voided"]]);
    });

    it("beside a voided one, gives way to another live one", async () => {
      expect(await checked(listed("voided", VOIDED), listed("family", CREDITED), listed("second"))).toMatchObject({ xeroInvoiceId: "second" });
    });

    it("with no voided subscription beside it, reads as it always did", async () => {
      expect(await checked(listed("family", CREDITED))).toMatchObject({ status: "PAID", xeroInvoiceId: "family" });
      expect(await checked(listed("hut", { ...VOIDED, lineItems: line("301") }), listed("family", CREDITED))).toMatchObject({ status: "PAID", xeroInvoiceId: "family" });
      expect(await checked(listed("family", CREDITED), listed("second"))).toMatchObject({ xeroInvoiceId: "family" });
    });

    it("one paid by an overpayment, or whose amounts cannot be read, stays in the running", async () => {
      expect(await checked(listed("voided", VOIDED), listed("family", { ...CREDITED, overpayments: [{ appliedAmount: 300 }] }))).toMatchObject({ status: "PAID", xeroInvoiceId: "family" });
      expect(await checked(listed("voided", VOIDED), listed("family", { ...CREDITED, total: undefined }))).toMatchObject({ xeroInvoiceId: "family" });
    });
  });

  describe("when the app voided a bill of his that Xero does not list, being dated outside the season (ALP-1445)", () => {
    beforeEach(() => { voidedBills = [voidedBill()]; });

    it.each([["the row names nothing", null], ["the row names it", "family"]])("an invoice credited in full is not his: %s", async (_name, named) => {
      const { prisma } = await import("@/lib/prisma");
      rowNames(named);
      expect(await checked(listed("family", CREDITED))).toEqual({ status: "NOT_INVOICED" });
      expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
      // The row leaves whatever it named.
      expect(mocks.subscriptionUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "NOT_INVOICED", xeroInvoiceId: null }) }));
      // His own bill, voided in Xero and let go of: not another member's, one never in Xero, or one still held.
      expect(prisma.membershipSubscriptionCharge.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { status: "VOIDED", appOnly: false, coverage: { some: { subscriptionId: "row", releasedAt: { not: null } } } } }));
      // No more is asked of Xero than before: the one list.
      expect([mocks.getInvoices.mock.calls.length, mocks.getInvoice.mock.calls.length]).toEqual([1, 0]);
    });

    it("a paid invoice known only by its fee code still reads as it always did beside a credited booking invoice, which was never a subscription", () => withSharedFeeCode(async () => {
      const paid = listed("by-code", { status: Invoice.StatusEnum.PAID, lineItems: line("301", "SHARED") });
      expect(await checked(paid)).toMatchObject({ status: "PAID", xeroInvoiceId: "by-code" });
      expect(await checked(listed("booking", { ...CREDITED, lineItems: line("301") }), paid)).toMatchObject({ status: "PAID", xeroInvoiceId: "by-code" });
    }));

    it("nor is a hut fee that only shares a fee code, paid or not, nor an invoice for nothing", async () => {
      await withSharedFeeCode(async () => {
        for (const status of [Invoice.StatusEnum.PAID, Invoice.StatusEnum.AUTHORISED]) {
          expect(await checked(listed("family", CREDITED), listed("hut", { status, lineItems: line("301", "SHARED") }))).toEqual({ status: "NOT_INVOICED" });
        }
        // Credited in full itself, it is no more his.
        expect(await checked(listed("hut", { ...CREDITED, lineItems: line("301", "SHARED") }))).toEqual({ status: "NOT_INVOICED" });
      });
      expect(await checked(listed("nothing", { status: Invoice.StatusEnum.PAID, total: 0, amountCredited: 0 }))).toEqual({ status: "NOT_INVOICED" });
    });

    describe("the one raised again is known only by its fee code: it is his where his voided bill was known no better", () => {
      const CREDITED_WRONG = { ...CREDITED, total: 115, amountCredited: 115 };
      const again = (status = Invoice.StatusEnum.PAID) => listed("again", { status, lineItems: line("205", "SHARED") });
      const byCode = (over: Partial<VoidedBill> = {}) => voidedBill({ xeroAccountCode: "205", xeroItemCode: "SHARED", components: [component("205", "SHARED")], ...over });

      it.each<[string, "his" | "not his", VoidedBill[]]>([
        ["by its fee code", "his", [byCode()]],
        ["by the usual account", "not his", [byCode({ components: [component("205", "SHARED"), component("203")] })]],
        ["by the words on it", "not his", [byCode({ components: [component("205", "SHARED", "Member subscription 2026")] })]],
        ["by its fee code, with no lines kept apart", "his", [byCode({ components: [] })]],
        ["by the usual account, with no lines kept apart", "not his", [byCode({ xeroAccountCode: "203", components: [] })]],
        ["by the category it was billed for, with no lines kept apart", "not his", [byCode({ membershipTypeName: null, subscriptionCategoryName: "Couple subscription", components: [] })]],
        ["by its fee code, and an earlier one by the usual account", "not his", [byCode(), voidedBill({ xeroInvoiceId: "earlier" })]],
      ])("voided bill known %s: %s", (_name, whose, bills) => withSharedFeeCode(async () => {
        voidedBills = bills;
        for (const [status, reads] of [[Invoice.StatusEnum.PAID, "PAID"], [Invoice.StatusEnum.AUTHORISED, "UNPAID"]] as const) {
          for (const order of [[listed("wrong", CREDITED_WRONG), again(status)], [again(status), listed("wrong", CREDITED_WRONG)]]) {
            const answer = await checked(...order);
            if (whose === "his") expect(answer).toMatchObject({ status: reads, xeroInvoiceId: "again" });
            else expect(answer).toEqual({ status: "NOT_INVOICED" });
          }
        }
      }, true));

      it("as Xero lists the void, where it does, not as the charge kept it", () => withSharedFeeCode(async () => {
        voidedBills = [voidedBill()];
        const recoded = listed("own", { ...VOIDED, lineItems: line("205", "SHARED") });
        expect(await checked(recoded, listed("wrong", CREDITED_WRONG), again())).toMatchObject({ status: "PAID", xeroInvoiceId: "again" });
        voidedBills = [byCode()];
        expect(await checked(listed("own", VOIDED), listed("wrong", CREDITED_WRONG), again())).toEqual({ status: "NOT_INVOICED" });
      }));
    });

    it("gives way to a live one", async () => {
      expect(await checked(listed("family", CREDITED), listed("second"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "second" });
    });

    it.each<[string, Partial<Invoice>]>([
      ["an overpayment", { overpayments: [{ appliedAmount: 300 }] }],
      ["a prepayment", { prepayments: [{ appliedAmount: 300 }] }],
      ["an overpayment and a credit note", { overpayments: [{ appliedAmount: 0.01 }] }],
    ])("one paid by %s is paid", async (_name, applied) => {
      expect(await checked(listed("family", { ...CREDITED, ...applied }))).toMatchObject({ status: "PAID", xeroInvoiceId: "family" });
    });

    it("one whose amounts cannot be read stays in the running", async () => {
      expect(await checked(listed("family", { ...CREDITED, total: undefined }))).toMatchObject({ xeroInvoiceId: "family" });
    });
  });

  it("does not prefer a hand-made one credited in full to a live one the app raised for somebody else: nobody paid it, so he does not read as paid", async () => {
    ownCharges = ["anns"];
    expect(await checked(listed("anns"), listed("family", CREDITED))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "anns" });
    // Paid by an overpayment it was, so it is his.
    expect(await checked(listed("anns"), listed("family", { ...CREDITED, overpayments: [{ appliedAmount: 300 }] }))).toMatchObject({ status: "PAID", xeroInvoiceId: "family" });
  });

  it("takes a row off somebody else's app invoice once he has a hand-made one of his own", async () => {
    ownCharges = ["anns"];
    rowNames("anns");
    expect(await checked(listed("anns"))).toMatchObject({ xeroInvoiceId: "anns" });
    expect(await checked(listed("anns"), listed("family"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "family" });
  });

  it("does not take an invoice the app raised for somebody else, its id never saved, for this member's own", async () => {
    ownCharges = [{ id: null, reference: "MEMSUB-anns" }];
    expect(await checked(listed("voided", VOIDED), listed("anns", { reference: "MEMSUB-anns" }))).toEqual({ status: "NOT_INVOICED" });
    expect(await checked(listed("anns", { reference: "MEMSUB-anns" }), listed("voided", VOIDED), listed("family"))).toMatchObject({ xeroInvoiceId: "family" });
    expect(await checked(listed("voided", VOIDED), listed("joining", { reference: "Entrance fee (Adult) - sam" }))).toEqual({ status: "NOT_INVOICED" });
  });

  it("does take the one raised for the row's own live charge, whose id is still being saved", async () => {
    ownCharges = [{ id: null, reference: "MEMSUB-sams" }];
    rowNames(null, { xeroInvoiceId: null, invoiceReference: "MEMSUB-sams" });
    expect(await checked(listed("voided", VOIDED), listed("sams", { reference: "MEMSUB-sams" }))).toMatchObject({ xeroInvoiceId: "sams" });
  });

  it("takes the row off an invoice no longer on the member's contact, though a voided one still is", async () => {
    rowNames("moved");
    expect(await checked(listed("voided", VOIDED))).toEqual({ status: "NOT_INVOICED" });
    expect(rowLeft()).toEqual([["voided", "moved"]]);
  });

  describe("when the void is of the row's own charge's invoice, which is read alone", () => {
    beforeEach(() => {
      ownCharges = ["own"];
      rowNames("own", { xeroInvoiceId: "own", invoiceReference: "MEMSUB-sams" });
      mocks.getInvoice.mockResolvedValue({ body: { invoices: [listed("own", VOIDED)] } });
    });

    it("lists the contact's invoices once, and links the one raised by hand before the void", async () => {
      expect(await checked(listed("own", VOIDED), listed("family"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "family" });
      expect([mocks.getInvoice.mock.calls.length, mocks.getInvoices.mock.calls.length]).toEqual([1, 1]);
      expect(rowLeft()).toEqual([["own"]]);
      // The void is released, and its payments are out, before anything is linked; the family's are not this charge's.
      expect(receiptMocks.record).toHaveBeenCalledOnce();
    });

    it("asks Xero for everything, then releases the void and links the live one in one transaction, so nobody is billed between the two", async () => {
      const seen: string[] = [];
      let open = 0;
      const inTransaction = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) => {
        open += 1;
        seen.push("begin");
        try { return await inTransaction(callback); } finally { open -= 1; seen.push("end"); }
      });
      mocks.getOnlineInvoice.mockImplementation(async () => { seen.push(`xero, ${open} open`); return { body: { onlineInvoices: [] } }; });
      mocks.coverageFindFirst.mockResolvedValue({ id: "claim", chargeId: "charge-1" });
      mocks.coverageUpdateMany.mockImplementation(async () => { seen.push("released"); return { count: 1 }; });
      mocks.subscriptionUpsert.mockImplementation(async ({ update }: { update: object }) => { seen.push("linked"); return { id: "row", ...update }; });
      receiptMocks.record.mockImplementationOnce(async () => { seen.push("payments out"); });
      await checked(listed("own", VOIDED), listed("family"));
      expect(seen).toEqual(["xero, 0 open", "payments out", "begin", "released", "linked", "end"]);
      // One review of who may host whom, for where the row ended.
      expect(mocks.enqueueHostingCoverage).toHaveBeenCalledOnce();
      expect(mocks.completeOperation).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ responsePayload: expect.objectContaining({
        released: expect.objectContaining({ matchedInvoiceId: "own", voided: true, coverageReleased: true, chargeVoidedId: "charge-1" }), matchedInvoiceId: "family" }) }));
    });

    it("fails the check when the link cannot be saved, in the release's own transaction", async () => {
      mocks.subscriptionUpsert.mockRejectedValueOnce(new Error("the link failed"));
      await expect(checked(listed("own", VOIDED), listed("family"))).rejects.toThrow("the link failed");
      // The one transaction that rejected holds the release too, so both go back.
      expect(mocks.transaction).toHaveBeenCalledOnce();
      await expect(mocks.transaction.mock.results[0]!.value).rejects.toThrow("the link failed");
    });

    it("links nothing where there is only somebody else's app invoice, one credited in full, or none", async () => {
      ownCharges = ["own", "anns"];
      for (const beside of [[listed("anns")], [listed("family", CREDITED)], []]) {
        expect(await checked(listed("own", VOIDED), ...beside)).toEqual({ status: "NOT_INVOICED" });
      }
      expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
    });

    it("the check that finds the void answers as every later one does, though the bill is dated before the season: a paid invoice known only by a shared fee code is his only where the voided bill was known no better", () => withSharedFeeCode(async () => {
      const shared = listed("by-code", { status: Invoice.StatusEnum.PAID, lineItems: line("301", "SHARED") });
      for (const [code, reads] of [["203", "NOT_INVOICED"], ["205", "PAID"]] as const) {
        mocks.getInvoice.mockResolvedValue({ body: { invoices: [listed("own", { ...VOIDED, date: "2026-03-20", lineItems: line(code, "SHARED") })] } });
        expect(await checked(listed("family", CREDITED), shared)).toMatchObject({ status: reads });
      }
    }));

    it("lists nothing for a member with no contact, whose list would be the whole club's", async () => {
      mocks.memberFindUnique.mockResolvedValue({ id: "sam", role: "USER", ageTier: "ADULT", xeroContactId: null });
      expect(await checked(listed("family"))).toEqual({ status: "NOT_INVOICED" });
      expect(mocks.getInvoices).not.toHaveBeenCalled();
    });

    it("releases nothing when the listing fails, so he cannot be billed beside an invoice nobody has seen, and fails the check, so the refresh asks again", async () => {
      mocks.getInvoices.mockRejectedValueOnce(new Error("Xero is down"));
      await expect(checkMembershipStatus("sam", YEAR, { yearEndMonth: 3 })).rejects.toThrow("Xero is down");
      expect([rowLeft(), receiptMocks.record.mock.calls, mocks.transaction.mock.calls]).toEqual([[], [], []]);
      expect(settleMocks.row).toHaveBeenCalledOnce();
      expect(await checked(listed("own", VOIDED), listed("family"))).toMatchObject({ status: "UNPAID", xeroInvoiceId: "family" });
      expect(rowLeft()).toEqual([["own"]]);
    });
  });

  // Which invoices are worth pointing out is `subscription-uncounted-invoice.test.ts`; here, when the check saves, replaces and empties the list.
  describe("the invoices it saw and did not count, kept on the row for the billing preview (ALP-1462, INV-MONEY-064)", () => {
    const third = () => listed("third", { invoiceNumber: "INV-0003", status: Invoice.StatusEnum.PAID, total: 115, amountCredited: 0, lineItems: line("205", "FULL") });
    const THIRD = [{ id: "third", number: "INV-0003", totalCents: 11_500, paid: true }];
    /** Every list written to his row, added or changed, in order. */
    const saved = () => [...mocks.subscriptionUpdateMany.mock.calls.map(([{ data }]) => data), ...mocks.subscriptionCreateMany.mock.calls.map(([{ data }]) => data[0])]
      .flatMap((data) => ("uncountedXeroInvoices" in data ? [data.uncountedXeroInvoices] : []));
    beforeEach(() => mocks.subscriptionCreateMany.mockResolvedValue({ count: 1 }));

    it("with nothing found, saves what was left over with the row's own write, and replaces it whole the next time", async () => {
      expect(await checked(third())).toEqual({ status: "NOT_INVOICED" });
      expect(saved()).toEqual([THIRD]);
      expect(mocks.subscriptionUpdateMany.mock.calls[0]![0].data).toMatchObject({ status: "NOT_INVOICED", xeroInvoiceId: null, uncountedXeroInvoices: THIRD });
      mocks.subscriptionUpdateMany.mockClear();
      await checked({ ...third(), ...VOIDED });
      expect(saved()).toEqual([[]]);
    });

    it("puts it on the row it adds for a member who has none", async () => {
      mocks.subscriptionFindUnique.mockResolvedValue(null);
      mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
      await checked(third());
      expect(mocks.subscriptionCreateMany).toHaveBeenCalledExactlyOnceWith({ data: [expect.objectContaining({ memberId: "sam", seasonYear: YEAR, status: "NOT_INVOICED", uncountedXeroInvoices: THIRD })], skipDuplicates: true });
    });

    describe("as a void is released", () => {
      beforeEach(() => {
        ownCharges = ["own"];
        rowNames("own", { xeroInvoiceId: "own", invoiceReference: "MEMSUB-sams" });
        mocks.getInvoice.mockResolvedValue({ body: { invoices: [listed("own", VOIDED)] } });
      });

      it("saves it in the release's own transaction, only on a row with no invoice and no mark by hand", async () => {
        expect(await checked(third())).toEqual({ status: "NOT_INVOICED" });
        expect(mocks.transaction).toHaveBeenCalledOnce();
        expect(mocks.subscriptionUpdateMany).toHaveBeenLastCalledWith({
          where: { memberId: "sam", seasonYear: YEAR, status: "NOT_INVOICED", xeroInvoiceId: null, manuallyMarkedPaidAt: null }, data: { uncountedXeroInvoices: THIRD } });
        expect(mocks.subscriptionCreateMany).not.toHaveBeenCalled();
      });

      it("adds the row where the member has none for the season", async () => {
        mocks.subscriptionFindUnique.mockResolvedValue(null);
        mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
        expect(await checked(listed("voided", VOIDED), third())).toEqual({ status: "NOT_INVOICED" });
        expect(mocks.subscriptionCreateMany).toHaveBeenCalledExactlyOnceWith({ data: [{ memberId: "sam", seasonYear: YEAR, status: "NOT_INVOICED", uncountedXeroInvoices: THIRD }], skipDuplicates: true });
      });

      it("reads as not looked at for a member with no contact, and adds them no row", async () => {
        mocks.memberFindUnique.mockResolvedValue({ id: "sam", role: "USER", ageTier: "ADULT", xeroContactId: null });
        mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
        await checked(third());
        expect(saved()).toEqual([Prisma.DbNull]);
        expect(mocks.subscriptionCreateMany).not.toHaveBeenCalled();
      });
    });

    it("empties it as the row goes on an invoice", async () => {
      await checked(listed("family"), third());
      const [{ update, create }] = mocks.subscriptionUpsert.mock.calls[0]!;
      expect([update.uncountedXeroInvoices, create.uncountedXeroInvoices]).toEqual([Prisma.DbNull, Prisma.DbNull]);
    });

    it("empties it for a member who needs no subscription", async () => {
      const policy = vi.spyOn(await import("@/lib/membership-type-policy"), "resolveMembershipTypePolicyForMember").mockResolvedValue({ subscriptionBehavior: "NOT_REQUIRED" } as never);
      try {
        expect(await checked(third())).toEqual({ status: "NOT_REQUIRED" });
      } finally { policy.mockRestore(); }
      expect(saved()).toEqual([Prisma.DbNull]);
      expect(mocks.getInvoices).not.toHaveBeenCalled();
    });

    it("writes over no mark made by hand while Xero was being asked", async () => {
      mocks.subscriptionUpdateMany.mockResolvedValue({ count: 0 });
      mocks.subscriptionCreateMany.mockResolvedValue({ count: 0 });
      await checked(third());
      expect(mocks.subscriptionUpdateMany.mock.calls.map(([{ where }]) => where)).toEqual([
        { memberId: "sam", seasonYear: YEAR, OR: [{ manuallyMarkedPaidAt: null }, { xeroInvoiceId: { not: null } }] }]);
    });
  });

  it("falls back to the pick it always made when there is nothing to prefer", async () => {
    ownCharges = ["anns"];
    expect(await checked(listed("anns"))).toMatchObject({ xeroInvoiceId: "anns" });
    expect(await checked(listed("voided", VOIDED))).toEqual({ status: "NOT_INVOICED" });
  });

  it("does not take a paid hut fee that only shares a fee code for the subscription a void left behind", async () => {
    const { prisma } = await import("@/lib/prisma");
    vi.mocked(prisma.membershipLockoutSettings.findUnique).mockResolvedValue({ useFeeScheduleItemCodes: true, textFallbackEnabled: false } as never);
    const codes = vi.spyOn(await import("@/lib/xero-mappings"), "getSubscriptionItemCodes").mockResolvedValue(["SHARED"]);
    try {
      expect(await checked(listed("voided", VOIDED), listed("hut", { status: Invoice.StatusEnum.PAID, lineItems: line("301", "SHARED") }))).toEqual({ status: "NOT_INVOICED" });
      expect(mocks.subscriptionUpsert).not.toHaveBeenCalled();
    } finally {
      codes.mockRestore();
      vi.mocked(prisma.membershipLockoutSettings.findUnique).mockResolvedValue(null);
    }
  });

  it("settles the member's voided bills last, however the check ends", async () => {
    const asked = { memberId: "sam", seasonYear: YEAR };
    await checked(listed("family"));
    expect(settleMocks.row).toHaveBeenCalledExactlyOnceWith(asked);
    expect(settleMocks.row.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.completeOperation.mock.invocationCallOrder[0]!);
    for (const invoices of [[], [listed("voided", VOIDED)]]) {
      settleMocks.row.mockClear();
      await checked(...invoices);
      expect(settleMocks.row).toHaveBeenCalledExactlyOnceWith(asked);
    }
    settleMocks.row.mockClear();
    mocks.getInvoices.mockRejectedValue(new Error("Xero is down"));
    await expect(checkMembershipStatus("sam", YEAR, { yearEndMonth: 3 })).rejects.toThrow("Xero is down");
    expect(settleMocks.row).toHaveBeenCalledExactlyOnceWith(asked);
  });

  it("the first refresh of the club's day looks at the whole season, and says which day it was", async () => {
    mocks.memberFindMany.mockResolvedValue([]);
    mocks.getInvoices.mockResolvedValue({ body: { invoices: [] } });
    cursorMocks.metadata.mockReturnValueOnce({ voidedBillsSettledOn: "2026-06-30" });
    await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 });
    expect(settleMocks.season).toHaveBeenCalledExactlyOnceWith(YEAR, { pause: expect.any(Function), uncheckedMemberIds: [], askAgain: undefined });
    // Its pause is the member loop's own, under Xero's 60 calls a minute.
    const { throttle } = await import("@/lib/xero-sync-cursors");
    vi.mocked(throttle).mockClear();
    await settleMocks.season.mock.calls[0]![1].pause();
    expect(throttle).toHaveBeenCalledExactlyOnceWith(1200);
    const { voidedBillsSettledOn } = cursorMocks.upsert.mock.calls[0]![0].metadata as { voidedBillsSettledOn: string };
    // Noon on 1 July in New Zealand, as the frozen clock has it.
    expect(voidedBillsSettledOn).toBe("2026-07-01");
    cursorMocks.metadata.mockReturnValueOnce({ voidedBillsSettledOn });
    await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 });
    expect(settleMocks.season).toHaveBeenCalledTimes(1);
    expect(cursorMocks.upsert.mock.calls[1]![0].metadata).toMatchObject({ voidedBillsSettledOn });
    // A look that could not be made is not counted: the next refresh makes it again.
    const before = { voidedBillsSettledOn: "2026-06-30", voidedBillsToAskAgain: { old: { asked: 1, invoiceIds: ["x"] } } };
    cursorMocks.metadata.mockReturnValueOnce(before);
    settleMocks.season.mockResolvedValueOnce(null);
    await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 });
    // Yesterday's unanswered bills are part of today's whole look, and count from nothing.
    expect(settleMocks.season).toHaveBeenLastCalledWith(YEAR, expect.objectContaining({ askAgain: undefined }));
    expect(cursorMocks.upsert.mock.calls[2]![0].metadata).toMatchObject(before);
  });

  it("tells the season's look whose own check failed in this refresh", async () => {
    const member = (id: string) => ({ id, email: `${id}@example.test`, firstName: id, lastName: "M", xeroContactId: "sams-contact", updatedAt: new Date(0) });
    mocks.memberFindMany.mockResolvedValue([member("ann"), member("sam")]);
    mocks.getInvoices.mockResolvedValue({ body: { invoices: [listed("family", { contact: { contactID: "sams-contact" } })] } });
    mocks.memberFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
      if (where.id === "ann") throw new Error("Xero is down");
      return { id: "sam", role: "USER", ageTier: "ADULT", xeroContactId: "sams-contact" };
    });
    expect(await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 })).toMatchObject({ checked: 1, errors: 1 });
    expect(settleMocks.season).toHaveBeenCalledExactlyOnceWith(YEAR, expect.objectContaining({ uncheckedMemberIds: ["ann"] }));
  });

  it("the day's next refreshes ask only about the bills Xero did not answer for, until none is left", async () => {
    mocks.memberFindMany.mockResolvedValue([]);
    mocks.getInvoices.mockResolvedValue({ body: { invoices: [] } });
    const left = { c: { asked: 1, invoiceIds: ["stuck"] } };
    cursorMocks.metadata.mockReturnValueOnce({ voidedBillsSettledOn: "2026-07-01", voidedBillsToAskAgain: left });
    settleMocks.season.mockResolvedValueOnce({ c: { asked: 2, invoiceIds: ["stuck"] } });
    await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 });
    expect(settleMocks.season).toHaveBeenCalledExactlyOnceWith(YEAR, { pause: expect.any(Function), uncheckedMemberIds: [], askAgain: left });
    expect(cursorMocks.upsert.mock.calls[0]![0].metadata).toMatchObject({ voidedBillsSettledOn: "2026-07-01", voidedBillsToAskAgain: { c: { asked: 2, invoiceIds: ["stuck"] } } });
    cursorMocks.metadata.mockReturnValueOnce({ voidedBillsSettledOn: "2026-07-01", voidedBillsToAskAgain: {} });
    await refreshAllMembershipStatuses(YEAR, { yearEndMonth: 3 });
    expect(settleMocks.season).toHaveBeenCalledOnce();
  });
});

describe("flushMemberSubscriptionHistory (#1944)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback({
        $executeRaw: mocks.lockSeason,
        memberSubscription: {
          findMany: mocks.subscriptionFindMany,
          deleteMany: mocks.subscriptionDeleteMany,
        },
        xeroObjectLink: { updateMany: mocks.objectLinkUpdateMany },
      })
    );
    mocks.objectLinkUpdateMany.mockResolvedValue({ count: 1 });
    mocks.subscriptionDeleteMany.mockImplementation(
      async ({ where }: { where: { id: { in: string[] } } }) => ({ count: where.id.in.length })
    );
  });

  it("never deletes a manually marked-paid row on contact link/push/unlink resync", async () => {
    // A manual mark-paid records a real cash payment taken outside Xero. If the
    // flush destroyed it, a later re-sync would recreate NOT_INVOICED and the
    // billing sweep would re-invoice the member who already paid — the exact
    // mid-season Xero-adoption scenario this feature exists for.
    mocks.subscriptionFindMany.mockResolvedValue([
      { id: "sub-derived", seasonYear: 2026, manuallyMarkedPaidAt: null, chargeCoverage: [] },
      { id: "sub-manual", seasonYear: 2026, manuallyMarkedPaidAt: new Date("2026-07-01T00:00:00.000Z"), chargeCoverage: [] },
      { id: "sub-covered", seasonYear: 2025, manuallyMarkedPaidAt: null, chargeCoverage: [{ id: "coverage-1" }] },
    ]);

    const result = await flushMemberSubscriptionHistory("member-1");

    // Only the legacy/unbilled derived row is reset; the manual-PAID row and the
    // charge-covered row are financial history and survive.
    expect(mocks.subscriptionDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["sub-derived"] }, manuallyMarkedPaidAt: null },
    });
    expect(mocks.objectLinkUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ localId: { in: ["sub-derived"] } }),
      })
    );
    expect(mocks.enqueueHostingCoverage).toHaveBeenCalledWith(
      "member-1",
      expect.any(Object),
      // #3123: the club's day, resolved before the transaction opened.
      expect.any(Date),
      { cause: "SYSTEM_CHANGE" },
    );
    expect(mocks.settleHostingCoverage).toHaveBeenCalledWith({ limit: 50 });
    expect(result.deletedCount).toBe(1);
  });

  it("deletes nothing when every row is manual-PAID or charge-covered", async () => {
    mocks.subscriptionFindMany.mockResolvedValue([
      { id: "sub-manual", seasonYear: 2026, manuallyMarkedPaidAt: new Date("2026-07-01T00:00:00.000Z"), chargeCoverage: [] },
      { id: "sub-covered", seasonYear: 2025, manuallyMarkedPaidAt: null, chargeCoverage: [{ id: "coverage-1" }] },
    ]);

    const result = await flushMemberSubscriptionHistory("member-1");

    expect(mocks.subscriptionDeleteMany).not.toHaveBeenCalled();
    expect(mocks.objectLinkUpdateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ deletedCount: 0, deactivatedLinkCount: 0 });
  });

  it("keeps a row marked paid by hand after it was read, and leaves that row's Xero link active (ALP-1264)", async () => {
    mocks.subscriptionFindMany
      .mockResolvedValueOnce([{ seasonYear: 2025 }, { seasonYear: 2026 }])
      .mockResolvedValueOnce([
        { id: "sub-2025", seasonYear: 2025, manuallyMarkedPaidAt: null, chargeCoverage: [] },
        { id: "sub-2026", seasonYear: 2026, manuallyMarkedPaidAt: null, chargeCoverage: [] },
      ])
      // What the delete left behind.
      .mockResolvedValueOnce([{ id: "sub-2026" }]);
    mocks.subscriptionDeleteMany.mockResolvedValueOnce({ count: 1 });

    const result = await flushMemberSubscriptionHistory("member-1");

    expect(mocks.subscriptionDeleteMany).toHaveBeenCalledWith({
      where: { id: { in: ["sub-2025", "sub-2026"] }, manuallyMarkedPaidAt: null },
    });
    expect(mocks.objectLinkUpdateMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: expect.objectContaining({ localId: { in: ["sub-2025"] } }) }),
    );
    expect(result).toMatchObject({ deletedCount: 1 });
  });

  it("takes every held season's billing key, oldest first, before it reads which rows are unbilled (ALP-1253)", async () => {
    // A confirm that held the key while this waited has billed the 2026 row, so
    // only the read made under the key may decide what is deleted.
    mocks.subscriptionFindMany
      .mockResolvedValueOnce([{ seasonYear: 2025 }, { seasonYear: 2026 }])
      .mockResolvedValueOnce([
        { id: "sub-2025", seasonYear: 2025, manuallyMarkedPaidAt: null, chargeCoverage: [] },
        { id: "sub-2026", seasonYear: 2026, manuallyMarkedPaidAt: null, chargeCoverage: [{ id: "coverage-1" }] },
      ]);

    const result = await flushMemberSubscriptionHistory("member-1");

    expect(mocks.subscriptionFindMany).toHaveBeenCalledTimes(2);
    expect(mocks.subscriptionFindMany).toHaveBeenNthCalledWith(1, {
      where: { memberId: "member-1" },
      select: { seasonYear: true },
      orderBy: { seasonYear: "asc" },
    });
    expect(mocks.lockSeason.mock.calls.map(([, key]) => key)).toEqual([
      "membership-subscription-billing:2025",
      "membership-subscription-billing:2026",
    ]);
    // Only the seasons whose keys are held are read, and only after both are.
    expect(mocks.subscriptionFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ where: { memberId: "member-1", seasonYear: { in: [2025, 2026] } } }),
    );
    expect(mocks.lockSeason.mock.invocationCallOrder[1]).toBeLessThan(
      mocks.subscriptionFindMany.mock.invocationCallOrder[1],
    );
    expect(mocks.subscriptionDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["sub-2025"] }, manuallyMarkedPaidAt: null } });
    expect(result).toMatchObject({ seasonYears: [2026, 2025], deletedCount: 1 });
    // It may wait for a whole confirm, which Prisma's timeout counts.
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS,
    });
  });
});
