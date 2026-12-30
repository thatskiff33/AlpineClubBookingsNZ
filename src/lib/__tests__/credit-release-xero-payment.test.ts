import { PaymentSource, PaymentStatus } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    xeroObjectLink: { findMany: vi.fn(), findFirst: vi.fn() },
    payment: { findUnique: vi.fn(), findMany: vi.fn() },
    xeroSyncOperation: { findMany: vi.fn(), findFirst: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    paymentTransaction: { findUnique: vi.fn(), findMany: vi.fn() },
    manualRefundTask: { findMany: vi.fn(), findUnique: vi.fn() },
    paymentRecoveryOperation: { findFirst: vi.fn(), findMany: vi.fn() },
  },
  paidAnotherWay: vi.fn(),
  answerKept: vi.fn(),
  claimAlertCooldown: vi.fn(),
  sendAlert: vi.fn(),
  audit: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/alert-cooldown", () => ({ claimAlertCooldown: mocks.claimAlertCooldown }));
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: mocks.sendAlert }));
vi.mock("@/lib/audit", () => ({ createAuditLog: mocks.audit }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: vi.fn().mockResolvedValue("Pacific/Auckland") }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/stripe-capture-date", () => ({ readStripeCaptureDocumentDate: vi.fn() }));
vi.mock("@/lib/xero-invoice-payments", () => ({ createXeroPaymentForInvoice: vi.fn() }));
vi.mock("@/lib/late-capture-paid-another-way", () => ({ findLateCaptureRefundPaidAnotherWay: mocks.paidAnotherWay }));
vi.mock("@/lib/kept-late-capture-change-receipt", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/kept-late-capture-change-receipt")),
  answerKeptLateCaptureRefunds: mocks.answerKept,
}));
vi.mock("@/lib/xero-invoice-balance", async () => {
  const actual = (await vi.importActual("@/lib/xero-invoice-balance")) as typeof import("@/lib/xero-invoice-balance");
  return { ...actual, readXeroInvoiceBalance: vi.fn() };
});

import {
  CREDIT_RELEASE_PAYMENT_LOOKBACK_MS,
  CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS,
  CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS,
  creditReleasePaymentIdempotencyKey,
  gapPaymentOverlapsCreditRelease,
  gapUnsentAlertDetail,
  recordCreditReleasePayments,
  unpaidGapPayloadIfOverlapping,
} from "@/lib/credit-release-xero-payment";
import { skipPartialGapRepairPayment } from "@/lib/xero-partial-gap-repair-payment";
import {
  CREDIT_RELEASE_ASK_REASON,
} from "@/lib/credit-release-ask-keys";
import { CREDIT_RELEASE_PAYMENT_ROLE } from "@/lib/credit-release-payment-link";
import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { STALE_RUNNING_XERO_OPERATION_MINUTES } from "@/lib/xero-stale-operations";
import { CARD_REFUND_PAID_ANOTHER_WAY_KEY_PREFIX } from "@/lib/manual-refund-task-settlement-rules";
import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import { automaticCancelledBookingRefundTaskReasons } from "@/lib/late-capture-reason-sentences";

/*
  #4253 (`INV-ADDPAY-045`): the card payment for released credit is recorded against the
  booking's own invoice, fails closed, and retries a bounded number of times.
*/
const NOW = new Date("2026-07-01T00:00:00.000Z");

const releaseRow = {
  id: "ask-1",
  source: PaymentSource.STRIPE,
  status: PaymentStatus.SUCCEEDED,
  reason: CREDIT_RELEASE_ASK_REASON,
  amountCents: 4000,
  carriedAskCents: 0,
  withdrawnAt: null,
  stripePaymentIntentId: "pi_1",
};

function deps(over: { due?: number | null; status?: string } = {}) {
  const status = over.status ?? "AUTHORISED";
  return {
    readInvoiceBalance: vi.fn().mockResolvedValue({
      invoiceId: "inv-1",
      status,
      amountDueCents: over.due === undefined ? 4000 : over.due,
      invoiceNumber: "INV-1",
    }),
    createPayment: vi.fn().mockResolvedValue("xero-pay-1"),
    captureDate: vi.fn().mockResolvedValue("2026-06-30"),
  };
}

type GapRow = {
  id: string;
  status: string;
  requestPayload: Record<string, unknown>;
  xeroObjectId: string | null;
  responsePayload: unknown;
  lastErrorCode: string | null;
  manuallyResolvedAt: Date | null;
  localModel: string;
  localId: string;
  replayable: boolean;
  createdAt: Date;
};
/** What the outbox holds: an attempt in doubt, and #3980 gap invoices (#4494). */
const outbox: { inDoubt: { status: "PENDING" | "RUNNING"; startedAt: Date | null; createdAt: Date } | null; gapRows: GapRow[] } = { inDoubt: null, gapRows: [] };
const gapRow = (status: string, intent: string, cents?: number, over: Partial<GapRow> = {}): GapRow => ({
  id: `op-gap-${status}`,
  status,
  xeroObjectId: null,
  responsePayload: null,
  lastErrorCode: null,
  manuallyResolvedAt: null,
  localModel: "BookingModification",
  localId: "mod-gap",
  replayable: true,
  createdAt: new Date(NOW.getTime() - 24 * 60 * 60 * 1000),
  ...over,
  requestPayload: {
    primaryInvoiceGap: true,
    recordPayment: true,
    coveredPaymentIntentIds: [intent],
    ...(cents === undefined ? {} : { coveredCaptureCents: { [intent]: cents } }),
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  outbox.inDoubt = null;
  outbox.gapRows = [];
  mocks.prisma.payment.findMany.mockResolvedValue([{ id: "pay-1", transactions: [{ id: "ask-1" }] }]);
  // Each read answered by its shape, as PostgreSQL would: the gap reader's filter is applied, not stubbed.
  mocks.prisma.xeroSyncOperation.findFirst.mockImplementation(
    async ({ where }: { where: { status?: { not?: string }; correlationKey?: string; requestPayload?: { path: string[]; array_contains?: string[] } } }) => {
      if (where.requestPayload?.path[0] === "coveredPaymentIntentIds") {
        const intent = where.requestPayload.array_contains?.[0];
        return (
          outbox.gapRows.find(
            (row) =>
              row.status !== where.status?.not && (row.requestPayload.coveredPaymentIntentIds as string[]).includes(intent as string),
          ) ?? null
        );
      }
      return null;
    },
  );
  mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1", amountCents: 4000 });
  // No live link on a gap invoice's change unless a case says so.
  mocks.prisma.xeroObjectLink.findFirst.mockResolvedValue(null);
  mocks.prisma.xeroSyncOperation.updateMany.mockResolvedValue({ count: 1 });
  mocks.prisma.paymentTransaction.findMany.mockResolvedValue([releaseRow]);
  mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([]);
  mocks.prisma.payment.findUnique.mockResolvedValue({ bookingId: "bk-12345678", xeroInvoiceId: "inv-1", transactions: [releaseRow] });
  mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }) =>
    where.entityType === "PAYMENT" && outbox.inDoubt && matchesWhere(outbox.inDoubt, { status: where.status }) ? [outbox.inDoubt] : [],
  );
  mocks.claimAlertCooldown.mockResolvedValue(true);
  // Not a late capture unless a case says so (#4380).
  mocks.prisma.manualRefundTask.findMany.mockResolvedValue([]);
  mocks.prisma.manualRefundTask.findUnique.mockResolvedValue(null);
  mocks.prisma.paymentRecoveryOperation.findFirst.mockResolvedValue(null);
  // No intent-cancel claim: no capture landed after a cancel unless a case says so.
  mocks.prisma.paymentRecoveryOperation.findMany.mockResolvedValue([]);
  mocks.paidAnotherWay.mockResolvedValue(null);
});

describe("recordCreditReleasePayments", () => {
  it("records the card payment on the booking's invoice, dated the day Stripe took it, under a stable key", async () => {
    const d = deps();
    const result = await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(result).toEqual({ recorded: 1, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
    expect(d.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "PaymentTransaction",
        localId: "ask-1",
        invoiceId: "inv-1",
        amountCents: 4000,
        idempotencyKey: creditReleasePaymentIdempotencyKey("ask-1", "inv-1"),
        reference: "Stripe pi_1",
        role: CREDIT_RELEASE_PAYMENT_ROLE,
        date: "2026-06-30",
      }),
    );
  });

  it("does nothing for a request whose payment is already linked", async () => {
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([{ localId: "ask-1" }]);
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
    expect(d.createPayment).not.toHaveBeenCalled();
  });

  it("waits when the booking has no invoice yet", async () => {
    mocks.prisma.payment.findUnique.mockResolvedValue({ bookingId: "bk-12345678", xeroInvoiceId: null, transactions: [releaseRow] });
    const d = deps();
    expect((await recordCreditReleasePayments({ deps: d, now: NOW })).waiting).toBe(1);
    expect(d.createPayment).not.toHaveBeenCalled();
  });

  it.each([
    ["the invoice is already paid", { due: 0, status: "PAID" }],
    ["the invoice is void", { due: 4000, status: "VOIDED" }],
    ["the invoice owes less than the card took", { due: 1000 }],
    ["Xero omitted the amount due", { due: null }],
  ])("fails closed and tells an officer once when %s", async (_name, over) => {
    const d = deps(over);
    const result = await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(result.held).toBe(1);
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
  });

  it("does not repeat an alert inside its cooldown", async () => {
    mocks.claimAlertCooldown.mockResolvedValue(false);
    await recordCreditReleasePayments({ deps: deps({ due: 0, status: "PAID" }), now: NOW });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("waits when Xero cannot be read", async () => {
    const d = deps();
    d.readInvoiceBalance.mockRejectedValue(new Error("timeout"));
    expect((await recordCreditReleasePayments({ deps: d, now: NOW })).waiting).toBe(1);
    expect(d.createPayment).not.toHaveBeenCalled();
  });

  it("holds an unexplainable chain for an officer instead of guessing", async () => {
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678",
      xeroInvoiceId: "inv-1",
      transactions: [
        { ...releaseRow, id: "ask-0", status: PaymentStatus.PENDING, stripePaymentIntentId: "pi_0" },
        { ...releaseRow, id: "ask-1", reason: null, carriedAskCents: 100, amountCents: 5000 },
      ],
    });
    mocks.prisma.payment.findMany.mockResolvedValue([{ id: "pay-1", transactions: [{ id: "ask-0" }, { id: "ask-1" }] }]);
    const d = deps();
    const result = await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(result.held).toBe(1);
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
  });

  it("selects payments by a recent credit-release request AND a captured card payment, so unpaid requests never fill the slice", async () => {
    await recordCreditReleasePayments({ deps: deps(), now: NOW });
    const where = mocks.prisma.payment.findMany.mock.calls[0]![0].where;
    const [release, captured] = where.AND;
    const since = new Date(NOW.getTime() - CREDIT_RELEASE_PAYMENT_LOOKBACK_MS);
    expect(release.OR[0].transactions.some).toMatchObject({ reason: CREDIT_RELEASE_ASK_REASON, withdrawnAt: null, createdAt: { gt: since } });
    // MUTATION A2 (#4380): a late capture's window runs from its treasurer's decision, not its request.
    expect(release.OR[1].transactions.some).toMatchObject({ reason: CREDIT_RELEASE_ASK_REASON, withdrawnAt: null });
    expect(release.OR[1].transactions.some.createdAt).toBeUndefined();
    // MUTATION (delta review, L5): only the approval task, or a paid-another-way close, opens the window;
    // any other task completed within it revives no old request.
    const window = { OR: release.OR[1].manualRefundTasks.some.OR };
    const base = { lateCaptureApprovalIntentId: null, status: "COMPLETED", kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: null, completedAt: NOW };
    expect(matchesWhere({ ...base, lateCaptureApprovalIntentId: "pi_late", status: "OPEN", completedAt: null }, window)).toBe(true);
    expect(matchesWhere({ ...base, lateCaptureApprovalIntentId: "pi_late", status: "DISMISSED" }, window)).toBe(true);
    expect(matchesWhere({ ...base, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `${CARD_REFUND_PAID_ANOTHER_WAY_KEY_PREFIX}op-1` }, window)).toBe(true);
    expect(matchesWhere(base, window)).toBe(false);
    expect(matchesWhere({ ...base, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "edit-refund-hand-back:op-1" }, window)).toBe(false);
    // Outside the window: neither revives it.
    const old = new Date(since.getTime() - 1);
    expect(matchesWhere({ ...base, lateCaptureApprovalIntentId: "pi_late", status: "DISMISSED", completedAt: old }, window)).toBe(false);
    expect(matchesWhere({ ...base, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: `${CARD_REFUND_PAID_ANOTHER_WAY_KEY_PREFIX}op-1`, completedAt: old }, window)).toBe(false);
    expect(captured.OR[0].transactions.some.status.in).toEqual([PaymentStatus.SUCCEEDED, PaymentStatus.PARTIALLY_REFUNDED]);
    // MUTATION A1 (#4380): a refunded capture only where a late-capture task owns one on the payment.
    expect(captured.OR[1]).toMatchObject({
      transactions: { some: { status: PaymentStatus.REFUNDED } },
      manualRefundTasks: { some: { lateCaptureApprovalIntentId: { not: null } } },
    });
  });

  it("stamps the link as one whose card refunds get their own notes (the #4380 cut-over)", async () => {
    const d = deps();
    await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(d.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { invoiceId: "inv-1", amountCents: 4000, paymentIntentId: "pi_1", notesRefunds: true } }),
    );
  });

  it("skips a payment whose requests are all recorded already", async () => {
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([{ localId: "ask-1" }]);
    await recordCreditReleasePayments({ deps: deps(), now: NOW });
    expect(mocks.prisma.payment.findUnique).not.toHaveBeenCalled();
  });

  describe("an attempt that never finished (ALP-1271)", () => {
    const STALE_MS = STALE_RUNNING_XERO_OPERATION_MINUTES * 60 * 1000;
    const ago = (ms: number) => new Date(NOW.getTime() - ms);
    const running = (ms: number) => ({ status: "RUNNING" as const, startedAt: ago(ms), createdAt: ago(ms) });

    async function expectHeldAsStuck() {
      const d = deps({ due: 0, status: "PAID" });
      expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toMatchObject({ held: 1, waiting: 0, recorded: 0 });
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(d.readInvoiceBalance).not.toHaveBeenCalled();
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
      const detail = mocks.sendAlert.mock.calls[0]![0].errorMessage;
      expect(detail).toContain("may already be there");
      // Resolve refuses a RUNNING row, so the officer is told the step before it.
      expect(detail).toMatch(/Mark failed.*Resolve \(fixed in Xero\)/);
      expect(detail).toContain("queued or has no start time");
      expect(detail).not.toContain("refund the card payment");
    }

    it.each([
      ["three minutes old", 3 * 60 * 1000],
      ["exactly at the threshold", STALE_MS],
    ])("MUTATION: one %s may be a live send: it waits, sending nothing and telling nobody", async (_name, age) => {
      outbox.inDoubt = running(age);
      const d = deps();
      expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toMatchObject({ waiting: 1, held: 0, recorded: 0 });
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    });

    it.each([
      ["just past the threshold", STALE_MS + 1],
      ["an hour old", 60 * 60 * 1000],
      ["thirteen hours old", 13 * 60 * 60 * 1000],
    ])("MUTATION: one %s is held for an officer and never sent again", async (_name, age) => {
      outbox.inDoubt = running(age);
      await expectHeldAsStuck();
    });

    it("MUTATION: one with no start time ages from its creation, so it is not waited for unseen", async () => {
      outbox.inDoubt = { ...running(STALE_MS + 1), startedAt: null };
      await expectHeldAsStuck();
    });

    it("a queued one is held at once: nothing sends it", async () => {
      outbox.inDoubt = { status: "PENDING", startedAt: null, createdAt: ago(1000) };
      await expectHeldAsStuck();
    });

    it("MUTATION: Mark failed immediately after the attempt read cannot hide the payment", async () => {
      const active = running(60 * 60 * 1000);
      const failed = { ...active, status: "FAILED", lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, manuallyResolvedAt: null };
      let current: typeof active | typeof failed = active;
      mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }) => {
        const row = current;
        current = failed;
        return matchesWhere(row, { status: where.status }) ? [row] : [];
      });
      const payment = deps();
      expect(await recordCreditReleasePayments({ deps: payment, now: NOW })).toMatchObject({ held: 1 });
      expect(payment.createPayment).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ["an attempt Xero never answered (ALP-1198)", XERO_WRITE_UNANSWERED_ERROR_CODE],
    ["a stuck attempt an officer marked failed (ALP-1271)", XERO_ORPHANED_STALE_RUNNING_ERROR_CODE],
  ])("%s", (_name, lastErrorCode) => {
    const unanswered = (over: { manuallyResolvedAt?: Date } = {}) => ({
      status: "FAILED",
      createdAt: new Date(NOW.getTime() - 2 * CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS),
      lastErrorCode,
      manuallyResolvedAt: null,
      ...over,
    });

    it("MUTATION: is never sent again, nor its lower balance read as paid twice; an officer is told to look in Xero", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue([unanswered()]);
      const d = deps({ due: 0, status: "PAID" });
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).held).toBe(1);
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(d.readInvoiceBalance).not.toHaveBeenCalled();
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
      expect(mocks.sendAlert.mock.calls[0]![0].errorMessage).toContain("may already be there");
      expect(mocks.sendAlert.mock.calls[0]![0].errorMessage).not.toContain("refund the card payment");
    });

    it("MUTATION: once an officer has resolved it, the payment is done: nothing is sent and nobody is told again", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue([unanswered({ manuallyResolvedAt: NOW })]);
      const d = deps({ due: 0, status: "PAID" });
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).held).toBe(1);
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    });

    it("MUTATION: a resolved payment leaves the run's slot for the next payment", async () => {
      mocks.prisma.payment.findMany.mockResolvedValue([
        { id: "pay-resolved", transactions: [{ id: "ask-resolved" }] },
        { id: "pay-1", transactions: [{ id: "ask-1" }] },
      ]);
      mocks.prisma.payment.findUnique.mockResolvedValueOnce({
        bookingId: "bk-resolved", xeroInvoiceId: "inv-resolved",
        transactions: [{ ...releaseRow, id: "ask-resolved", stripePaymentIntentId: "pi_resolved" }],
      });
      mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }) =>
        where.localId === "ask-resolved" ? [unanswered({ manuallyResolvedAt: NOW })] : [],
      );
      const payment = deps();
      expect(await recordCreditReleasePayments({ limit: 1, deps: payment, now: NOW })).toMatchObject({ held: 1, recorded: 1 });
      expect(payment.createPayment).toHaveBeenCalledWith(expect.objectContaining({ localId: "ask-1" }));
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    });
  });

  describe("retries", () => {
    const failedAt = (ms: number) => ({ status: "FAILED", createdAt: new Date(NOW.getTime() - ms) });

    it("backs off for an hour after a failed attempt", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue([failedAt(CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS - 1000)]);
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).waiting).toBe(1);
      expect(d.createPayment).not.toHaveBeenCalled();
    });

    it("tries again once the back-off has passed", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue([failedAt(CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS + 1000)]);
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).recorded).toBe(1);
    });

    it("stops at the attempt cap", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue(
        Array.from({ length: CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS }, (_, i) => failedAt((i + 2) * CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS)),
      );
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).failed).toBe(1);
      expect(d.createPayment).not.toHaveBeenCalled();
    });

    it("counts a failed record, and alerts on the last allowed attempt", async () => {
      mocks.prisma.xeroSyncOperation.findMany.mockResolvedValue(
        Array.from({ length: CREDIT_RELEASE_PAYMENT_MAX_ATTEMPTS - 1 }, (_, i) => failedAt((i + 2) * CREDIT_RELEASE_PAYMENT_RETRY_AFTER_MS)),
      );
      const d = deps();
      d.createPayment.mockRejectedValue(new Error("400"));
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).failed).toBe(1);
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    });
  });
});

/*
  #4380 (`INV-ADDPAY-046`, `INV-PAY-110`): a late capture on a cancelled booking
  is recorded only once the one decision every recorder asks says the club keeps
  it (or its approved refund was closed as paid another way). The real decision
  runs here; only its reads are stubbed.
*/
describe("#4380: a late capture on a cancelled booking", () => {
  const capturedRow = { paymentId: "pay-1", status: PaymentStatus.SUCCEEDED, amountCents: 4000 };
  function lateCapture(task: { status: "OPEN" | "COMPLETED" | "DISMISSED" } | { automatic: true }) {
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CANCELLED" }, transactions: [releaseRow],
    });
    mocks.prisma.paymentTransaction.findUnique.mockResolvedValue(capturedRow);
    if ("automatic" in task) {
      mocks.prisma.manualRefundTask.findMany.mockResolvedValue([
        { lateCaptureApprovalIntentId: null, reason: automaticCancelledBookingRefundTaskReasons("pi_1")[1], status: "COMPLETED" },
      ]);
      return;
    }
    mocks.prisma.manualRefundTask.findMany.mockResolvedValue([{ lateCaptureApprovalIntentId: "pi_1", reason: null, status: task.status }]);
    mocks.prisma.manualRefundTask.findUnique.mockResolvedValue({ status: task.status });
  }

  it("MUTATION: waits, writing nothing and telling nobody, while the treasurer decides", async () => {
    lateCapture({ status: "OPEN" });
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 1, refunded: 0, clearedAtCancel: 0 });
    expect(d.readInvoiceBalance).not.toHaveBeenCalled();
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).not.toHaveBeenCalled();
    expect(mocks.answerKept).not.toHaveBeenCalled();
  });

  it.each([
    ["the treasurer approved its refund", { status: "COMPLETED" as const }],
    ["the webhook refunded it automatically, with no task", { automatic: true as const }],
  ])("MUTATION: never records it where %s", async (_name, task) => {
    lateCapture(task);
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 0, refunded: 1, clearedAtCancel: 0 });
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it.each([
    ["the treasurer kept it", { status: "DISMISSED" as const }, null, PaymentStatus.SUCCEEDED],
    // MUTATION A1: the close marked the capture REFUNDED; it is planned as it was captured.
    ["its approved refund was closed as paid another way", { status: "COMPLETED" as const }, { id: "close-1" }, PaymentStatus.REFUNDED],
  ])("records it where %s, then answers any refund already taken", async (_name, task, close, status) => {
    lateCapture(task);
    const row = { ...releaseRow, status };
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CANCELLED" }, transactions: [row],
    });
    mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ ...capturedRow, status });
    mocks.paidAnotherWay.mockResolvedValue(close);
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 1, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
    expect(d.createPayment).toHaveBeenCalledWith(expect.objectContaining({ invoiceId: "inv-1", amountCents: 4000 }));
    expect(mocks.answerKept).toHaveBeenCalledWith("pi_1");
  });

  it("MUTATION: a partly refunded late capture tells nobody to record it by hand while the treasurer decides", async () => {
    lateCapture({ status: "OPEN" });
    const partly = { ...releaseRow, status: PaymentStatus.PARTIALLY_REFUNDED };
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CANCELLED" }, transactions: [partly],
    });
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 1, refunded: 0, clearedAtCancel: 0 });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
    // #4380: kept, it still owes its receipt, so it is recorded as it was captured and its refund noted.
    lateCapture({ status: "DISMISSED" });
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CANCELLED" }, transactions: [partly],
    });
    mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ ...capturedRow, status: PaymentStatus.PARTIALLY_REFUNDED });
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 1, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
    expect(mocks.sendAlert).not.toHaveBeenCalled();
    expect(d.createPayment).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 4000 }));
    expect(mocks.answerKept).toHaveBeenCalledWith("pi_1");
  });

  it("MUTATION A3: stands down, telling nobody, where the cancel's clearing note took the booking invoice to nothing owed", async () => {
    lateCapture({ status: "DISMISSED" });
    mocks.prisma.manualRefundTask.findUnique.mockResolvedValue({ status: "DISMISSED", bookingId: "bk-12345678" });
    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: { where: { entityType?: string } }) =>
      where.entityType === "CREDIT_NOTE" ? [{ requestPayload: { clearsUnpaidInvoice: true, bookingId: "bk-12345678" } }] : [],
    );
    const d = deps({ due: 0, status: "PAID" });
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 1 });
    expect(d.readInvoiceBalance).not.toHaveBeenCalled();
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).not.toHaveBeenCalled();
    // A note scoped to a cash-credit review clears part of a paid invoice, never this: recorded as usual.
    mocks.prisma.xeroSyncOperation.findMany.mockImplementation(async ({ where }: { where: { entityType?: string } }) =>
      where.entityType === "CREDIT_NOTE" ? [{ requestPayload: { clearsUnpaidInvoice: true, reviewTaskId: "review-1" } }] : [],
    );
    expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).recorded).toBe(1);
  });

  it("MUTATION B1: waits for a capture that landed after the cancel and has no record yet, then follows up once the webhook writes it", async () => {
    mocks.prisma.payment.findUnique.mockResolvedValue({
      bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CANCELLED" }, transactions: [releaseRow],
    });
    // The cancel's claim on the intent: it landed after the cancel.
    mocks.prisma.paymentRecoveryOperation.findMany.mockResolvedValue([{ paymentIntentId: "pi_1" }]);
    const d = deps();
    expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 1, refunded: 0, clearedAtCancel: 0 });
    expect(d.createPayment).not.toHaveBeenCalled();
    expect(mocks.sendAlert).not.toHaveBeenCalled();
  });

  it("MUTATION B1: re-reads the late-capture record after recording, so a record the webhook wrote meanwhile gets its follow-up", async () => {
    let reads = 0;
    mocks.prisma.manualRefundTask.findMany.mockImplementation(async () =>
      reads++ === 0 ? [] : [{ lateCaptureApprovalIntentId: "pi_1", reason: null, status: "DISMISSED" }],
    );
    expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).recorded).toBe(1);
    expect(mocks.answerKept).toHaveBeenCalledWith("pi_1");
  });

  it("MUTATION A6: asks the follow-up again of a recorded late capture refunded since, so one lost to a crash is made up", async () => {
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([{ localId: "ask-1", metadata: { paymentIntentId: "pi_1", invoiceId: "inv-1", amountCents: 4000 } }]);
    mocks.prisma.paymentTransaction.findMany.mockImplementation(async ({ where }: { where: { status?: { in: string[] } } }) =>
      where.status?.in.includes(PaymentStatus.REFUNDED) ? [{ stripePaymentIntentId: "pi_1" }] : [releaseRow],
    );
    mocks.prisma.manualRefundTask.findMany.mockResolvedValue([{ lateCaptureApprovalIntentId: "pi_1", reason: null, status: "COMPLETED" }]);
    const d = deps();
    await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(mocks.answerKept).toHaveBeenCalledWith("pi_1");
    expect(d.createPayment).not.toHaveBeenCalled();
    // Not refunded: nothing to follow up.
    mocks.answerKept.mockClear();
    mocks.prisma.paymentTransaction.findMany.mockImplementation(async () => []);
    await recordCreditReleasePayments({ deps: d, now: NOW });
    expect(mocks.answerKept).not.toHaveBeenCalled();
  });

  it("asks nothing of a capture that is not late, and follows up nothing", async () => {
    const d = deps();
    expect((await recordCreditReleasePayments({ deps: d, now: NOW })).recorded).toBe(1);
    expect(mocks.prisma.manualRefundTask.findUnique).not.toHaveBeenCalled();
    expect(mocks.answerKept).not.toHaveBeenCalled();
  });

  it("runs no follow-up where the late capture was not recorded", async () => {
    lateCapture({ status: "DISMISSED" });
    const d = deps({ due: 0, status: "PAID" });
    expect((await recordCreditReleasePayments({ deps: d, now: NOW })).held).toBe(1);
    expect(mocks.answerKept).not.toHaveBeenCalled();
  });

  it("MUTATION: a payment that only stood down does not use up the run's limit", async () => {
    mocks.prisma.payment.findMany.mockResolvedValue([
      { id: "pay-late", transactions: [{ id: "ask-late" }] },
      { id: "pay-1", transactions: [{ id: "ask-1" }] },
    ]);
    const lateRow = { ...releaseRow, id: "ask-late", stripePaymentIntentId: "pi_late" };
    mocks.prisma.payment.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      where.id === "pay-late"
        ? { bookingId: "bk-late", xeroInvoiceId: "inv-late", booking: { status: "CANCELLED" }, transactions: [lateRow] }
        : { bookingId: "bk-12345678", xeroInvoiceId: "inv-1", booking: { status: "CONFIRMED" }, transactions: [releaseRow] },
    );
    mocks.prisma.manualRefundTask.findMany.mockImplementation(async ({ where }: { where: { OR: Array<{ lateCaptureApprovalIntentId?: { in: string[] } }> } }) =>
      where.OR[0]!.lateCaptureApprovalIntentId!.in.includes("pi_late")
        ? [{ lateCaptureApprovalIntentId: "pi_late", reason: null, status: "OPEN" }]
        : [],
    );
    mocks.prisma.manualRefundTask.findUnique.mockResolvedValue({ status: "OPEN" });
    const d = deps();
    expect(await recordCreditReleasePayments({ limit: 1, deps: d, now: NOW })).toEqual({ recorded: 1, held: 0, failed: 0, waiting: 1, refunded: 0, clearedAtCancel: 0 });
    expect(d.createPayment).toHaveBeenCalledWith(expect.objectContaining({ localId: "ask-1" }));
  });
});

describe("#4494: one recorder per capture, beside a #3980 gap invoice", () => {
  // A release request carried into an edit's request and paid together: 40.00 is the sweep's, 60.00 the edit's.
  const mixedChain = [
    { ...releaseRow, id: "ask-1", status: PaymentStatus.PENDING, stripePaymentIntentId: null },
    { ...releaseRow, id: "edit-1", reason: "edit_price_increase", amountCents: 10000, carriedAskCents: 4000, stripePaymentIntentId: "pi_mix" },
  ];

  describe("the sweep", () => {
    it("MUTATION (a): holds, and tells an officer once, where a gap invoice that sent already took part of the capture", async () => {
      outbox.gapRows = [gapRow("SUCCEEDED", "pi_1", 1000)];
      const d = deps();
      expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 1, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
      expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(expect.objectContaining({ key: "credit-release-payment-gap-overlap:ask-1" }));
    });

    it("MUTATION (b): records where the gap invoice took only the edit's own part of the capture", async () => {
      mocks.prisma.payment.findUnique.mockResolvedValue({ bookingId: "bk-12345678", xeroInvoiceId: "inv-1", transactions: mixedChain });
      mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1", amountCents: 10000 });
      outbox.gapRows = [gapRow("SUCCEEDED", "pi_mix", 6000)];
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).recorded).toBe(1);
      expect(d.createPayment).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 4000, reference: "Stripe pi_mix" }));
      // One cent more than the edit's part overlaps.
      outbox.gapRows = [gapRow("SUCCEEDED", "pi_mix", 6001)];
      expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).held).toBe(1);
    });

    it("(c): holds beside a legacy gap invoice that names the capture with no cents, once it may have sent", async () => {
      outbox.gapRows = [gapRow("FAILED", "pi_1", undefined, { lastErrorCode: "ORPHANED_STALE_RUNNING" })];
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).held).toBe(1);
      expect(d.createPayment).not.toHaveBeenCalled();
    });

    it("MUTATION (d): ignores a CANCELLED gap invoice", async () => {
      outbox.gapRows = [gapRow("CANCELLED", "pi_1", 4000)];
      const d = deps();
      expect((await recordCreditReleasePayments({ deps: d, now: NOW })).recorded).toBe(1);
    });

    it.each([
      ["queued", gapRow("PENDING", "pi_1", 1000)],
      ["sending", gapRow("RUNNING", "pi_1", 1000)],
      ["failed before Xero made anything", gapRow("FAILED", "pi_1", 1000, { responsePayload: { message: "Account code 200 has been archived" } })],
    ])("MUTATION (e): waits, telling nobody, for a gap invoice %s - its send re-checks the overlap", async (_name, row) => {
      outbox.gapRows = [row];
      const d = deps();
      expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 0, failed: 0, waiting: 1, refunded: 0, clearedAtCancel: 0 });
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    });

    it.each([
      ["a Xero invoice on its row", { xeroObjectId: "inv-gap" }],
      ["a response naming an invoice", { responsePayload: { invoice: { invoices: [{ invoiceID: "inv-gap" }] } } }],
      ["a stale-RUNNING reset", { lastErrorCode: "ORPHANED_STALE_RUNNING" }],
    ])("MUTATION (f): holds for a FAILED gap invoice whose payment may be in Xero: %s", async (_name, over) => {
      outbox.gapRows = [gapRow("FAILED", "pi_1", 1000, over as Partial<GapRow>)];
      expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).held).toBe(1);
    });

    it("MUTATION (f) d-1: holds for a FAILED gap invoice whose send stored its invoice body - the payment may have landed before its completion failed", async () => {
      const row = gapRow("FAILED", "pi_1", 1000);
      outbox.gapRows = [{ ...row, requestPayload: { ...row.requestPayload, invoices: [{ type: "ACCREC" }] } }];
      expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).held).toBe(1);
      expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(expect.objectContaining({ key: "credit-release-payment-gap-overlap:ask-1" }));
    });

    it.each([
      ["marked non-replayable", "FAILED", { replayable: false }, "record the card payment against the booking's invoice by hand"],
      ["queued longer than the wait bound", "PENDING", { createdAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000) }, "Retry that operation"],
    ])("MUTATION (g) d-3: holds, and tells an officer which row, for an unsent gap invoice %s", async (_name, status, over, says) => {
      outbox.gapRows = [gapRow(status, "pi_1", 1000, over as Partial<GapRow>)];
      const d = deps();
      expect(await recordCreditReleasePayments({ deps: d, now: NOW })).toEqual({ recorded: 0, held: 1, failed: 0, waiting: 0, refunded: 0, clearedAtCancel: 0 });
      expect(d.createPayment).not.toHaveBeenCalled();
      expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(expect.objectContaining({ key: "credit-release-payment-gap-unsent:ask-1" }));
      const message = mocks.sendAlert.mock.calls[0]![0].errorMessage as string;
      expect(message).toContain(outbox.gapRows[0]!.id);
      expect(message).toContain(says);
    });

    it("r2-2: tells an officer what to do by why the gap invoice is unsent, and never to cancel it", () => {
      const runs = gapUnsentAlertDetail({ operationId: "op-gap", rerunnable: true });
      expect(runs).toContain("Retry that operation in Xero Operations, or wait for it to send");
      expect(runs).toContain("recorded automatically");
      expect(runs).not.toMatch(/by hand|cancel/i);
      const stuck = gapUnsentAlertDetail({ operationId: "op-gap", rerunnable: false });
      expect(stuck).toContain("will not be recorded automatically");
      expect(stuck).toContain("record the card payment against the booking's invoice by hand");
      expect(stuck).toContain("Do not resolve the extra invoice");
      expect(stuck).not.toMatch(/cancel|Retry that/i);
    });

    it("MUTATION (f): holds for a FAILED gap invoice with a live invoice or payment link on its change", async () => {
      outbox.gapRows = [gapRow("FAILED", "pi_1", 1000)];
      mocks.prisma.xeroObjectLink.findFirst.mockResolvedValue({ id: "link-gap" });
      expect((await recordCreditReleasePayments({ deps: deps(), now: NOW })).held).toBe(1);
      expect(mocks.prisma.xeroObjectLink.findFirst).toHaveBeenCalledWith({
        where: {
          localModel: "BookingModification",
          localId: "mod-gap",
          role: { in: ["SUPPLEMENTARY_INVOICE", "SUPPLEMENTARY_INVOICE_PAYMENT"] },
          active: true,
        },
        select: { id: true },
      });
    });
  });

  describe("gapPaymentOverlapsCreditRelease (the gap invoice's send)", () => {
    const ask = (payload: Record<string, unknown>) => gapPaymentOverlapsCreditRelease({ operationId: "op-gap", bookingId: "bk-12345678", payload });
    beforeEach(() => {
      mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([]);
    });

    it("MUTATION: says so, and tells an officer once, where a capture it pays from is the sweep's", async () => {
      const row = gapRow("RUNNING", "pi_1", 3000);
      outbox.gapRows = [row];
      await expect(ask(row.requestPayload)).resolves.toBe(true);
      expect(mocks.claimAlertCooldown).toHaveBeenCalledWith(expect.objectContaining({ key: "credit-release-gap-payment-overlap:op-gap" }));
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    });

    it("MUTATION: lets it pay from the edit's own part of a capture it shares with the sweep", async () => {
      mocks.prisma.paymentTransaction.findMany.mockResolvedValue(mixedChain);
      mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1", amountCents: 10000 });
      const row = gapRow("RUNNING", "pi_mix", 6000);
      outbox.gapRows = [row];
      await expect(ask(row.requestPayload)).resolves.toBe(false);
      expect(mocks.sendAlert).not.toHaveBeenCalled();
    });

    it("MUTATION: counts what the sweep already recorded (its CREDIT_RELEASE_PAYMENT link) where the ledger no longer gives a share", async () => {
      mocks.prisma.paymentTransaction.findMany.mockResolvedValue([]);
      mocks.prisma.paymentTransaction.findUnique.mockResolvedValue({ paymentId: "pay-1", amountCents: 5000 });
      const row = gapRow("RUNNING", "pi_1", 3000);
      outbox.gapRows = [row];
      await expect(ask(row.requestPayload)).resolves.toBe(false);
      mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([{ metadata: { paymentIntentId: "pi_1", amountCents: 4000 } }]);
      await expect(ask(row.requestPayload)).resolves.toBe(true);
      expect(mocks.prisma.xeroObjectLink.findMany).toHaveBeenLastCalledWith({
        where: { role: CREDIT_RELEASE_PAYMENT_ROLE, active: true, metadata: { path: ["paymentIntentId"], equals: "pi_1" } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { metadata: true },
      });
    });

    it("reads nothing for a gap invoice that pays from no capture", async () => {
      await expect(ask({ primaryInvoiceGap: true, coveredPaymentIntentIds: [] })).resolves.toBe(false);
      expect(mocks.prisma.paymentTransaction.findUnique).not.toHaveBeenCalled();
    });
  });
});

describe("#4494 fix round: the unpaid payload a gap invoice is sent with", () => {
  const sent = gapRow("RUNNING", "pi_1", 3000);
  beforeEach(() => {
    mocks.prisma.xeroObjectLink.findMany.mockResolvedValue([]);
    outbox.gapRows = [sent];
  });

  it("MUTATION: names nothing where its payment provably never reached Xero", async () => {
    mocks.prisma.xeroSyncOperation.findUnique.mockResolvedValue(sent);
    await expect(unpaidGapPayloadIfOverlapping({ operationId: sent.id, bookingId: "bk-12345678", payload: sent.requestPayload })).resolves.toEqual({
      ...sent.requestPayload,
      recordPayment: false,
      coveredPaymentIntentIds: [],
      coveredCaptureCents: {},
    });
  });

  it("MUTATION d-1: keeps naming its captures on a FAILED row whose earlier send stored its invoice body", async () => {
    const failed = { ...sent, status: "FAILED", requestPayload: { ...sent.requestPayload, invoices: [{ type: "ACCREC" }] } };
    outbox.gapRows = [failed];
    mocks.prisma.xeroSyncOperation.findUnique.mockResolvedValue(failed);
    await expect(unpaidGapPayloadIfOverlapping({ operationId: failed.id, bookingId: "bk-12345678", payload: failed.requestPayload })).resolves.toEqual({
      ...failed.requestPayload,
      recordPayment: false,
    });
  });

  it("MUTATION: keeps naming its captures where an earlier attempt's payment may be in Xero, so the sweep keeps holding", async () => {
    mocks.prisma.xeroSyncOperation.findUnique.mockResolvedValue({ ...sent, lastErrorCode: "ORPHANED_STALE_RUNNING" });
    await expect(unpaidGapPayloadIfOverlapping({ operationId: sent.id, bookingId: "bk-12345678", payload: sent.requestPayload })).resolves.toEqual({
      ...sent.requestPayload,
      recordPayment: false,
    });
  });

  it("is null where nothing overlaps, or the payload is no paying gap invoice", async () => {
    mocks.prisma.paymentTransaction.findMany.mockResolvedValue([]);
    await expect(unpaidGapPayloadIfOverlapping({ operationId: sent.id, bookingId: "bk-12345678", payload: sent.requestPayload })).resolves.toBeNull();
    await expect(
      unpaidGapPayloadIfOverlapping({ operationId: sent.id, bookingId: "bk-12345678", payload: { ...sent.requestPayload, recordPayment: false } }),
    ).resolves.toBeNull();
    await expect(unpaidGapPayloadIfOverlapping({ operationId: sent.id, bookingId: "bk-12345678", payload: { paymentIntentId: "pi_1" } })).resolves.toBeNull();
  });

  describe("skipPartialGapRepairPayment (an officer's repair of a PARTIAL gap invoice)", () => {
    const claim = { id: "op-gap-PARTIAL", startedAt: NOW };
    const partial = gapRow("PARTIAL", "pi_1", 3000, { xeroObjectId: "inv-gap" });
    const operation = { id: partial.id, localModel: "BookingModification", requestPayload: { ...partial.requestPayload, bookingId: "bk-12345678" } };

    it("MUTATION: writes the unpaid payload, still naming its captures, under the repair's claim, and closes with the reason", async () => {
      outbox.gapRows = [{ ...partial, status: "RUNNING" }];
      mocks.prisma.xeroSyncOperation.findUnique.mockResolvedValue({ ...partial, status: "RUNNING" });
      const skip = await skipPartialGapRepairPayment(operation, claim);
      expect(skip).toEqual({
        paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: expect.stringContaining("credit used in Xero") },
        message: expect.stringContaining("Closed without recording a payment."),
      });
      expect(mocks.prisma.xeroSyncOperation.updateMany).toHaveBeenCalledWith({
        where: { id: claim.id, status: "RUNNING", startedAt: NOW },
        // (The fixture's digit-run booking id is masked by the payload writer's redaction; real ids are cuids.)
        data: {
          requestPayload: expect.objectContaining({
            primaryInvoiceGap: true,
            recordPayment: false,
            coveredPaymentIntentIds: ["pi_1"],
            coveredCaptureCents: { pi_1: 3000 },
          }),
        },
      });
      expect(mocks.sendAlert).toHaveBeenCalledTimes(1);
    });

    it("MUTATION d-2: skips a gap payload already set unpaid - an earlier repair whose close failed - without asking again or writing", async () => {
      const decided = { ...operation, requestPayload: { ...operation.requestPayload, recordPayment: false } };
      mocks.prisma.paymentTransaction.findMany.mockResolvedValue([]);
      await expect(skipPartialGapRepairPayment(decided, claim)).resolves.toEqual(
        expect.objectContaining({ paymentOutcome: expect.objectContaining({ payment: null, paymentSkipped: true }) }),
      );
      expect(mocks.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    // ALP-1119: an officer's Retry raises the invoice on a new row; what it pays for stays on the row that was queued.
    const retried = { id: "op-retried", localModel: "BookingModification", requestPayload: { invoices: [{}] } };
    const retriedClaim = { id: "op-retried", startedAt: NOW };

    it("MUTATION ALP-1119: decides on the queued row's request and writes the decision there, never on the retried row", async () => {
      outbox.gapRows = [{ ...partial, status: "FAILED" }];
      mocks.prisma.xeroSyncOperation.findUnique.mockResolvedValue({ ...partial, status: "FAILED" });
      await expect(skipPartialGapRepairPayment(retried, retriedClaim, { row: operation, recordPayment: true })).resolves.toEqual(
        expect.objectContaining({ paymentOutcome: expect.objectContaining({ payment: null, paymentSkipped: true }) }),
      );
      expect(mocks.prisma.xeroSyncOperation.updateMany).toHaveBeenCalledTimes(1);
      expect(mocks.prisma.xeroSyncOperation.updateMany).toHaveBeenCalledWith({
        where: { id: operation.id, status: "FAILED" },
        data: { requestPayload: expect.objectContaining({ primaryInvoiceGap: true, recordPayment: false }) },
      });
    });

    it("MUTATION ALP-1119: records no payment where the queued request, a combined invoice's or not, records none", async () => {
      const unpaidOwn = { id: "op-queued", requestPayload: { bookingId: "bk-12345678", recordPayment: false } };
      await expect(skipPartialGapRepairPayment(retried, retriedClaim, { row: unpaidOwn, recordPayment: false })).resolves.toEqual({
        paymentOutcome: { payment: null, paymentSkipped: true, paymentSkipReason: expect.stringContaining("records no card payment") },
        message: expect.stringContaining("Closed without recording a payment."),
      });
      expect(mocks.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    it("MUTATION ALP-1119: records no payment where another queued row sharing the key was set unpaid, though this one was not", async () => {
      await expect(skipPartialGapRepairPayment(retried, retriedClaim, { row: operation, recordPayment: false })).resolves.toEqual(
        expect.objectContaining({ paymentOutcome: expect.objectContaining({ payment: null, paymentSkipped: true }) }),
      );
      expect(mocks.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    it("MUTATION ALP-1119: records no payment for a change's own invoice once a request sharing its key was set unpaid", async () => {
      const ownRow = { id: "op-own", localModel: "BookingModification", requestPayload: { bookingId: "bk-12345678", recordPayment: true } };
      await expect(skipPartialGapRepairPayment(ownRow, { id: ownRow.id, startedAt: NOW }, { row: ownRow, recordPayment: true })).resolves.toBeNull();
      await expect(skipPartialGapRepairPayment(ownRow, { id: ownRow.id, startedAt: NOW }, { row: ownRow, recordPayment: false })).resolves.toEqual(
        expect.objectContaining({ message: expect.stringContaining("records no card payment") }),
      );
      expect(mocks.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });

    it("is null, writing nothing, for a repair that is not a gap invoice's", async () => {
      await expect(skipPartialGapRepairPayment({ ...operation, localModel: "Payment" }, claim)).resolves.toBeNull();
      await expect(skipPartialGapRepairPayment({ ...operation, requestPayload: { recordPayment: true } }, claim)).resolves.toBeNull();
      expect(mocks.prisma.xeroSyncOperation.updateMany).not.toHaveBeenCalled();
    });
  });
});
