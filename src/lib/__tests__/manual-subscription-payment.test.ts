import { beforeEach, describe, expect, it, vi } from "vitest";

// E14 (#1944) part 2: audited manual mark-paid / mark-unpaid. These tests pin
// the status/provenance writes, the status-fenced (updateMany) guard rails, the
// owner-decided "no manual mark-paid once a Xero invoice links" semantic, the
// reversal status logic, and the invariant that this module itself never calls
// Xero. The look at a voided bill's cover after the commit (ALP-1396) may read an
// invoice; it is its own module, replaced here and proved in its own suite.

const { prismaMock, auditMock, emailMock, loggerMock, hostingMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    memberSubscription: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
  },
  auditMock: { createAuditLog: vi.fn() },
  emailMock: { sendMembershipPaymentRecordedEmail: vi.fn() },
  loggerMock: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  hostingMock: {
    enqueueHostingCoverageReevaluationForMember: vi.fn(async () => 0),
    settleHostingCoverageAfterCommit: vi.fn(async () => ({})),
  },
}));

vi.mock("@/lib/member-money/doors", () => import("./support/subscription-doors-double"));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
vi.mock("@/lib/audit", () => auditMock);
vi.mock("@/lib/email/membership", () => emailMock);
vi.mock("@/lib/logger", () => ({
  default: loggerMock,
}));
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueHostingCoverageReevaluationForMember:
    hostingMock.enqueueHostingCoverageReevaluationForMember,
}));
vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: hostingMock.settleHostingCoverageAfterCommit,
}));
const settleVoidedBills = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/subscription-void-cover-settle", () => ({ settleVoidedChargesOfRow: settleVoidedBills }));
vi.mock("server-only", () => ({}));

// If any Xero module were imported by the manual-payment path, these mocks would
// register; we assert they are never called.
const xeroCall = vi.fn();
vi.mock("@/lib/xero-api-client", () => new Proxy({}, { get: () => xeroCall }));
vi.mock("@/lib/xero-membership-sync", () => new Proxy({}, { get: () => xeroCall }));
vi.mock("@/lib/xero-subscription-invoices", () => new Proxy({}, { get: () => xeroCall }));

import { prisma } from "@/lib/prisma";
import { createAuditLog } from "@/lib/audit";
import { sendMembershipPaymentRecordedEmail } from "@/lib/email/membership";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import logger from "@/lib/logger";
import { lockSubscriptionCharges, postHeldSubscriptionManualReceipt, postSubscriptionManualReceipt, reverseSubscriptionManualReceipt, TEST_JOURNAL } from "./support/subscription-doors-double";
import {
  applyManualSubscriptionPayment,
  ManualSubscriptionPaymentError,
} from "@/lib/manual-subscription-payment";

function wireTransaction(
  subscriptionRow: Record<string, unknown> | null,
  options?: { fencedCount?: number; coveringChargeIds?: string[]; chargeStatus?: string; billedMeanwhile?: boolean; other?: Record<string, unknown> },
) {
  const markedAt = new Date("2026-06-30T00:00:00Z");
  const releasedAt = options?.chargeStatus ? markedAt : null;
  const marked = { status: "PAID", xeroInvoiceId: null, manuallyMarkedPaidAt: markedAt, manuallyMarkedPaidByMemberId: "admin-1" };
  const tx = {
    // #4519: the charges covering the subscription, and the other member each covers.
    membershipSubscriptionChargeCoverage: {
      count: vi.fn().mockResolvedValue(options?.billedMeanwhile ? 1 : 0),
      findMany: vi.fn().mockResolvedValue((options?.coveringChargeIds ?? []).map((chargeId) => ({ chargeId }))),
    },
    membershipSubscriptionCharge: {
      findMany: vi.fn().mockResolvedValue((options?.coveringChargeIds ?? []).map((id) => ({ id, status: options?.chargeStatus ?? "QUEUED", billingBasis: "PER_FAMILY", xeroInvoiceId: "this-bill",
        coverage: [{ subscriptionId: "sub-1", releasedAt, subscription: marked }, { subscriptionId: "sub-2", releasedAt, subscription: { ...marked, ...options?.other } }] }))),
    },
    memberSubscription: {
      findUnique: vi.fn().mockResolvedValue(subscriptionRow),
      updateMany: vi.fn().mockResolvedValue({ count: options?.fencedCount ?? 1 }),
      findUniqueOrThrow: vi.fn().mockImplementation(async () => ({
        id: "sub-1",
        memberId: "m-1",
        seasonYear: 2026,
        status:
          tx.memberSubscription.updateMany.mock.calls[0]?.[0]?.data?.status ??
          subscriptionRow?.status,
      })),
    },
  };
  vi.mocked(prisma.$transaction).mockImplementation(async (cb: any) => cb(tx));
  return tx;
}

describe("the money journal beside a hand-recorded payment (#4519)", () => {
  const paid = { subscriptionId: "sub-1", direction: "paid" as const, actingMemberId: "admin-1", notifyMember: false };
  const unpaidRow = { id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "NOT_INVOICED", xeroInvoiceId: null, manuallyMarkedPaidAt: null,
    member: { firstName: "Ada", email: "ada@example.org" }, chargeCoverage: [] };

  beforeEach(() => vi.clearAllMocks());

  it("records the cash once the charge's last member is marked paid, holding the charge row before the subscription's", async () => {
    const tx = wireTransaction(unpaidRow, { coveringChargeIds: ["charge-1"] });
    await applyManualSubscriptionPayment(paid);
    expect(postSubscriptionManualReceipt).toHaveBeenCalledExactlyOnceWith(tx, TEST_JOURNAL, expect.objectContaining({ chargeId: "charge-1", actorMemberId: "admin-1", paidAt: expect.any(Date) }));
    expect(vi.mocked(lockSubscriptionCharges).mock.invocationCallOrder[0]).toBeLessThan(tx.memberSubscription.updateMany.mock.invocationCallOrder[0]!);
  });

  it.each(["paid", "unpaid"] as const)("marked %s, it asks after the commit whether a voided bill's debt has changed (ALP-1396)", async (direction) => {
    const tx = wireTransaction(direction === "paid" ? unpaidRow : { ...unpaidRow, status: "PAID", manuallyMarkedPaidAt: new Date("2026-06-30T00:00:00Z") });
    vi.mocked(prisma.$transaction).mockImplementation(async (work) => {
      const answer = await work(tx as unknown as Parameters<typeof work>[0]);
      expect(settleVoidedBills).not.toHaveBeenCalled();
      return answer;
    });
    await applyManualSubscriptionPayment(direction === "paid" ? paid : { subscriptionId: "sub-1", direction, actingMemberId: "admin-1" });
    expect(settleVoidedBills).toHaveBeenCalledExactlyOnceWith({ id: "sub-1" });
  });

  it("with no live bill, records the cash on the voided one nobody has billed again, asking about every member it covered", async () => {
    wireTransaction(unpaidRow, { coveringChargeIds: ["newer", "older"], chargeStatus: "VOIDED", other: { status: "UNPAID", manuallyMarkedPaidAt: null } });
    await applyManualSubscriptionPayment(paid);
    expect(postSubscriptionManualReceipt).not.toHaveBeenCalled();
    wireTransaction(unpaidRow, { coveringChargeIds: ["newer", "older"], chargeStatus: "VOIDED" });
    postSubscriptionManualReceipt.mockResolvedValueOnce(false);
    await applyManualSubscriptionPayment(paid);
    expect(postSubscriptionManualReceipt.mock.calls.map((call) => (call[2] as { chargeId: string }).chargeId)).toEqual(["newer", "older"]);
  });

  it.each([
    ["exempt", { status: "NOT_REQUIRED", manuallyMarkedPaidAt: null }, 1],
    ["paid on an invoice of their own", { status: "PAID", manuallyMarkedPaidAt: null, xeroInvoiceId: "their-own" }, 1],
    ["paid through Xero on this bill's own invoice", { status: "PAID", manuallyMarkedPaidAt: null, xeroInvoiceId: "this-bill" }, 0],
    ["still to pay", { status: "UNPAID", manuallyMarkedPaidAt: null, xeroInvoiceId: "their-own" }, 0],
  ])("with the family's other member %s, records the cash as the bill needs", async (_name, other, times) => {
    wireTransaction(unpaidRow, { coveringChargeIds: ["charge-1"], other });
    await applyManualSubscriptionPayment(paid);
    expect(postSubscriptionManualReceipt).toHaveBeenCalledTimes(times);
  });

  it("on a bill closed as already paid, records the cash as held and pays nothing", async () => {
    const tx = wireTransaction(unpaidRow, { coveringChargeIds: ["closed", "older"], chargeStatus: "NOT_REQUIRED" });
    await applyManualSubscriptionPayment(paid);
    expect(postHeldSubscriptionManualReceipt).toHaveBeenCalledExactlyOnceWith(tx, TEST_JOURNAL, expect.objectContaining({ chargeId: "closed", actorMemberId: "admin-1" }));
    expect(postSubscriptionManualReceipt).not.toHaveBeenCalled();
  });

  it("refuses, recording nothing, when a bill reached the member while the mark waited", async () => {
    const tx = wireTransaction(unpaidRow, { coveringChargeIds: ["charge-1"], billedMeanwhile: true });
    await expect(applyManualSubscriptionPayment(paid)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changed while you were marking it paid") });
    expect(tx.membershipSubscriptionChargeCoverage.count).toHaveBeenCalledWith({ where: { subscriptionId: "sub-1", chargeId: { notIn: ["charge-1"] } } });
    expect(postSubscriptionManualReceipt).not.toHaveBeenCalled();
  });

  it("records nothing while another member on the charge has still to pay, or where no charge covers them", async () => {
    wireTransaction(unpaidRow, { coveringChargeIds: ["charge-1"], other: { status: "NOT_INVOICED", manuallyMarkedPaidAt: null } });
    await applyManualSubscriptionPayment(paid);
    wireTransaction(unpaidRow);
    await applyManualSubscriptionPayment(paid);
    expect(postSubscriptionManualReceipt).not.toHaveBeenCalled();
  });

  it("takes the cash back from every charge that ever covered the member, a closed one too", async () => {
    const tx = wireTransaction({ ...unpaidRow, status: "PAID", manuallyMarkedPaidAt: new Date("2026-06-20T00:00:00Z") }, { coveringChargeIds: ["charge-1", "charge-2"] });
    await applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "unpaid", actingMemberId: "admin-1" });
    expect(tx.membershipSubscriptionChargeCoverage.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { subscriptionId: "sub-1" } }));
    expect(vi.mocked(reverseSubscriptionManualReceipt).mock.calls.map((call) => call[2])).toEqual([
      { chargeId: "charge-1", actorMemberId: "admin-1" }, { chargeId: "charge-2", actorMemberId: "admin-1" },
    ]);
  });

  it("posts nothing when the status write loses its race", async () => {
    wireTransaction(unpaidRow, { coveringChargeIds: ["charge-1"], fencedCount: 0 });
    await expect(applyManualSubscriptionPayment(paid)).rejects.toMatchObject({ status: 409 });
    expect(postSubscriptionManualReceipt).not.toHaveBeenCalled();
  });
});

describe("applyManualSubscriptionPayment (#1944)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    xeroCall.mockReset();
  });

  it("marks a subscription paid with provenance and audits, without calling Xero", async () => {
    const tx = wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "NOT_INVOICED",
      xeroInvoiceId: null, manuallyMarkedPaidAt: null,
    });

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      note: "  cash payment  ",
      actingMemberId: "admin-1",
      notifyMember: false,
    });

    expect(result).toMatchObject({ status: "PAID", direction: "paid" });
    const args = tx.memberSubscription.updateMany.mock.calls[0][0];
    expect(args.data).toMatchObject({
      status: "PAID",
      manuallyMarkedPaidByMemberId: "admin-1",
      manualPaymentNote: "cash payment",
    });
    expect(args.data.manuallyMarkedPaidAt).toBeInstanceOf(Date);
    expect(args.data.paidAt).toBeInstanceOf(Date);
    // The write is status-fenced: every precondition is re-asserted atomically
    // inside the WHERE, so a concurrent double-mark or Xero sync loses the race
    // safely instead of double-applying (F4).
    expect(args.where).toMatchObject({
      id: "sub-1",
      status: { notIn: ["PAID", "NOT_REQUIRED"] },
      xeroInvoiceId: null,
      manuallyMarkedPaidAt: null,
    });
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "membership-subscription.manual-payment.mark-paid",
        memberId: "admin-1",
        subjectMemberId: "m-1",
      }),
      expect.anything(),
    );
    expect(
      hostingMock.enqueueHostingCoverageReevaluationForMember,
    ).toHaveBeenCalledWith("m-1", tx, expect.any(Date), {
      cause: "SYSTEM_CHANGE",
      actorMemberId: "admin-1",
    });
    expect(hostingMock.settleHostingCoverageAfterCommit).toHaveBeenCalledTimes(1);
    expect(xeroCall).not.toHaveBeenCalled();
  });

  it("rejects marking paid when the row is already PAID", async () => {
    wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "PAID",
      xeroInvoiceId: null, manuallyMarkedPaidAt: null,
    });

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "paid", actingMemberId: "admin-1", notifyMember: false }),
    ).rejects.toMatchObject({ status: 409 });
    expect(xeroCall).not.toHaveBeenCalled();
  });

  it("rejects marking paid when a Xero invoice links — the payment belongs in Xero (owner-decided semantic)", async () => {
    const tx = wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "UNPAID",
      xeroInvoiceId: "inv-123", manuallyMarkedPaidAt: null,
    });

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "paid", actingMemberId: "admin-1", notifyMember: false }),
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("record the payment against the invoice in Xero"),
    });
    expect(tx.memberSubscription.updateMany).not.toHaveBeenCalled();
    expect(xeroCall).not.toHaveBeenCalled();
  });

  it("rejects marking a NOT_REQUIRED subscription paid — there is nothing to pay", async () => {
    const tx = wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "NOT_REQUIRED",
      xeroInvoiceId: null, manuallyMarkedPaidAt: null,
    });

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "paid", actingMemberId: "admin-1", notifyMember: false }),
    ).rejects.toMatchObject({ status: 409 });
    expect(tx.memberSubscription.updateMany).not.toHaveBeenCalled();
  });

  it("409s when the fenced mark-paid write matches no row (concurrent change)", async () => {
    wireTransaction(
      {
        id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "NOT_INVOICED",
        xeroInvoiceId: null, manuallyMarkedPaidAt: null,
      },
      { fencedCount: 0 },
    );

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "paid", actingMemberId: "admin-1", notifyMember: false }),
    ).rejects.toMatchObject({ status: 409 });
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("reversal restores NOT_INVOICED when there is no Xero invoice link and clears provenance", async () => {
    const tx = wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "PAID",
      xeroInvoiceId: null, manuallyMarkedPaidAt: new Date("2026-05-01"),
    });

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1", direction: "unpaid", actingMemberId: "admin-1",
    });

    expect(result).toMatchObject({ status: "NOT_INVOICED", direction: "unpaid" });
    const args = tx.memberSubscription.updateMany.mock.calls[0][0];
    expect(args.data).toMatchObject({
      status: "NOT_INVOICED",
      paidAt: null,
      manuallyMarkedPaidAt: null,
      manuallyMarkedPaidByMemberId: null,
      manualPaymentNote: null,
    });
    // Reversal is fenced on the provenance column still being set (F4).
    expect(args.where).toMatchObject({
      id: "sub-1",
      manuallyMarkedPaidAt: { not: null },
    });
    expect(createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "membership-subscription.manual-payment.mark-unpaid",
        metadata: expect.objectContaining({
          previousStatus: "PAID",
          restoredStatus: "NOT_INVOICED",
        }),
      }),
      expect.anything(),
    );
    expect(
      hostingMock.enqueueHostingCoverageReevaluationForMember,
    ).toHaveBeenCalledWith("m-1", tx, expect.any(Date), {
      cause: "SYSTEM_CHANGE",
      actorMemberId: "admin-1",
    });
    expect(hostingMock.settleHostingCoverageAfterCommit).toHaveBeenCalledTimes(1);
    expect(xeroCall).not.toHaveBeenCalled();
  });

  it("reversal restores UNPAID when a Xero invoice link exists", async () => {
    const tx = wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "PAID",
      xeroInvoiceId: "inv-123", manuallyMarkedPaidAt: new Date("2026-05-01"),
    });

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1", direction: "unpaid", actingMemberId: "admin-1",
    });

    expect(result).toMatchObject({ status: "UNPAID" });
    expect(tx.memberSubscription.updateMany.mock.calls[0][0].data.status).toBe("UNPAID");
  });

  it("rejects reversing a row that was not manually marked paid", async () => {
    wireTransaction({
      id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "PAID",
      xeroInvoiceId: "inv-123", manuallyMarkedPaidAt: null,
    });

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "unpaid", actingMemberId: "admin-1" }),
    ).rejects.toBeInstanceOf(ManualSubscriptionPaymentError);
  });

  it("409s when the fenced reversal write matches no row (provenance already cleared)", async () => {
    wireTransaction(
      {
        id: "sub-1", memberId: "m-1", seasonYear: 2026, status: "PAID",
        xeroInvoiceId: null, manuallyMarkedPaidAt: new Date("2026-05-01"),
      },
      { fencedCount: 0 },
    );

    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "sub-1", direction: "unpaid", actingMemberId: "admin-1" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  it("404s when the subscription does not exist", async () => {
    wireTransaction(null);
    await expect(
      applyManualSubscriptionPayment({ subscriptionId: "missing", direction: "paid", actingMemberId: "admin-1", notifyMember: false }),
    ).rejects.toMatchObject({ status: 404 });
  });
});

// #2260: the standard "email the member or not" choice on manual mark-paid.
// Both choices mark the subscription paid identically; the choice itself is
// recorded in the audit log, and a reversal never emails anyone.
describe("manual mark-paid member notification (#2260)", () => {
  const charge = (overrides: Record<string, unknown> = {}) => ({
    charge: {
      chargedAmountCents: 12345,
      billingBasis: "PER_MEMBER",
      _count: { coverage: 1 },
      ...overrides,
    },
  });

  const paidRow = (overrides: Record<string, unknown> = {}) => ({
    id: "sub-1",
    memberId: "m-1",
    seasonYear: 2026,
    status: "NOT_INVOICED",
    xeroInvoiceId: null,
    manuallyMarkedPaidAt: null,
    member: { firstName: "Ada", email: "ada@example.org" },
    chargeCoverage: [charge()],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    xeroCall.mockReset();
    vi.mocked(sendMembershipPaymentRecordedEmail).mockResolvedValue({
      status: "sent",
      emailLogId: "log-1",
      messageId: "msg-1",
    });
  });

  it("emails the member a receipt when the admin chooses to, with the season, the frozen charge amount in cents and the recorded timestamp", async () => {
    const tx = wireTransaction(paidRow());

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(result).toMatchObject({ memberNotified: true, receipt: "queued" });
    expect(sendMembershipPaymentRecordedEmail).toHaveBeenCalledTimes(1);
    const sent = vi.mocked(sendMembershipPaymentRecordedEmail).mock.calls[0][0];
    expect(sent).toMatchObject({
      email: "ada@example.org",
      firstName: "Ada",
      seasonYear: 2026,
      amountCents: 12345,
    });
    // The receipt states the same instant that was written to the row, not a
    // second clock read after the transaction.
    expect(sent.recordedAt).toEqual(
      tx.memberSubscription.updateMany.mock.calls[0][0].data.manuallyMarkedPaidAt,
    );
  });

  it("sends nothing when the admin declines the email, and still marks the subscription paid", async () => {
    const tx = wireTransaction(paidRow());

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: false,
    });

    expect(result).toMatchObject({
      status: "PAID",
      memberNotified: false,
      receipt: "not_requested",
    });
    expect(tx.memberSubscription.updateMany.mock.calls[0][0].data.status).toBe("PAID");
    expect(sendMembershipPaymentRecordedEmail).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "records the admin's notify choice (%s) in the mark-paid audit entry",
    async (notifyMember) => {
      wireTransaction(paidRow());

      await applyManualSubscriptionPayment({
        subscriptionId: "sub-1",
        direction: "paid",
        actingMemberId: "admin-1",
        notifyMember,
      });

      // Recorded BOTH ways on purpose: an only-on-decline record cannot tell
      // "chose not to email" from "was never offered the choice".
      expect(createAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "membership-subscription.manual-payment.mark-paid",
          metadata: expect.objectContaining({ notifyMember }),
        }),
        expect.anything(),
      );
    },
  );

  it("omits the amount when the season has no active charge coverage", async () => {
    wireTransaction(paidRow({ chargeCoverage: [] }));

    await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(sendMembershipPaymentRecordedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: null }),
      CLUB_FORMAT_TEST,
    );
  });

  it("omits the amount when the charge covers a whole family, not this member", async () => {
    // F2: chargedAmountCents is the CHARGE's total. A PER_FAMILY charge covers
    // every family member's subscription with one figure, so printing it here
    // would tell one member — possibly a dependent — that the whole family's
    // fee was recorded against them and there is nothing further to pay, while
    // their relatives' subscriptions are still unpaid.
    wireTransaction(
      paidRow({
        chargeCoverage: [
          charge({ billingBasis: "PER_FAMILY", _count: { coverage: 3 } }),
        ],
      }),
    );

    await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(sendMembershipPaymentRecordedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: null }),
      CLUB_FORMAT_TEST,
    );
  });

  it("omits the amount when one charge fans out over several subscriptions, whatever its basis", async () => {
    // The basis says what the amount MEANS; the coverage fan-out says what it
    // actually paid for. Either one being wrong is enough to withhold it.
    wireTransaction(
      paidRow({
        chargeCoverage: [charge({ _count: { coverage: 2 } })],
      }),
    );

    await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(sendMembershipPaymentRecordedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: null }),
      CLUB_FORMAT_TEST,
    );
  });

  it("omits the amount for a zero-cent (no-invoice) fee rather than printing $0.00", async () => {
    wireTransaction(
      paidRow({
        chargeCoverage: [
          charge({ chargedAmountCents: 0, billingBasis: "NO_INVOICE" }),
        ],
      }),
    );

    await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(sendMembershipPaymentRecordedEmail).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: null }),
      CLUB_FORMAT_TEST,
    );
  });

  it("reads only the ACTIVE coverage claim for the amount", async () => {
    const tx = wireTransaction(paidRow());

    await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    const select = tx.memberSubscription.findUnique.mock.calls[0][0].select;
    expect(select.chargeCoverage.where).toEqual({ releasedAt: null });
  });

  it("never emails on a reversal, and pins that absence in the audit entry", async () => {
    wireTransaction(
      paidRow({ status: "PAID", manuallyMarkedPaidAt: new Date("2026-05-01") }),
    );

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "unpaid",
      actingMemberId: "admin-1",
    });

    expect(result).toMatchObject({
      memberNotified: false,
      receipt: "not_requested",
    });
    expect(sendMembershipPaymentRecordedEmail).not.toHaveBeenCalled();
    // Its OWN key: "no choice was offered here" is a different fact from an
    // admin's decline on the paid path, and a raw metadata render must not
    // blur the two.
    const metadata = vi
      .mocked(createAuditLog)
      .mock.calls.find(
        (call) =>
          call[0].action ===
          "membership-subscription.manual-payment.mark-unpaid",
      )?.[0].metadata;
    expect(metadata).toMatchObject({ notifyMemberOffered: false });
    expect(metadata).not.toHaveProperty("notifyMember");
  });

  it("keeps the committed money state when the receipt fails to send, and reports it unsent", async () => {
    wireTransaction(paidRow());
    vi.mocked(sendMembershipPaymentRecordedEmail).mockRejectedValueOnce(
      new Error("SES down"),
    );

    // The status write has already committed; a mail failure must not turn a
    // successful mark-paid into an error the admin has to re-attempt — but it
    // must not read back as a delivered receipt either.
    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(result).toMatchObject({
      status: "PAID",
      memberNotified: true,
      receipt: "not_delivered",
    });
  });

  it.each(["suppressed", "skipped_placeholder_recipient"] as const)(
    "reports a %s recipient as not delivered, never as emailed",
    async (status) => {
      wireTransaction(paidRow());
      vi.mocked(sendMembershipPaymentRecordedEmail).mockResolvedValueOnce({
        status,
        emailLogId: null,
        reason: "test",
        ...(status === "suppressed" ? { emailSuppressionId: "sup-1" } : {}),
      } as never);

      const result = await applyManualSubscriptionPayment({
        subscriptionId: "sub-1",
        direction: "paid",
        actingMemberId: "admin-1",
        notifyMember: true,
      });

      // The admin chose to email; the mailer did not send. Saying "emailed"
      // here is the false belief this whole feature exists to avoid.
      expect(result).toMatchObject({
        memberNotified: true,
        receipt: "not_delivered",
      });
    },
  );

  it("says so, loudly, when a receipt is requested for a member with no address", async () => {
    wireTransaction(paidRow({ member: { firstName: "Ada", email: "" } }));

    const result = await applyManualSubscriptionPayment({
      subscriptionId: "sub-1",
      direction: "paid",
      actingMemberId: "admin-1",
      notifyMember: true,
    });

    expect(result.receipt).toBe("not_delivered");
    expect(sendMembershipPaymentRecordedEmail).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn)).toHaveBeenCalled();
  });

  it("does not email when the marking never happened (a rejected mark-paid)", async () => {
    wireTransaction(paidRow({ status: "PAID" }));

    await expect(
      applyManualSubscriptionPayment({
        subscriptionId: "sub-1",
        direction: "paid",
        actingMemberId: "admin-1",
        notifyMember: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(sendMembershipPaymentRecordedEmail).not.toHaveBeenCalled();
  });
});
