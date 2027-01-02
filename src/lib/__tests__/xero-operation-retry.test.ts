import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  // `INV-PAY-101`: the settlement decision the repair leg shares with the
  // inline leg reads the Stripe account and the bank-transfer refund account
  // through these.
  getAccountMapping: vi.fn(),
  getResolvedAccountMapping: vi.fn(),
  holdsXeroOperationClaim: vi.fn(),
  findUniqueOperation: vi.fn(),
  updateManyOperation: vi.fn(),
  findUniqueSubscriptionCharge: vi.fn(),
  // #3994 F1: the requeue looks for a sibling resolved after the row was queued.
  findFirstOperation: vi.fn(),
  // ALP-1119: the supplementary creates on the retried row's anchor; none unless a case holds some.
  findManyOperation: vi.fn(),
  // ALP-1125: the retry's own row, claimed under the keys of the changes it bills.
  createOperation: vi.fn<(args: { data: Record<string, unknown> }) => Promise<{ id: string; startedAt: Date }>>(async () => ({ id: "op_retry", startedAt: new Date("2026-07-01T00:00:00.000Z") })),
  lockKey: vi.fn(),
  countPaymentTransaction: vi.fn(),
  findManyBookingModification: vi.fn().mockResolvedValue([]),
  findUniquePayment: vi.fn(),
  findUniqueMember: vi.fn(),
  updatePayment: vi.fn(),
  findUniqueBookingModification: vi.fn(),
  findUniqueBooking: vi.fn(),
  findFirstPaymentTransaction: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  buildXeroContactUpdatePayload: vi.fn(),
  shouldRepairXeroContactNameOrder: vi.fn(),
  findOrCreateXeroContact: vi.fn(),
  updateXeroContact: vi.fn(),
  createXeroInvoiceForBooking: vi.fn(),
  updateXeroBookingInvoiceForBooking: vi.fn(),
  createXeroEntranceFeeInvoice: vi.fn(),
  createXeroSupplementaryInvoice: vi.fn(),
  createXeroPaymentForInvoice: vi.fn(),
  createXeroCreditNote: vi.fn(),
  createUnappliedXeroCreditNote: vi.fn(),
  createUnappliedXeroCreditNoteForModification: vi.fn(),
  createXeroCreditNoteForModification: vi.fn(),
  findManyXeroObjectLink: vi.fn().mockResolvedValue([]),
  // #3924 round 10: a late charge's change invoice is told by its approval
  // task, and one already linked in Xero is refused.
  findUniqueManualRefundTask: vi.fn().mockResolvedValue(null),
  // #3924 round 12: what the linked change invoice's 409 names - the close's
  // share, and the card refunds no note answers.
  findLateCaptureRefundPaidAnotherWay: vi.fn().mockResolvedValue(null),
  readUnnotedLateCaptureCardRefunds: vi
    .fn()
    .mockResolvedValue({ byHandCents: 0, mayBeInXeroCents: 0, notesCanStillLand: false, notedLaterCents: 0 }),
  findFirstXeroObjectLink: vi.fn().mockResolvedValue(null),
  // #3548: the one read-back-then-settle the repair leg hands a note to.
  finishRefundCreditNoteSettlement: vi.fn().mockResolvedValue({ refundPaymentErr: null }),
  allocateCreditNoteToInvoice: vi.fn(),
  checkMembershipStatus: vi.fn(),
  createXeroMembershipCancellationCreditNote: vi.fn(),
  allocateAppliedCreditForBooking: vi.fn(),
  deallocateExcessAppliedCreditForBooking: vi.fn(),
  // #3953 round 9: the replay's recordPayment, asked again under the change's anchor lock.
  supplementaryReplayMayRecordPayment: vi.fn(),
  // #4494: the PARTIAL repair's credit-release check for a gap invoice (resets to undefined: repair as before).
  skipPartialGapRepairPayment: vi.fn(),
}));

// ALP-1300: a booking invoice's payment repair looks at the invoice in Xero first. Here it holds, live and under no
// reference of the app's, each payment the suite's links name: a link stands only while its payment is on the invoice.
vi.mock("@/lib/xero-invoice-balance", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-invoice-balance")),
  readXeroInvoice: vi.fn(async (invoiceID: string) => {
    const links: { xeroObjectId: string; xeroObjectType?: string; metadata?: { invoiceId?: string; amountCents?: number; amount?: number; status?: string } }[] = (await mocks.findManyXeroObjectLink()) ?? [];
    return {
      invoiceID,
      payments: links.filter((link) => link.xeroObjectType === "PAYMENT" && link.metadata?.invoiceId === invoiceID)
        .map(({ xeroObjectId, metadata }) => ({ paymentID: xeroObjectId, reference: "Recorded earlier", amount: metadata?.amount ?? (metadata?.amountCents === undefined ? undefined : metadata.amountCents / 100), status: metadata?.status ?? "AUTHORISED" })),
    };
  }),
}));
vi.mock("@/lib/xero-invoicing-guard", () =>
  import("@/lib/__tests__/helpers/xero-invoicing-guard-mock"),
);
vi.mock("@/lib/xero-partial-gap-repair-payment", () => ({
  skipPartialGapRepairPayment: async (...args: unknown[]) => (await mocks.skipPartialGapRepairPayment(...args)) ?? null,
}));

// #4259 review F2: the modification note repair re-checks its claim before each
// allocation. Held unless a test says it was lost.
vi.mock("@/lib/xero-operation-claim", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-operation-claim")),
  holdsXeroOperationClaim: async (...args: unknown[]) => (await mocks.holdsXeroOperationClaim(...args)) ?? true,
}));

vi.mock("@/lib/additional-capture-receipt-gate", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/additional-capture-receipt-gate")),
  supplementaryReplayMayRecordPayment: async (...args: unknown[]) =>
    (await mocks.supplementaryReplayMayRecordPayment(...args)) ?? { recordPayment: true, raisedUnpaid: false },
}));

vi.mock("@/lib/prisma", () => {
  const prisma = {
    // ALP-1125: the claim's own short transaction, on this same store.
    $transaction: async (run: (tx: unknown) => unknown) => run(prisma),
    $executeRaw: async (_sql: unknown, _namespace: string, key: string) => mocks.lockKey(key),
    xeroSyncOperation: {
      // #5228: a row's `queueType` column as enqueue writes it - its queued payload's own - unless a case sets it.
      findUnique: async (...a: unknown[]) => {
        const row = await mocks.findUniqueOperation(...a);
        if (!row || typeof row !== "object" || "queueType" in row) return row;
        const queueType = (row as { requestPayload?: { queueType?: unknown } | null }).requestPayload?.queueType;
        return typeof queueType === "string" ? { ...row, queueType } : row;
      },
      findUniqueOrThrow: (...a: unknown[]): unknown => prisma.xeroSyncOperation.findUnique(...a),
      create: mocks.createOperation,
      count: async () => 0,
      updateMany: mocks.updateManyOperation,
      findFirst: mocks.findFirstOperation,
      findMany: mocks.findManyOperation,
    },
    payment: {
      findUnique: mocks.findUniquePayment,
      // ALP-1312: the booking a payment known by its amount alone is asked about.
      findUniqueOrThrow: async () => ({ bookingId: "book_123" }),
      update: mocks.updatePayment,
    },
    member: {
      findUnique: mocks.findUniqueMember,
    },
    bookingModification: {
      findUnique: mocks.findUniqueBookingModification,
      findMany: mocks.findManyBookingModification,
    },
    booking: {
      findUnique: mocks.findUniqueBooking,
    },
    paymentTransaction: {
      findFirst: mocks.findFirstPaymentTransaction,
      // Only a case of a capture no change can be read from counts one.
      count: async () => (await mocks.countPaymentTransaction()) ?? 0,
      // ALP-1312: no other writer sent a card payment of this booking's.
      findMany: async () => [],
    },
    // #3971: a subscription invoice retry reads its charge first.
    membershipSubscriptionCharge: {
      findUnique: mocks.findUniqueSubscriptionCharge,
    },
    // #3535: a PARTIAL clearing note's repair skips targets already allocated.
    xeroObjectLink: {
      // ALP-1300: no payment here is another writer's (the repair asks by those writers' roles).
      findMany: (args?: { where?: { role?: { in?: string[] } } }) => (args?.where?.role?.in?.includes("CREDIT_RELEASE_PAYMENT") ? Promise.resolve([]) : mocks.findManyXeroObjectLink(args)),
      findFirst: mocks.findFirstXeroObjectLink,
    },
    manualRefundTask: {
      findUnique: mocks.findUniqueManualRefundTask,
      // ALP-1258: no share of the change was billed on an invoice of its own.
      findMany: async () => [],
    },
  };
  return { prisma };
});

// #4525 (M13): a repaired payment's capture receipt; the recorder has its own suite.
const captureReceipts = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/member-money/doors", () => ({ recordCaptureReceiptManifest: captureReceipts.record }));

vi.mock("@/lib/xero-contact-sync", () => ({
  buildXeroContactUpdatePayload: mocks.buildXeroContactUpdatePayload,
  shouldRepairXeroContactNameOrder: mocks.shouldRepairXeroContactNameOrder,
}));

vi.mock("@/lib/xero-mappings", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-mappings");
  return {
    ...actual,
    getAccountMapping: mocks.getAccountMapping,
    getResolvedAccountMapping: mocks.getResolvedAccountMapping,
  };
});

vi.mock("@/lib/xero-contacts", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-contacts")),
  findOrCreateXeroContact: mocks.findOrCreateXeroContact,
  updateXeroContact: mocks.updateXeroContact,
}));
vi.mock("@/lib/xero-booking-invoices", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-booking-invoices")),
  createXeroInvoiceForBooking: mocks.createXeroInvoiceForBooking,
  updateXeroBookingInvoiceForBooking: mocks.updateXeroBookingInvoiceForBooking,
}));
vi.mock("@/lib/xero-entrance-fee-invoices", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-entrance-fee-invoices")),
  createXeroEntranceFeeInvoice: mocks.createXeroEntranceFeeInvoice,
}));
vi.mock("@/lib/xero-supplementary-invoices", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-supplementary-invoices")),
  createXeroSupplementaryInvoice: mocks.createXeroSupplementaryInvoice,
}));
vi.mock("@/lib/xero-invoice-payments", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-invoice-payments")),
  createXeroPaymentForInvoice: mocks.createXeroPaymentForInvoice,
}));
vi.mock("@/lib/xero-credit-notes", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-credit-notes")),
  createXeroCreditNote: mocks.createXeroCreditNote,
  createUnappliedXeroCreditNote: mocks.createUnappliedXeroCreditNote,
  createUnappliedXeroCreditNoteForModification:
    mocks.createUnappliedXeroCreditNoteForModification,
  allocateCreditNoteToInvoice: mocks.allocateCreditNoteToInvoice,
}));
vi.mock("@/lib/xero-modification-credit-notes", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-modification-credit-notes")),
  createXeroCreditNoteForModification: mocks.createXeroCreditNoteForModification,
}));
vi.mock("@/lib/xero-refund-note-settlement", async (importOriginal) => ({
  // refundCreditNoteCompletion is a pure builder the retry path imports from here too.
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-settlement")),
  finishRefundCreditNoteSettlement: mocks.finishRefundCreditNoteSettlement,
}));
vi.mock("@/lib/xero-membership-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-membership-sync")),
  checkMembershipStatus: mocks.checkMembershipStatus,
}));

vi.mock("@/lib/membership-cancellation-xero", () => ({
  createXeroMembershipCancellationCreditNote: mocks.createXeroMembershipCancellationCreditNote,
}));

vi.mock("@/lib/xero-applied-credit-allocation", () => ({
  allocateAppliedCreditForBooking: mocks.allocateAppliedCreditForBooking,
}));
vi.mock("@/lib/xero-applied-credit-deallocation", () => ({
  deallocateExcessAppliedCreditForBooking: mocks.deallocateExcessAppliedCreditForBooking,
}));

vi.mock("@/lib/late-capture-paid-another-way", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/late-capture-paid-another-way")),
  findLateCaptureRefundPaidAnotherWay: mocks.findLateCaptureRefundPaidAnotherWay,
  // #4516 (round-2 review A): every close of the capture's refund; one here.
  findLateCaptureRefundPaidAnotherWayCloses: async (...a: unknown[]) => {
    const found = (await mocks.findLateCaptureRefundPaidAnotherWay(...(a as []))) as unknown;
    return found ? [found] : [];
  },
}));
vi.mock("@/lib/late-capture-refund-credit-note", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/late-capture-refund-credit-note")),
  readUnnotedLateCaptureCardRefunds: mocks.readUnnotedLateCaptureCardRefunds,
}));

vi.mock("@/lib/xero-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-sync");

  return {
    ...actual,
    completeXeroSyncOperation: mocks.completeXeroSyncOperation,
    failXeroSyncOperation: mocks.failXeroSyncOperation,
  };
});

import {
  getXeroOperationRetryMeta,
  MODIFICATION_NOTE_REPAIR_CLAIM_LOST_MESSAGE,
  PARTIAL_REPAIR_CLAIM_LOST_MESSAGE,
  REPAIR_RESET_NOT_CLOSED_MESSAGE,
  retryAbandonedItsClaim,
  retryXeroSyncOperation,
  XeroOperationNotReplayableError,
  XeroOperationResolvedInXeroError,
  XeroOperationRetryError,
} from "@/lib/xero-operation-retry";
import { buildXeroSupplementaryInvoiceKey } from "@/lib/xero-supplementary-invoice-key";
import { RESOLVED_IN_XERO_RETRY_REASON } from "@/lib/xero-operation-resolution";
import { SUBSCRIPTION_INVOICE_NOT_EMAILED_REASON } from "@/lib/xero-partial-invoice-retry";
import {
  storedSubscriptionInvoiceSendOutcome,
  storedXeroInvoiceSendOutcome,
  type XeroInvoiceSendOutcome,
} from "@/lib/xero-booking-invoice-outcome";
import { sanitizeForJson } from "@/lib/xero-sync";
import { XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { NOT_AN_UNRECORDED_REVERSAL_INVOICE, UNRECORDED_REVERSAL_INVOICE_RETRY_REASON } from "@/lib/xero-unrecorded-reversal-invoice";
import { UNRECORDED_REFUND_NOTE_RETRY_REASON } from "@/lib/xero-refund-note-in-flight";
import {
  XERO_OUTBOX_CREDIT_NOTE_ALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
  XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE,
} from "@/lib/xero-operation-outbox-payload";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import { CLUB_NAME } from "@/config/club-identity";
import { PRIMARY_INVOICE_NOTHING_LEFT_DUE_REASON } from "@/lib/xero-primary-invoice-fee-at-link";
import { UNPROVEN_CARD_PAYMENT_CLOSED_MESSAGE } from "@/lib/xero-unfinished-card-invoice";
import { PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE } from "@/lib/xero-partial-invoice-repair-amount";
import { XERO_PARTIAL_REPAIR_RUNNING_CODE, XERO_REFUND_NOTE_REPAIR_RUNNING_CODE } from "@/lib/xero-stale-operations";
import { LEGACY_ADDITIONAL_BACKFILL_REASON } from "@/lib/payment-transaction-status";
import { matchesWhere, type WhereInput } from "./support/prisma-where";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { cardRefundNoteKeyTag } from "@/lib/card-refund-paid-another-way-cash";
import { setXeroInvoicingEnabled } from "@/lib/__tests__/helpers/xero-invoicing-guard-mock";
import { SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE } from "@/lib/xero-invoicing-off";
import { buildEntranceFeeInvoiceIdempotencyKey } from "@/lib/xero-mappings";
import { ENTRANCE_FEE_RETRY_UNREADABLE_MESSAGE } from "@/lib/xero-outbox-entrance-fee-context";

/** #5228: a Retry's requeue (`returnOutboxRowToPending`) - its guard, narrowed to the request it read. */
function requeuedWhere(guard: unknown) {
  return { AND: [guard, { id: "op_123", requestPayload: { equals: expect.anything() } }] };
}

/**
 * An invoice create's completion payload as the row STORES it and the fence
 * reads it (#5420): the email leg through its one builder, the whole through
 * the real `sanitizeForJson`, which redacts by key name.
 */
function storedInvoicePayload(extra: Record<string, unknown>, send: Partial<XeroInvoiceSendOutcome> = {}) {
  return sanitizeForJson({
    ...extra,
    ...storedXeroInvoiceSendOutcome({ accepted: false, response: null, error: null, withheldByNoEmails: false, withheldForEnvironment: false, ...send }),
  });
}

function makeOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op_123",
    status: "FAILED",
    replayable: true,
    direction: "OUTBOUND",
    entityType: "INVOICE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: "pay_123",
    requestPayload: null,
    responsePayload: null,
    xeroObjectId: null,
    xeroObjectNumber: null,
    manuallyResolvedAt: null,
    ...overrides,
  };
}

const RESOLVED_AT = new Date("2026-06-20T00:00:00.000Z");

/** ALP-1125: the RUNNING row an officer's retry of `op_123` claims before its invoice is raised. */
const claimedRetry = (cents: number, billedChangeIds: string[], sourceId = "op_123") => ({ id: "op_retry", startedAt: new Date("2026-07-01T00:00:00.000Z"), retry: { sourceId, cents, billedChangeIds, repeatsUnansweredSend: false }, repeats: null });

describe("#4688: a row whose refund note Xero made but the app could not record is never offered for retry", () => {
  const unrecorded = (overrides: Record<string, unknown> = {}) =>
    makeOperation({ entityType: "CREDIT_NOTE", queueType: "REFUND_CREDIT_NOTE", lastErrorCode: XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, ...overrides });

  it("MUTATION: refuses it with the resolve-by-hand reason; the same row without the code is retryable", () => {
    expect(getXeroOperationRetryMeta(unrecorded())).toEqual({ supported: false, reason: UNRECORDED_REFUND_NOTE_RETRY_REASON });
    expect(getXeroOperationRetryMeta(unrecorded({ lastErrorCode: "ORPHANED_STALE_RUNNING" })).reason).not.toBe(UNRECORDED_REFUND_NOTE_RETRY_REASON);
    // The control on a row whose shape is otherwise retryable: only the code refuses it.
    const retryable = makeOperation();
    expect(getXeroOperationRetryMeta(retryable).supported).toBe(true);
    expect(getXeroOperationRetryMeta({ ...retryable, lastErrorCode: XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE }).supported).toBe(false);
    expect(getXeroOperationRetryMeta({ ...retryable, lastErrorCode: XERO_REFUND_NOTE_UNRECORDED_ERROR_CODE, xeroObjectId: "cn_recorded" }).reason).not.toBe(UNRECORDED_REFUND_NOTE_RETRY_REASON);
  });

  it("an officer's resolve says resolved, not unrecorded", () => {
    expect(getXeroOperationRetryMeta(unrecorded({ manuallyResolvedAt: RESOLVED_AT }))).toEqual({ supported: false, reason: RESOLVED_IN_XERO_RETRY_REASON });
  });
});

describe("ALP-1102: a row naming a reversal invoice Xero made but the app could not record is never offered for retry (INV-INT-054)", () => {
  const reversal = (overrides: Record<string, unknown> = {}) =>
    makeOperation({
      queueType: "CARD_REFUND_REVERSAL_INVOICE",
      requestPayload: { queueType: "CARD_REFUND_REVERSAL_INVOICE", bookingId: "booking_1", paymentId: "pay_123", closeTaskId: "close_1", amountCents: 3_000, closedOn: "2026-06-20" },
      ...overrides,
    });

  it("MUTATION: refuses it with its own reason; the same row with no code, or another code, is retryable", () => {
    expect(getXeroOperationRetryMeta(reversal({ lastErrorCode: XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE }))).toEqual({ supported: false, reason: UNRECORDED_REVERSAL_INVOICE_RETRY_REASON });
    expect(getXeroOperationRetryMeta(reversal({ lastErrorCode: null })).supported).toBe(true);
    expect(getXeroOperationRetryMeta(reversal({ lastErrorCode: "400" })).supported).toBe(true);
  });

  it("an officer's resolve says resolved, not unrecorded", () => {
    expect(getXeroOperationRetryMeta(reversal({ lastErrorCode: XERO_REVERSAL_INVOICE_UNRECORDED_ERROR_CODE, manuallyResolvedAt: RESOLVED_AT }))).toEqual({ supported: false, reason: RESOLVED_IN_XERO_RETRY_REASON });
  });
});

describe("resolved in Xero is never re-run (#3635, INV-INT-025)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirstOperation.mockResolvedValue(null);
    mocks.findManyOperation.mockResolvedValue([]);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
  });

  it.each([
    ["a failed booking invoice", {}],
    ["a failed booking invoice update", { operationType: "UPDATE" }],
    [
      "a failed group settlement invoice",
      {
        localModel: "GroupBookingSettlement",
        localId: "settlement_1",
        queueType: XERO_OUTBOX_GROUP_SETTLEMENT_INVOICE_TYPE,
      },
    ],
  ])("refuses %s the officer resolved, whatever else would allow it", (_label, overrides) => {
    const live = makeOperation(overrides);
    // The control: the same row unresolved is retryable, so only the mark
    // can be what refuses it.
    expect(getXeroOperationRetryMeta(live).supported).toBe(true);
    expect(getXeroOperationRetryMeta({ ...live, manuallyResolvedAt: RESOLVED_AT })).toEqual({
      supported: false,
      reason: RESOLVED_IN_XERO_RETRY_REASON,
    });
  });

  it.each([
    ["allocation", XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE, "ALLOCATE"],
    ["deallocation", XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE, "UPDATE"],
  ])(
    "an applied-credit %s resolved before this release stays retryable, so its fence can converge (#3635 N2)",
    async (_label, queueType, operationType) => {
      const resolvedBeforeRelease = makeOperation({
        entityType: "ALLOCATION",
        operationType,
        localModel: "Payment",
        localId: "pay_1",
        queueType,
        requestPayload: { queueType, bookingId: "book_1", paymentId: "pay_1" },
        manuallyResolvedAt: RESOLVED_AT,
      });
      expect(getXeroOperationRetryMeta(resolvedBeforeRelease)).toEqual({
        supported: true,
        reason: null,
      });
      mocks.findUniqueOperation.mockResolvedValue(resolvedBeforeRelease);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: expect.stringContaining("Queued applied-credit"),
      });
      expect(mocks.updateManyOperation).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) })
      );
    }
  );

  it("retries a failed overpayment return through the outbox, the only action it offers (#5204)", async () => {
    const failedReturn = makeOperation({
      entityType: "ALLOCATION",
      operationType: "DELETE",
      localModel: "Payment",
      localId: "pay_1",
      queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
      requestPayload: { queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE, bookingId: "book_1", restorationCreditId: "credit_1", clearReturnedCents: false },
      // Never "resolved in Xero": a resolved return would hold the invoice's clearing note for good.
      manuallyResolvedAt: RESOLVED_AT,
    });
    expect(getXeroOperationRetryMeta(failedReturn)).toEqual({ supported: true, reason: null });
    mocks.findUniqueOperation.mockResolvedValue(failedReturn);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued overpayment return retry.",
    });
    expect(mocks.updateManyOperation).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) })
    );
  });

  it("retryXeroSyncOperation re-reads the row and 409s a resolved one without claiming it or calling Xero", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({ manuallyResolvedAt: RESOLVED_AT }));
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toBeInstanceOf(XeroOperationResolvedInXeroError);
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)
    ).rejects.toMatchObject({ status: 409, message: RESOLVED_IN_XERO_RETRY_REASON });
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    expect(mocks.createXeroInvoiceForBooking).not.toHaveBeenCalled();
  });

  it("a resolve landing between the read and the claim makes the claim lose (no mint)", async () => {
    // The read saw the row unresolved; the claim's `manuallyResolvedAt: null`
    // guard is what matches nothing once the officer's mark has landed.
    // First read: unresolved. The re-read after the lost claim: resolved.
    mocks.findUniqueOperation
      .mockResolvedValueOnce(makeOperation())
      .mockResolvedValueOnce({ manuallyResolvedAt: RESOLVED_AT });
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.updateManyOperation.mockImplementation(async (args: { where: Record<string, unknown> }) => ({
      count: args.where.manuallyResolvedAt === null ? 0 : 1,
    }));

    // The resolved error, not "claimed by another retry", so the drain closes
    // its queued row CANCELLED rather than FAILED.
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(
      XeroOperationResolvedInXeroError
    );
    expect(mocks.createXeroInvoiceForBooking).not.toHaveBeenCalled();
  });
});

describe("a modification note the invoice cannot take is not retried (#3993)", () => {
  const editNote = (overrides: Record<string, unknown>) =>
    makeOperation({
      status: "FAILED",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "BookingModification",
      localId: "mod_1",
      xeroObjectId: "cn_1",
      requestPayload: { invoiceId: "inv_primary", refundAmountCents: 4000 },
      ...overrides,
    });
  const shortfall = "The original invoice owes $0.00, less than this $40.00 modification credit note; nothing was created.";

  it("MUTATION: refuses the shortfall and the paid-off validation, and retries the same row without them", () => {
    expect(getXeroOperationRetryMeta(editNote({ lastErrorMessage: shortfall })).supported).toBe(false);
    expect(getXeroOperationRetryMeta(editNote({
      status: "PARTIAL",
      responsePayload: { allocationError: "The invoice you are trying to allocate to has already been paid off" },
    })).supported).toBe(false);
    expect(getXeroOperationRetryMeta(editNote({
      lastErrorMessage: "Credit Note cannot be allocated as amount is greater than amount outstanding",
    })).supported).toBe(false);
    expect(getXeroOperationRetryMeta(editNote({ lastErrorMessage: "503 Service Unavailable" })).supported).toBe(true);
    expect(getXeroOperationRetryMeta(editNote({ status: "PARTIAL", lastErrorMessage: "503 Service Unavailable" })).supported).toBe(true);

    const paymentNote = makeOperation({
      status: "PARTIAL",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: "pay_1",
      xeroObjectId: "cn_pay",
      requestPayload: { allocation: { invoiceId: "inv_1", amount: 40 } },
    });
    expect(getXeroOperationRetryMeta({
      ...paymentNote,
      lastErrorMessage: "The invoice you are trying to allocate to has already been paid off",
    })).toEqual(getXeroOperationRetryMeta(paymentNote));
  });

  it("MUTATION (#3993 review L2): an edit note's stand-alone allocation row refused as paid off is Resolved, not retried", () => {
    const allocationRow = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        status: "FAILED",
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "BookingModification",
        localId: "mod_1",
        requestPayload: { creditNoteId: "cn_1", invoiceId: "inv_primary", amountCents: 4000 },
        ...overrides,
      });
    const paidOff = getXeroOperationRetryMeta(allocationRow({
      lastErrorMessage: "The invoice you are trying to allocate to has already been paid off",
    }));
    expect(paidOff.supported).toBe(false);
    // The allocation row records no method, so the reason names no refund note.
    expect(paidOff.reason).toContain("Resolve");
    expect(paidOff.reason).not.toContain("refund note");
    expect(getXeroOperationRetryMeta(allocationRow({ lastErrorMessage: "503 Service Unavailable" })).supported).toBe(true);
    // A payment's allocation row is not this rule's: the error changes nothing there.
    const paymentAllocation = allocationRow({ localModel: "Payment", localId: "pay_1" });
    expect(getXeroOperationRetryMeta({
      ...paymentAllocation,
      lastErrorMessage: "The invoice you are trying to allocate to has already been paid off",
    })).toEqual(getXeroOperationRetryMeta(paymentAllocation));
  });

  it("MUTATION (#3993 review L1): the paid-off reason names the refund note only for a card note", () => {
    const paidOff = { status: "PARTIAL", responsePayload: { allocationError: "has already been paid off" } };
    const card = getXeroOperationRetryMeta(editNote({
      ...paidOff,
      requestPayload: { invoiceId: "inv_primary", refundAmountCents: 4000, refundMethod: "card" },
    }));
    expect(card.reason).toContain("Keep the refund note");
    const bank = getXeroOperationRetryMeta(editNote({
      ...paidOff,
      requestPayload: { invoiceId: "inv_primary", refundAmountCents: 4000, refundMethod: "internet-banking" },
    }));
    expect(bank.supported).toBe(false);
    expect(bank.reason).not.toContain("refund note");
    expect(bank.reason).toContain("already paid off");
  });

  it("MUTATION (#3993 review M1): a re-run's 'may already exist' failure stays retryable and outside the refusal class", async () => {
    const { ModificationNoteMayAlreadyExistError } = await import("@/lib/xero-modification-note-refusal");
    const message = new ModificationNoteMayAlreadyExistError(4000, 0, CLUB_FORMAT_TEST).message;
    expect(message).toContain("Check Xero for an existing note");
    expect(message).not.toContain("nothing was created");
    expect(getXeroOperationRetryMeta(editNote({ lastErrorMessage: message }))).toEqual({ supported: true, reason: null });
  });
});

describe("getXeroOperationRetryMeta", () => {
  it("marks failed payment invoice operations as retryable", () => {
    expect(getXeroOperationRetryMeta(makeOperation())).toEqual({
      supported: true,
      reason: null,
    });
  });

  it("marks failed payment invoice update operations as retryable", () => {
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          operationType: "UPDATE",
        })
      )
    ).toEqual({
      supported: true,
      reason: null,
    });
  });

  // #5718 review: a subscription invoice's email is re-driven from its charge on the Subscriptions page, never sent from Xero by hand.
  it.each([
    ["Xero's email failed (charge EMAIL_FAILED)", storedSubscriptionInvoiceSendOutcome({ accepted: false, response: null, error: "mail unavailable" })],
    [
      "the email was withheld because the installation role is unconfirmed (charge INVOICE_CREATED)",
      storedSubscriptionInvoiceSendOutcome({ accepted: false, response: null, error: "Held back: role not confirmed", withheldForEnvironment: false }),
    ],
    ["a row stored before #5718, its email keys blanked", { email: "[REDACTED]", emailError: "[REDACTED]" }],
  ])("sends a PARTIAL subscription invoice where %s to its charge's Retry, not to Xero", (_case, sendOutcome) => {
    const meta = getXeroOperationRetryMeta(
      makeOperation({
        status: "PARTIAL",
        localModel: "MembershipSubscriptionCharge",
        localId: "charge-1",
        xeroObjectId: "inv_sub",
        responsePayload: { invoice: { invoiceID: "inv_sub" }, adopted: false, ...sendOutcome },
      })
    );
    expect(meta).toEqual({ supported: false, reason: SUBSCRIPTION_INVOICE_NOT_EMAILED_REASON });
    expect(meta.reason).toMatch(/Retry on its charge on the Subscriptions page/);
    expect(meta.reason).toMatch(/Do not send it from Xero by hand/);
    expect(meta.reason).not.toMatch(/send the invoice from Xero instead/);
  });

  it("keeps a PARTIAL booking invoice whose email failed on its own advice: send it from Xero", () => {
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          status: "PARTIAL",
          localModel: "Booking",
          localId: "booking-1",
          xeroObjectId: "inv_booking",
          responsePayload: {
            invoice: { invoiceID: "inv_booking" },
            ...storedXeroInvoiceSendOutcome({ accepted: false, response: null, error: "mail unavailable", withheldByNoEmails: false, withheldForEnvironment: false }),
          },
        })
      )
    ).toEqual({
      supported: false,
      reason:
        "This invoice is partial because it was not emailed, not because its payment failed. Recording a payment here would falsely settle an unpaid invoice — send the invoice from Xero instead.",
    });
  });

  it("gives a stray subscription invoice (raised after its charge was closed as paid) its own reason, not a payload repair (#4098 review)", () => {
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          status: "PARTIAL",
          localModel: "MembershipSubscriptionCharge",
          localId: "charge-1",
          xeroObjectId: "inv_stray",
          responsePayload: { conflict: "STRAY_INVOICE_AFTER_CLOSE", invoice: { invoiceID: "inv_stray" }, adopted: false },
        })
      )
    ).toEqual({
      supported: false,
      reason: expect.stringMatching(/^The membership charge was closed as already paid while this invoice was being raised.*Void it in Xero promptly.*then mark this operation resolved\. There is nothing to retry\.$/),
    });
  });

  it("marks repairable partial invoice operations as supported", () => {
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          status: "PARTIAL",
          xeroObjectId: "inv_123",
          responsePayload: {
            invoice: {
              invoices: [{ total: 45.67 }],
            },
          },
        })
      )
    ).toEqual({
      supported: true,
      reason: null,
    });
  });

  it("sums a multi-line invoice request payload when the response total is absent (regression, #1932 E6)", () => {
    // Subscription invoices are now multi-line (one line per fee component).
    // readStoredInvoiceTotalCents must still recover a repairable total by
    // summing quantity*unitAmount across every line when no response total exists.
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          status: "PARTIAL",
          xeroObjectId: "inv_multi",
          responsePayload: null,
          requestPayload: {
            invoices: [{ lineItems: [
              { quantity: 1, unitAmount: 90 },
              { quantity: 1, unitAmount: 30 },
              { quantity: 2, unitAmount: 15 },
            ] }],
          },
        })
      )
    ).toEqual({ supported: true, reason: null });
  });

  it("blocks partial repairs when the stored invoice state is incomplete", () => {
    expect(getXeroOperationRetryMeta(makeOperation({ status: "PARTIAL" })).supported).toBe(false);
    expect(getXeroOperationRetryMeta(makeOperation({ status: "PARTIAL" })).reason).toContain(
      "incomplete"
    );
  });

  it("allows member contact updates to be rebuilt from the current member record", () => {
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "Member",
        localId: "mem_123",
        requestPayload: null,
      })
    );

    expect(result).toEqual({
      supported: true,
      reason: null,
    });
  });

  it("marks failed membership cancellation credit note operations as retryable", () => {
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "MemberSubscription",
        localId: "sub_123",
        requestPayload: {
          requestId: "request_1",
          participantId: "participant_1",
        },
      })
    );

    expect(result).toEqual({
      supported: true,
      reason: null,
    });
  });

  it("rejects membership cancellation credit note retries with an incomplete stored payload", () => {
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "MemberSubscription",
        localId: "sub_123",
        requestPayload: { requestId: "request_1" },
      })
    );

    expect(result).toEqual({
      supported: false,
      reason: "This credit note retry path is not supported by the current replay helper.",
    });
  });

  it("requires a complete stored payload for non-member contact updates", () => {
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "ExternalContact",
        localId: "external_123",
        requestPayload: { contacts: [{}] },
      })
    );

    expect(result).toEqual({
      supported: false,
      reason: "Stored contact update payload is incomplete.",
    });
  });

  it("supports an applied-credit allocation queued op (#1620)", () => {
    // The op carries the {queueType, bookingId} queued payload, NOT the
    // creditNoteId/invoiceId/amountCents shape the generic allocation parser
    // wants — without the dedicated branch this would strand on FAILED.
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "Payment",
        localId: "pay_123",
        requestPayload: {
          queueType: XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
          bookingId: "b1",
        },
      })
    );

    expect(result).toEqual({ supported: true, reason: null });
  });

  it("blocks direct retry of an attributable applied-credit child allocation", () => {
    const result = getXeroOperationRetryMeta(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "MemberCreditNoteAllocation",
        localId: "slice_1",
        requestPayload: {
          creditNoteId: "cn_1",
          invoiceId: "inv_1",
          amountCents: 2500,
          appliedCreditContext: {
            parentOperationId: "parent_op_1",
            bookingId: "booking_1",
            paymentId: "payment_1",
          },
        },
      }),
    );

    expect(result).toEqual({
      supported: false,
      reason:
        "Retry the serialized parent applied-credit operation parent_op_1; this child allocation cannot run inline.",
    });
  });

  it.each([
    ["existing-note", "MemberCreditNoteAllocation", "slice_legacy_1"],
    ["minted remainder", "Payment", "payment_legacy_1"],
  ])(
    "blocks a contextless legacy %s child allocation",
    (_label, localModel, localId) => {
      const result = getXeroOperationRetryMeta(
        makeOperation({
          entityType: "ALLOCATION",
          operationType: "ALLOCATE",
          localModel,
          localId,
          requestPayload: {
            creditNoteId: "cn_legacy_1",
            invoiceId: "inv_legacy_1",
            amountCents: 2500,
          },
        }),
      );

      expect(result).toEqual({
        supported: false,
        reason:
          "This legacy applied-credit child allocation must be retried through its serialized parent workflow.",
      });
    },
  );

  it("preserves unrelated queue-shaped Payment allocation retries", () => {
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          entityType: "ALLOCATION",
          operationType: "ALLOCATE",
          localModel: "Payment",
          localId: "payment_repair_1",
          requestPayload: {
            queueType: XERO_OUTBOX_CREDIT_NOTE_ALLOCATION_TYPE,
            creditNoteId: "cn_repair_1",
            invoiceId: "inv_repair_1",
            amountCents: 1200,
            role: "CREDIT_NOTE_ALLOCATION",
          },
        }),
      ),
    ).toEqual({ supported: true, reason: null });
  });
});

// #3535: a FAILED booking-anchored invoice-clearing note (hold expiry, the
// never-captured cancel, the repair re-queue) was refused by the retry screen,
// leaving the unpaid invoice open with no way back.
describe("booking-anchored clearing note retries (#3535)", () => {
  const clearingOperation = (requestPayload: Record<string, unknown>, queueType: string | null = "MODIFICATION_CREDIT_NOTE") =>
    makeOperation({
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Booking",
      localId: "booking_7",
      queueType,
      requestPayload,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirstOperation.mockResolvedValue(null);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
  });

  it("marks a failed clearing note retryable from its queued or its executed payload", () => {
    expect(
      getXeroOperationRetryMeta(
        clearingOperation({
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "booking_7",
          refundAmountCents: 15000,
          bookingModificationId: null,
          clearsUnpaidInvoice: true,
        })
      )
    ).toEqual({ supported: true, reason: null });
    expect(
      getXeroOperationRetryMeta(
        clearingOperation(
          { invoiceId: "inv_7", refundAmountCents: 15000, clearsUnpaidInvoice: true },
          null
        )
      )
    ).toEqual({ supported: true, reason: null });
  });

  it("refuses a booking-anchored row with no recorded amount", () => {
    expect(
      getXeroOperationRetryMeta(clearingOperation({ queueType: "MODIFICATION_CREDIT_NOTE", bookingId: "booking_7" }))
        .supported
    ).toBe(false);
  });

  it("replays the recorded amount and keeps the clearing wording", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      clearingOperation(
        { invoiceId: "inv_7", refundAmountCents: 15000, clearsUnpaidInvoice: true },
        null
      )
    );
    mocks.createXeroCreditNoteForModification.mockResolvedValue("cn_7");

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Retried Xero invoice-clearing credit note creation." });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith({
      bookingId: "booking_7",
      refundAmountCents: 15000,
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      clearsUnpaidInvoice: true,
      format: CLUB_FORMAT_TEST,
    });
    const [params] = mocks.createXeroCreditNoteForModification.mock.calls[0]!;
    expect(params).not.toHaveProperty("refundMethod");
  });
});

describe("retryXeroSyncOperation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirstOperation.mockResolvedValue(null);
    mocks.getAccountMapping.mockResolvedValue("606");
    // Unset by default: a bank-transfer refund note is left unsettled.
    mocks.getResolvedAccountMapping.mockResolvedValue({
      code: null,
      itemCode: null,
      codeExplicitlyConfigured: false,
    });
    mocks.findUniqueMember.mockResolvedValue(null);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
    // #4256: a completion onto the claim lands unless a test says it lost.
    mocks.completeXeroSyncOperation.mockResolvedValue({ id: "op_123" });
    // No SUCCEEDED ADDITIONAL capture exists unless a test says so (#1882).
    mocks.findFirstPaymentTransaction.mockResolvedValue(null);
    mocks.shouldRepairXeroContactNameOrder.mockResolvedValue(false);
    mocks.buildXeroContactUpdatePayload.mockImplementation((member) => ({
      firstName: member.firstName,
      lastName: member.lastName,
      email: member.email,
      dateOfBirth: member.dateOfBirth,
      phoneCountryCode: member.phoneCountryCode,
      phoneAreaCode: member.phoneAreaCode,
      phoneNumber: member.phoneNumber,
      streetAddressLine1: member.streetAddressLine1,
      streetAddressLine2: member.streetAddressLine2,
      streetCity: member.streetCity,
      streetRegion: member.streetRegion,
      streetPostalCode: member.streetPostalCode,
      streetCountry: member.streetCountry,
      postalAddressLine1: member.postalAddressLine1,
      postalAddressLine2: member.postalAddressLine2,
      postalCity: member.postalCity,
      postalRegion: member.postalRegion,
      postalPostalCode: member.postalPostalCode,
      postalCountry: member.postalCountry,
    }));
  });

  it("replays a queued-shape refund credit note op in delta mode (#1354)", async () => {
    // An op that failed BEFORE its handler overwrote requestPayload still
    // carries the enqueue-time queued shape. Pre-#1354 the parser returned
    // null ("Stored credit note payload is incomplete.") — a permanent
    // dead-end after an operator stale-reset.
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        requestPayload: {
          queueType: "REFUND_CREDIT_NOTE",
          refundAmountCents: 3000,
          watermarkCents: 8000,
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Retried Xero refund credit note creation." });

    // Delta mode re-entered: the watermark is threaded through (the value is
    // advisory — createXeroCreditNote recomputes coverage at execution time).
    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 8000,
    });
  });

  // `toHaveBeenCalledWith` on the whole options object: a row with no stored wording gains none (#5739).
  it("carries a queued refund method into the replay, and adds no wording the row never had (INV-PAY-101)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        requestPayload: {
          queueType: "REFUND_CREDIT_NOTE",
          refundAmountCents: 3000,
          watermarkCents: 8000,
          refundMethod: "internet-banking",
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 8000,
      refundMethod: "internet-banking",
    });
  });

  it.each([
    {
      shape: "queued",
      queueType: "REFUND_CREDIT_NOTE",
      requestPayload: {
        queueType: "REFUND_CREDIT_NOTE",
        refundAmountCents: 3000,
        watermarkCents: 8000,
        refundMethod: "internet-banking",
        noteWording: "cash",
        reviewTaskId: "task_review",
      },
    },
    {
      shape: "executed",
      queueType: null,
      requestPayload: {
        creditNotes: [{ lineItems: [{ unitAmount: 30 }] }],
        allocation: { invoiceId: "inv_1", amount: 30 },
        refundMethod: "internet-banking",
        noteWording: "cash",
        reviewTaskId: "task_review",
        watermarkCents: 8000,
        perDelta: true,
      },
    },
  ])("MUTATION (#3935): a $shape review hand-back row keeps the officer's cash wording on retry, keyed as before", async ({ queueType, requestPayload }) => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({ entityType: "CREDIT_NOTE", localId: "pay_9", queueType, requestPayload })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 8000,
      refundMethod: "internet-banking",
      noteWording: "cash",
      reviewTaskId: "task_review",
    });
  });

  it("MUTATION (#3935): a stored cash wording beside a card method is not replayed", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        requestPayload: {
          queueType: "REFUND_CREDIT_NOTE",
          refundAmountCents: 3000,
          watermarkCents: 8000,
          refundMethod: "card",
          noteWording: "cash",
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote.mock.calls[0]![2]).not.toHaveProperty("noteWording");
  });

  it("re-enters delta mode via the queueType column when the payload was overwritten (#1354)", async () => {
    // Overwritten (Xero-request-shaped) payload with no watermark: the
    // denormalized enqueue-time queueType still marks it as a per-delta op.
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        requestPayload: {
          creditNotes: [{ lineItems: [{ unitAmount: 30 }] }],
          allocation: { invoiceId: "inv_1", amount: 30 },
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Retried Xero refund credit note creation." });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 0,
    });
  });

  it("MUTATION (#4312): a failed card refund note whose payload an older worker rewrote still retries as that refund's own note, from its key", async () => {
    // `createXeroCreditNote` rewrites the payload before the Xero call; an older
    // release's worker writes no `cardRefundId`, but the row's key still names it.
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        correlationKey: `payment:pay_9:refund-credit-note${cardRefundNoteKeyTag("re_late")}0:v3`,
        requestPayload: {
          creditNotes: [{ lineItems: [{ unitAmount: 30 }] }],
          allocation: { invoiceId: "inv_1", amount: 30 },
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 0,
      cardRefundId: "re_late",
    });
  });

  it("#4312: a card refund note's payload names its refund first", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "REFUND_CREDIT_NOTE",
        correlationKey: `payment:pay_9:refund-credit-note${cardRefundNoteKeyTag("re_key")}0:v3`,
        requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 3000, cardRefundId: "re_payload" },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote.mock.calls[0]![2]).toMatchObject({ cardRefundId: "re_payload" });
  });

  it("MUTATION (#3880 F2): an inline row (no queue type) re-enters delta mode from the watermark its payload recorded", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: null,
        requestPayload: {
          creditNotes: [{ lineItems: [{ unitAmount: 30 }] }],
          allocation: { invoiceId: "inv_1", amount: 30 },
          refundMethod: "internet-banking",
          reviewTaskId: "task_review",
          watermarkCents: 8000,
          perDelta: true,
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      watermarkCents: 8000,
      refundMethod: "internet-banking",
      reviewTaskId: "task_review",
    });
  });

  it("MUTATION (#3880 F2): an inline row with a review task and no recorded watermark is still a delta run", async () => {
    // Single-note mode would call the cancellation's note this review refund's
    // cover, or raise a `v1` note that later hides the cancellation's own.
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: null,
        requestPayload: {
          creditNotes: [{ lineItems: [{ unitAmount: 30 }] }],
          allocation: { invoiceId: "inv_1", amount: 30 },
          refundMethod: "internet-banking",
          reviewTaskId: "task_review",
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_9", 3000, expect.objectContaining({ watermarkCents: 0, reviewTaskId: "task_review" }));
  });

  it("replays a queued-shape account-credit note op (#1354)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        localId: "pay_9",
        queueType: "ACCOUNT_CREDIT_NOTE",
        requestPayload: {
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 4500,
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Retried Xero account-credit note creation." });

    expect(mocks.createUnappliedXeroCreditNote).toHaveBeenCalledWith("pay_9", 4500, CLUB_FORMAT_TEST, {
      createdByMemberId: "admin_1",
      retryOfOperationId: "op_123",
      repairExistingLink: true,
    });
  });

  it.each([
    ["queued", { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 4500, memberCreditId: "credit_9" }],
    ["executed", { creditNotes: [{ lineItems: [{ unitAmount: 45 }] }], refundAmountCents: 4500, memberCreditId: "credit_9" }],
  ])("#4685: replays a %s-shape account-credit note op against the credit it names", async (_shape, requestPayload) => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({ entityType: "CREDIT_NOTE", localId: "pay_9", requestPayload })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Retried Xero account-credit note creation." });

    expect(mocks.createUnappliedXeroCreditNote).toHaveBeenCalledWith("pay_9", 4500, CLUB_FORMAT_TEST, {
      createdByMemberId: "admin_1",
      retryOfOperationId: "op_123",
      repairExistingLink: true,
      memberCreditId: "credit_9",
    });
  });

  it("keeps the first unanswered amount on the claim before contact lookup and on every rebuilt request", async () => {
    const requestPayload = { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 200 }] }] };
    const operation = makeOperation({ requestPayload, lastErrorCode: "XERO_WRITE_UNANSWERED", updatedAt: RESOLVED_AT });
    mocks.findUniqueOperation.mockResolvedValue(operation);
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.createXeroInvoiceForBooking.mockResolvedValue("inv_1");
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    const createSending = expect.objectContaining({ earlierSendUnanswered: true, cents: 20_000 });
    expect(mocks.updateManyOperation.mock.calls[0]![0]).toMatchObject({ where: { updatedAt: RESOLVED_AT }, data: { requestPayload: { ...requestPayload, createSending } } });
    expect(mocks.createXeroInvoiceForBooking).toHaveBeenCalledWith("book_123", expect.objectContaining({ createSending }));
    mocks.findUniqueOperation.mockResolvedValue({ ...operation, lastErrorCode: "429", requestPayload: { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], createSending: { earlierSendUnanswered: true, cents: 20_000 } } });
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroInvoiceForBooking).toHaveBeenLastCalledWith("book_123", expect.objectContaining({ createSending }));
  });

  it("MUTATION: keeps a second unanswered send beside the first when it is retried", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({ lastErrorCode: "XERO_WRITE_UNANSWERED", requestPayload: { invoices: [{ lineItems: [{ quantity: 1, unitAmount: 240 }] }], createSending: { earlierSendUnanswered: true, cents: 20_000 } } }));
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.createXeroInvoiceForBooking.mockResolvedValue("inv_1");
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroInvoiceForBooking).toHaveBeenCalledWith("book_123", expect.objectContaining({ createSending: expect.objectContaining({ cents: 20_000, laterUnansweredSends: [{ cents: 24_000, billedChangeIds: [] }] }) }));
  });

  it("replays booking invoice creation through the booking payment relationship, CLAIMING the row first (#2262 H3)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.createXeroInvoiceForBooking.mockResolvedValue("inv_1");

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero booking invoice creation.",
    });

    // The claim makes the retry visible to the manual mark-paid settle-time
    // fence (RUNNING is in its in-flight set) for the whole execution, and the
    // threaded syncOperationId means completion lands on THIS row.
    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      // #3635: a resolve landing after the read makes the claim lose.
      where: {
        id: "op_123",
        status: "FAILED",
        manuallyResolvedAt: null,
        // #4256: a mark non-replayable landing after the read loses it too.
        replayable: true,
      },
      data: { status: "RUNNING", startedAt: expect.any(Date) },
    });
    expect(mocks.createXeroInvoiceForBooking).toHaveBeenCalledWith("book_123", {
      createdByMemberId: "admin_1",
      repairExistingLink: true,
      syncOperation: expect.objectContaining({ id: "op_123" }),
    });
    // The claim strictly precedes the mint call.
    expect(
      mocks.updateManyOperation.mock.invocationCallOrder[0]
    ).toBeLessThan(mocks.createXeroInvoiceForBooking.mock.invocationCallOrder[0]);
  });

  it.each([
    { recorded: { skipped: true, refusal: "ORGANISER_PAID_INTERNET_BANKING" }, says: /^No invoice was created: The group organiser paid this place by internet banking/ },
    { recorded: { skipped: true, reason: "Booking was manually marked paid" }, says: /manually marked paid \(cash \/ off-Xero\)/ },
  ])("#4299 B1: a refused booking-invoice retry names the fence the handler recorded ($recorded.refusal)", async ({ recorded, says }) => {
    mocks.findUniqueOperation.mockResolvedValueOnce(makeOperation()).mockResolvedValueOnce({ responsePayload: recorded });
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.createXeroInvoiceForBooking.mockResolvedValue(null);

    const { message } = await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
    expect(message).toMatch(says);
  });

  it("409s a booking-invoice retry whose claim lost (already queued or claimed elsewhere) without calling Xero (#2262 H3)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.updateManyOperation.mockResolvedValue({ count: 0 });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("already claimed"),
    });
    expect(mocks.createXeroInvoiceForBooking).not.toHaveBeenCalled();
  });

  it("returns the claimed original to FAILED when the invoice handler throws before it owns completion (#3462)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    const refusal = new Error("Matched Xero contact is already linked to another member");
    // The clock moves while the handler runs, as it does in production: the
    // frozen clock would otherwise make a fresh `new Date()` at abandon time
    // indistinguishable from the claim's own stamp.
    mocks.createXeroInvoiceForBooking.mockImplementation(async () => {
      vi.setSystemTime(new Date(Date.now() + 1_000));
      throw refusal;
    });
    mocks.failXeroSyncOperation.mockResolvedValue({ id: "op_123", status: "FAILED" });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toBe(refusal);

    // The abandon is guarded on THIS claim: still RUNNING, still the instant
    // the claim stamped - so a row the handler already completed stays put.
    const claimData = mocks.updateManyOperation.mock.calls[0][0].data;
    expect(claimData.status).toBe("RUNNING");
    expect(mocks.failXeroSyncOperation).toHaveBeenCalledTimes(1);
    const [abandonedClaim, abandonedError, , abandonOptions] =
      mocks.failXeroSyncOperation.mock.calls[0];
    expect(abandonedClaim).toEqual({ id: "op_123", startedAt: claimData.startedAt });
    expect(abandonedClaim.startedAt).toBe(claimData.startedAt);
    expect(abandonedError).toBe(refusal);
    expect(abandonOptions).toEqual({ retryClaim: true });
    // ...and the REQUEUE drain may say the original is back to FAILED.
    expect(retryAbandonedItsClaim(refusal)).toBe(true);
  });

  it("does not report an abandon that matched nothing (#3462)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    const refusal = new Error("Handler closed the row itself, then threw");
    mocks.createXeroInvoiceForBooking.mockRejectedValue(refusal);
    // The guarded abandon found the row no longer this RUNNING claim.
    mocks.failXeroSyncOperation.mockResolvedValue(null);

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toBe(refusal);
    expect(retryAbandonedItsClaim(refusal)).toBe(false);
  });

  it("still reports the handler's own error when the abandon write itself fails (#3462)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    const refusal = new Error("Missing hut fees account code");
    mocks.createXeroInvoiceForBooking.mockRejectedValue(refusal);
    mocks.failXeroSyncOperation.mockRejectedValue(new Error("database unavailable"));

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toBe(refusal);
  });

  it("does not abandon anything when the invoice handler completes (#3462)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    mocks.createXeroInvoiceForBooking.mockResolvedValue("inv_1");

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("reports the manual mark-paid abandon honestly instead of a false 'Retried' success (#2262 H3)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation());
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });
    // The handler's provenance re-check abandoned the mint (returns null after
    // closing the operation CANCELLED itself).
    mocks.createXeroInvoiceForBooking.mockResolvedValue(null);

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: expect.stringContaining("No invoice was created"),
    });
  });

  it("replays booking invoice updates through the booking payment relationship", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        operationType: "UPDATE",
      })
    );
    mocks.findUniquePayment.mockResolvedValue({ bookingId: "book_123" });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero booking invoice update.",
    });

    expect(mocks.updateXeroBookingInvoiceForBooking).toHaveBeenCalledWith("book_123", {
      createdByMemberId: "admin_1",
      repairExistingLink: true,
    });
  });

  // #5419: the fee comes from the row - its queued request, else the invoice it saved - never the club's settings.
  describe("a joining fee invoice row (#5419)", () => {
    const correlationKey = buildEntranceFeeInvoiceIdempotencyKey("mem_123", "YOUTH", 7_500);
    const joiningFeeRow = (overrides: Record<string, unknown> = {}) =>
      makeOperation({ localModel: "Member", localId: "mem_123", correlationKey, ...overrides });
    const executionRequest = (line: Record<string, unknown>) => ({
      invoices: [{ type: "ACCREC", reference: "Entrance fee (Youth) - mem_123", lineItems: [line] }],
    });

    it("sends the queued amount and narration on the claimed row", async () => {
      mocks.findUniqueOperation.mockResolvedValue(joiningFeeRow({
        requestPayload: { queueType: "ENTRANCE_FEE_INVOICE", category: "YOUTH", itemCode: null, feeAmountCents: 7_500, description: "Joining fee as agreed" },
      }));
      mocks.createXeroEntranceFeeInvoice.mockResolvedValue("inv_1");

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).resolves.toEqual({
        message: "Retried Xero joining fee invoice creation.",
      });
      expect(mocks.updateManyOperation).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ id: "op_123", status: { in: ["FAILED", "PARTIAL"] } }),
        data: expect.objectContaining({ status: "RUNNING" }),
      }));
      expect(mocks.createXeroEntranceFeeInvoice).toHaveBeenCalledWith("mem_123", {
        createdByMemberId: "admin_1",
        repairExistingLink: true,
        syncOperation: { id: "op_123", startedAt: expect.any(Date) },
        precomputedEntranceFee: {
          category: "YOUTH",
          feeMapping: { itemCode: null, amountCents: 7_500 },
          description: "Joining fee as agreed",
        },
      });
    });

    it("reads the amount from the invoice the row saved once its queued request is gone, only where the row's key agrees", async () => {
      mocks.findUniqueOperation.mockResolvedValue(joiningFeeRow({
        requestPayload: executionRequest({ quantity: 1, unitAmount: 75, itemCode: "JOIN", description: "Joining fee as agreed", accountCode: "200" }),
      }));
      mocks.createXeroEntranceFeeInvoice.mockResolvedValue("inv_1");

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
      expect(mocks.createXeroEntranceFeeInvoice).toHaveBeenCalledWith("mem_123", expect.objectContaining({
        precomputedEntranceFee: {
          category: "YOUTH",
          feeMapping: { itemCode: "JOIN", amountCents: 7_500 },
          description: "Joining fee as agreed",
        },
      }));
    });

    it.each([
      ["a line whose amount the row's key does not name", { requestPayload: executionRequest({ quantity: 1, unitAmount: 80 }) }],
      ["a row with no correlation key", { correlationKey: null, requestPayload: executionRequest({ quantity: 1, unitAmount: 75 }) }],
      ["a line of another quantity", { requestPayload: executionRequest({ quantity: 2, unitAmount: 37.5 }) }],
      ["a row holding no request", { requestPayload: null }],
    ])("MUTATION: refuses with 409 and sends nothing for %s", async (_label, overrides) => {
      mocks.findUniqueOperation.mockResolvedValue(joiningFeeRow(overrides));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).rejects.toMatchObject({
        status: 409,
        message: ENTRANCE_FEE_RETRY_UNREADABLE_MESSAGE,
      });
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
      expect(mocks.createXeroEntranceFeeInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: never reports success when the handler closed the row with no invoice", async () => {
      mocks.findUniqueOperation
        .mockResolvedValueOnce(joiningFeeRow({ requestPayload: executionRequest({ quantity: 1, unitAmount: 75 }) }))
        .mockResolvedValueOnce({ responsePayload: { conflict: "PROVIDER_MISMATCH", reference: "Entrance fee (Youth) - mem_123" } });
      mocks.createXeroEntranceFeeInvoice.mockResolvedValue(null);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("No joining fee invoice was sent"),
      });
    });
  });

  it("replays non-member contact updates using the stored request payload", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "ExternalContact",
        localId: "external_123",
        requestPayload: {
          contacts: [
            {
              contactID: "xero_contact_1",
              firstName: "Jane",
              lastName: "Doe",
              emailAddress: "jane@example.com",
              companyNumber: "02/03/1990",
              phones: [
                {
                  phoneCountryCode: "64",
                  phoneAreaCode: "21",
                  phoneNumber: "1234567",
                },
              ],
              addresses: [
                {
                  addressType: "STREET",
                  addressLine1: "1 Test Street",
                  city: "Auckland",
                  region: "Auckland",
                  postalCode: "1010",
                  country: "NZ",
                },
                {
                  addressType: "POBOX",
                  addressLine1: "PO Box 99",
                  city: "Auckland",
                  region: "Auckland",
                  postalCode: "1140",
                  country: "NZ",
                },
              ],
            },
          ],
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.updateXeroContact).toHaveBeenCalledWith(
      "xero_contact_1",
      expect.objectContaining({
        firstName: "Jane",
        lastName: "Doe",
        email: "jane@example.com",
        phoneCountryCode: "64",
        phoneAreaCode: "21",
        phoneNumber: "1234567",
        streetAddressLine1: "1 Test Street",
        postalAddressLine1: "PO Box 99",
        dateOfBirth: new Date(Date.UTC(1990, 2, 2)),
      }),
      expect.objectContaining({
        localModel: "ExternalContact",
        localId: "external_123",
        createdByMemberId: "admin_1",
        preserveXeroName: false,
      })
    );
  });

  it("rebuilds member contact updates from the current member when the stored payload is redacted", async () => {
    const currentMember = {
      xeroContactId: "xero_contact_current",
      firstName: "Janet",
      lastName: "Doe",
      email: "janet@example.com",
      dateOfBirth: new Date(Date.UTC(1991, 4, 6)),
      phoneCountryCode: "64",
      phoneAreaCode: "27",
      phoneNumber: "7654321",
      streetAddressLine1: "2 Current Street",
      streetAddressLine2: null,
      streetCity: "Rotorua",
      streetRegion: "Bay of Plenty",
      streetPostalCode: "3010",
      streetCountry: "NZ",
      postalAddressLine1: "PO Box 100",
      postalAddressLine2: null,
      postalCity: "Rotorua",
      postalRegion: "Bay of Plenty",
      postalPostalCode: "3040",
      postalCountry: "NZ",
    };
    mocks.findUniqueMember.mockResolvedValue(currentMember);
    mocks.shouldRepairXeroContactNameOrder.mockResolvedValue(true);
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "Member",
        localId: "mem_123",
        requestPayload: {
          contacts: [
            {
              contactID: "xero_contact_old",
              firstName: "Jane",
              lastName: "Doe",
              emailAddress: "[REDACTED]",
              phones: [{ phoneNumber: "[REDACTED]" }],
            },
          ],
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.updateXeroContact).toHaveBeenCalledWith(
      "xero_contact_current",
      undefined,
      expect.objectContaining({
        localModel: "Member",
        localId: "mem_123",
        createdByMemberId: "admin_1",
        preserveXeroName: false,
      })
    );
  });

  it("replays non-member contact updates that intentionally preserve the Xero contact name", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "ExternalContact",
        localId: "external_123",
        requestPayload: {
          contacts: [
            {
              contactID: "xero_contact_1",
              emailAddress: "jane@example.com",
              phones: [
                {
                  phoneCountryCode: "64",
                  phoneAreaCode: "21",
                  phoneNumber: "7654321",
                },
              ],
            },
          ],
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.updateXeroContact).toHaveBeenCalledWith(
      "xero_contact_1",
      expect.objectContaining({
        email: "jane@example.com",
        phoneCountryCode: "64",
        phoneAreaCode: "21",
        phoneNumber: "7654321",
      }),
      expect.objectContaining({
        localModel: "ExternalContact",
        localId: "external_123",
        createdByMemberId: "admin_1",
        preserveXeroName: true,
      })
    );
  });

  it("refuses a Member retry when the current contact is gone instead of replaying stored PII", async () => {
    mocks.findUniqueMember.mockResolvedValue(null);
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CONTACT",
        operationType: "UPDATE",
        localModel: "Member",
        localId: "deleted-member",
        requestPayload: {
          contacts: [
            {
              contactID: "stale-contact",
              firstName: "Former",
              lastName: "Member",
              emailAddress: "former@example.test",
            },
          ],
        },
      }),
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" }),
    ).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining("do not replay the stored contact payload"),
    });
    expect(mocks.updateXeroContact).not.toHaveBeenCalled();
  });

  it("replays payment credit note creation using the stored refund amount", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "pay_123",
        requestPayload: {
          allocation: {
            invoiceId: "inv_123",
            amount: 12.34,
          },
        },
      })
    );

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNote).toHaveBeenCalledWith("pay_123", 1234, {
      retryOfOperationId: "op_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
    });
  });

  it("replays unapplied account-credit creation with contact relink enabled", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "pay_123",
        requestPayload: {
          creditNotes: [
            {
              lineItems: [{ unitAmount: 23.45 }],
            },
          ],
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero account-credit note creation.",
    });

    expect(mocks.createUnappliedXeroCreditNote).toHaveBeenCalledWith("pay_123", 2345, CLUB_FORMAT_TEST, {
      createdByMemberId: "admin_1",
      retryOfOperationId: "op_123",
      repairExistingLink: true,
    });
  });

  it("replays supplementary invoice creation for booking modifications", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      bookingModificationId: "mod_123",
      createdByMemberId: "admin_1",
      // No queued payload and no SUCCEEDED ADDITIONAL capture in this
      // scenario, so the retry must not record cash (#1882).
      recordPayment: false,
      repairExistingLink: true,
      retryClaim: claimedRetry(3000, ["mod_123"]),
    });
  });

  /**
   * #3193 fix round: A SECOND ASK that Xero rejected.
   *
   * It is anchored on the review task whose settled share it bills - the anchor
   * that keeps the booking change's own reads from raising it to the combined
   * total. Nothing here knew that anchor, so this screen's only
   * supplementary-invoice branch (`BookingModification`) did not match and a
   * failed second ask had no retry at all, while the booking's audit trail
   * already said the amount was being billed.
   *
   * THIS TEST IS THE BRANCH, NOT THE ROUTE TO IT (second pass). The payload
   * below is hand-built, so on its own it proves only that the replay sends the
   * queued share. That a Xero rejection actually LEAVES such a payload behind is
   * the other half, and it was false when this branch was written: the create
   * path replaced the payload with the Xero body before calling Xero, so this
   * branch was unreachable for the very failure it was added for. That half is
   * proven from the real create path in
   * `xero-supplementary-invoices.test.ts` -> "a second ask survives a Xero
   * rejection replayably (#3193)", and the shape below is what that run writes:
   * the queued fields with the refused `invoices` body beside them.
   */
  it("replays a second supplementary invoice from its queued payload (#3193)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "ManualRefundTask",
        localId: "task_2",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 3000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          shortfallReviewTaskId: "task_2",
          recordPayment: false,
          // The refused Xero body the create path records beside the queued
          // fields. Present here so this row is the shape a real rejection
          // leaves, rather than a cleaner one that never reaches this screen.
          invoices: [{ total: 30 }],
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message:
        "Retried the second Xero supplementary invoice for a settled booking-review share.",
    });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      bookingId: "book_123",
      // THE SHARE, NEVER THE TOTAL, on the replay as on the original.
      priceDiffCents: 3000,
      changeFeeCents: 0,
      bookingModificationId: "mod_123",
      shortfallReviewTaskId: "task_2",
      createdByMemberId: "admin_1",
      // A second ask is raised only because the change's invoice had already
      // gone out, so on the card route the card was taken at the earlier figure
      // and nothing has been paid against this one.
      recordPayment: false,
      repairExistingLink: true,
      retryClaim: claimedRetry(3000, ["task_2"]),
    });
  });

  // ALP-1119 (`INV-PAY-183`): the row a Retry ran on holds only the Xero body, so
  // the row it was queued on is replayed. These rows share its anchor and key.
  describe("the row an earlier Retry ran on", () => {
    const retriedAndQueued = (localModel: "BookingModification" | "ManualRefundTask", localId: string, payload: Record<string, unknown>, other: Record<string, unknown> | null = null) => {
      const shared = { localModel, localId, correlationKey: buildXeroSupplementaryInvoiceKey({ localModel, localId, priceDiffCents: 3000, changeFeeCents: 0 }) };
      const retried = makeOperation({ ...shared, createdAt: new Date("2026-06-21T00:00:00.000Z"), responsePayload: { response: { statusCode: 400 } }, requestPayload: { invoices: [{ total: 30 }] } });
      const queued = makeOperation({
        ...shared,
        id: "op_queued",
        queueType: "SUPPLEMENTARY_INVOICE",
        createdAt: new Date("2026-06-20T00:00:00.000Z"),
        requestPayload: { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "book_123", priceDiffCents: 3000, changeFeeCents: 0, bookingModificationId: "mod_123", recordPayment: true, ...payload },
      });
      mocks.findUniqueOperation.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === "op_queued" ? queued : retried));
      mocks.findManyOperation.mockResolvedValue([retried, queued, ...(other ? [{ ...queued, id: "op_other", ...other }] : [])]);
    };
    /** The rows a retry held against a mark or a resolve, and the queued rows it put back, in order. */
    const heldRows = () => mocks.updateManyOperation.mock.calls.flatMap(([{ where, data }]) => (Object.keys(data).join() === "replayable" ? [where.id] : []));
    const requeueWrites = () => mocks.updateManyOperation.mock.calls.filter(([{ data }]) => data.status === "PENDING");
    beforeEach(() => mocks.findManyXeroObjectLink.mockResolvedValue([]));
    afterEach(() => mocks.findManyOperation.mockResolvedValue([]));

    it("MUTATION: a second ask replays the share the queued row holds", async () => {
      retriedAndQueued("ManualRefundTask", "task_2", { shortfallReviewTaskId: "task_2", recordPayment: false });

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

      expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ priceDiffCents: 3000, bookingModificationId: "mod_123", shortfallReviewTaskId: "task_2", recordPayment: false }),
      );
    });

    it("MUTATION: a change's invoice asks whether the QUEUED row was set unpaid, and names the card payment it was queued with", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_change" });
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

      expect(mocks.supplementaryReplayMayRecordPayment).toHaveBeenCalledWith({ operationId: "op_queued", bookingId: "book_123", bookingModificationId: "mod_123" });
      expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ priceDiffCents: 3000, captureIntentId: "pi_change" }));
    });

    it("MUTATION: records no payment where another queued row sharing the key was set unpaid", async () => {
      const unpaid = { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "book_123", priceDiffCents: 3000, changeFeeCents: 0, bookingModificationId: "mod_123", recordPayment: false };
      retriedAndQueued("BookingModification", "mod_123", {}, { createdAt: new Date("2026-06-19T12:00:00.000Z"), requestPayload: unpaid });
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

      expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ priceDiffCents: 3000, recordPayment: false }));
    });

    it("MUTATION: a late card charge's change invoice is not queued again while another invoice for the change is on its way", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late" }, { status: "RUNNING", correlationKey: "another-amount" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already on its way (operation op_other)") });

      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
      expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: nor where an invoice for the change is linked after its own check found none", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
      mocks.findManyXeroObjectLink.mockResolvedValue([{ localId: "mod_123", xeroObjectId: "inv_1", metadata: null }]);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already in Xero") });

      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    });

    it("MUTATION: nor once the row clicked was marked non-replayable meanwhile", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
      const read = mocks.findUniqueOperation.getMockImplementation()!;
      mocks.supplementaryReplayMayRecordPayment.mockImplementationOnce(async () => {
        mocks.findUniqueOperation.mockImplementation(async (query: { where: { id: string } }) => ({ ...(await read(query)), replayable: query.where.id !== "op_123" }));
        mocks.updateManyOperation.mockImplementation(async ({ where }: { where: { id?: string } }) => ({ count: where.id === "op_123" ? 0 : 1 }));
        return { recordPayment: true, raisedUnpaid: false };
      });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(XeroOperationNotReplayableError);

      expect(requeueWrites()).toEqual([]);
      mocks.updateManyOperation.mockReset();
    });

    // ALP-1125 (`INV-PAY-183`): what a retry may do is decided under the keys of the changes it bills, before any Xero lookup.
    it("MUTATION: takes the change's key, holds both rows and claims its own row before the invoice is raised", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_change" });
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

      expect(mocks.lockKey.mock.calls).toEqual([["mod_123"]]);
      expect(heldRows()).toEqual(["op_123", "op_queued"]);
      expect(mocks.createOperation.mock.calls[0]![0].data).toMatchObject({
        status: "RUNNING", queueType: null, createdByMemberId: "admin_1", localId: "mod_123",
        correlationKey: buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: "mod_123", priceDiffCents: 3000, changeFeeCents: 0 }),
        requestPayload: { supplementaryRetry: { sourceId: "op_queued", cents: 3000, billedChangeIds: ["mod_123"], repeatsUnansweredSend: false } },
      });
      const order = [mocks.supplementaryReplayMayRecordPayment, mocks.lockKey, mocks.updateManyOperation, mocks.createOperation, mocks.createXeroSupplementaryInvoice].map((mock) => mock.mock.invocationCallOrder[0]!);
      expect(order).toEqual([...order].sort((left, right) => left - right));
      expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ retryClaim: claimedRetry(3000, ["mod_123"], "op_queued") }));
    });

    it("MUTATION: a throw from the create ends the claimed row, only while the claim still runs it", async () => {
      retriedAndQueued("BookingModification", "mod_123", {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      const disconnected = new Error("Xero is disconnected");
      mocks.createXeroSupplementaryInvoice.mockRejectedValueOnce(disconnected);
      mocks.failXeroSyncOperation.mockResolvedValueOnce(null);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).rejects.toThrow("Xero is disconnected");
      expect(mocks.failXeroSyncOperation).toHaveBeenCalledExactlyOnceWith(claimedRetry(3000, ["mod_123"], "op_queued"), disconnected, undefined, { retryClaim: true });
    });

    it.each(["BookingModification", "ManualRefundTask"] as const)("MUTATION: a %s's larger request that settles between the plan and the retry's row sends nothing", async (localModel) => {
      const anchor = localModel === "ManualRefundTask" ? "task_2" : "mod_123";
      retriedAndQueued(localModel, anchor, localModel === "ManualRefundTask" ? { shortfallReviewTaskId: "task_2", recordPayment: false } : {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      const stored = await mocks.findManyOperation();
      mocks.lockKey.mockImplementationOnce(() => mocks.findManyOperation.mockResolvedValue([...stored, { ...stored[1], id: "op_share", status: "PENDING", correlationKey: "larger" }]));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already on its way (operation op_share)") });

      expect(mocks.createOperation).not.toHaveBeenCalled();
      expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: a queued row that bills another amount by the time its keys are held sends nothing", async () => {
      retriedAndQueued("BookingModification", "mod_123", {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      const [retried, queued] = await mocks.findManyOperation();
      mocks.lockKey.mockImplementationOnce(() => mocks.findManyOperation.mockResolvedValue([retried, { ...queued, requestPayload: { ...queued.requestPayload, priceDiffCents: 4000 } }]));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("What this invoice bills changed") });
      expect(mocks.createOperation).not.toHaveBeenCalled();
      expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: another retry of the same request that claimed first is a refusal, never a row to share", async () => {
      retriedAndQueued("BookingModification", "mod_123", {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      mocks.createOperation.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("one live row per key", { code: "P2002", clientVersion: "test" }));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already queued or being sent again") });
      expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
    });

    it("MUTATION: a queued row resolved or requeued as the retry starts is a refusal", async () => {
      retriedAndQueued("BookingModification", "mod_123", {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      mocks.updateManyOperation.mockImplementation(async ({ where }: { where: { id: string } }) => ({ count: where.id === "op_queued" ? 0 : 1 }));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already queued or claimed by another retry") });
      expect(mocks.createOperation).not.toHaveBeenCalled();
      mocks.updateManyOperation.mockReset();
    });

    it("MUTATION: a payment set to be recorded elsewhere meanwhile is not recorded by the claimed retry", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_change" });
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      const [retried, queued] = await mocks.findManyOperation();
      mocks.lockKey.mockImplementationOnce(() => mocks.findManyOperation.mockResolvedValue([retried, { ...queued, requestPayload: { ...queued.requestPayload, recordPayment: false } }]));

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ priceDiffCents: 3000, recordPayment: false }));
    });

    it("MUTATION: an invoice whose capture no change can be read from takes the booking's key first, and one naming its capture does not", async () => {
      retriedAndQueued("BookingModification", "mod_123", {});
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      mocks.countPaymentTransaction.mockResolvedValue(1);
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.lockKey.mock.calls).toEqual([["book_123"], ["mod_123"]]);

      mocks.lockKey.mockClear();
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_change" });
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.lockKey.mock.calls).toEqual([["mod_123"]]);
      mocks.countPaymentTransaction.mockReset();
    });

    it("MUTATION: a late card charge's requeue loses to a larger share that settled after its own plan", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
      const stored = await mocks.findManyOperation();
      mocks.lockKey.mockImplementationOnce(() => mocks.findManyOperation.mockResolvedValue([...stored, { ...stored[1], id: "op_share", status: "PENDING", correlationKey: "larger" }]));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already on its way (operation op_share)") });
      expect(requeueWrites()).toEqual([]);
    });

    it.each([
      ["names a card payment", { paymentIntentId: "pi_change" }, "Retried Xero supplementary invoice creation. The invoice was raised unpaid, because a request queued for it records no card payment."],
      ["is a bank transfer's", {}, "Retried Xero supplementary invoice creation."],
    ])("MUTATION: the history says an unpaid invoice was raised only where its request %s", async (_which, payload, message) => {
      retriedAndQueued("BookingModification", "mod_123", { recordPayment: false, ...payload });
      mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).resolves.toEqual({ message, retryRowId: "op_retry" });
    });

    // ALP-1179: a settling share's repeat (`repeatForShare`).
    describe("asked only to repeat a send Xero never answered", () => {
      const SHARE = { reviewTaskId: "task-30", cents: 3000 };
      const key = buildXeroSupplementaryInvoiceKey({ localModel: "BookingModification", localId: "mod_123", priceDiffCents: 3000, changeFeeCents: 0 });
      /** The queued row's own send went at `sentAt` and was never answered. */
      const unanswered = (sentAt: string) => {
        retriedAndQueued("BookingModification", "mod_123", { invoices: [{ type: "ACCREC" }], invoicesStoredAsSent: true, createSending: { claimStartedAt: sentAt, sentAt, firstSentAt: sentAt, keyFirstUsedAt: null, earlierSendUnanswered: false, key, cents: 3000, billedChangeIds: ["mod_123"] } });
        mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 1000, changeFeeCents: 0, createdAt: new Date("2026-06-19T00:00:00Z") });
      };

      it("MUTATION: it is claimed with the stored send, tried once, and answers the row it ran on", async () => {
        const sentAt = new Date(Date.now() - 60_000).toISOString();
        unanswered(sentAt);
        await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { repeatForShare: SHARE })).resolves.toMatchObject({ retryRowId: "op_retry" });
        expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ tryOnce: true, retryClaim: expect.objectContaining({ repeats: expect.objectContaining({ operationId: "op_queued", invoices: [{ type: "ACCREC" }] }) }) }));
        expect(mocks.createOperation.mock.calls[0]![0].data).toMatchObject({ requestPayload: { supplementaryRetry: { sourceId: "op_queued", repeatsUnansweredSend: true, waitingShare: SHARE } } });
      });

      it("MUTATION: an officer's own Retry of the same names no share", async () => {
        unanswered(new Date(Date.now() - 60_000).toISOString());
        await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
        expect(mocks.createOperation.mock.calls[0]![0].data).toMatchObject({ requestPayload: { supplementaryRetry: { repeatsUnansweredSend: true } } });
        expect(JSON.stringify(mocks.createOperation.mock.calls[0]![0].data)).not.toContain("waitingShare");
      });

      it("MUTATION: with nothing unanswered once the keys are held, it is refused and nothing is sent", async () => {
        unanswered(new Date(Date.now() - 60_000).toISOString());
        const [retried, queued] = await mocks.findManyOperation();
        // Xero answered it meanwhile: a plain Retry may go, a repeat has nothing to ask.
        mocks.lockKey.mockImplementationOnce(() => mocks.findManyOperation.mockResolvedValue([retried, { ...queued, requestPayload: { ...queued.requestPayload, invoices: undefined, createSending: undefined } }]));
        await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { repeatForShare: SHARE })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("What this invoice bills changed") });
        expect(mocks.createOperation).not.toHaveBeenCalled();
        expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
      });

      it("MUTATION: a late card charge's change invoice is never put back in the queue for it", async () => {
        retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late", keptLateCaptureDay: "2026-06-10" });
        mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
        mocks.updateManyOperation.mockResolvedValue({ count: 1 });
        await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { repeatForShare: SHARE })).rejects.toMatchObject({ status: 409 });
        expect(requeueWrites()).toEqual([]);
        expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
      });
    });

    it("MUTATION: a late card charge's change invoice sends the queued row back to the outbox, not this one", async () => {
      retriedAndQueued("BookingModification", "mod_123", { paymentIntentId: "pi_late", keptLateCaptureDay: "2026-06-10" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
      mocks.updateManyOperation.mockResolvedValue({ count: 1 });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message: "Queued the late card charge's change invoice for retry." });

      expect(mocks.supplementaryReplayMayRecordPayment).toHaveBeenCalledWith({ operationId: "op_queued", bookingId: "book_123", bookingModificationId: "mod_123" });
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: { AND: [{ status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }, { id: "op_queued", requestPayload: { equals: expect.anything() } }] },
        data: expect.objectContaining({ status: "PENDING" }),
      });
      expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
    });
  });

  /**
   * AND IT REFUSES RATHER THAN GUESSES when the payload is gone. The change's
   * own invoice can be rebuilt from the `BookingModification` row; a second ask
   * cannot, because the share it bills lives only in the payload. Rebuilding
   * from the task's current amount would be a claim about what this row was
   * queued with.
   *
   * This is now the LAST RESORT rather than the ordinary Xero-rejection ending,
   * which is what it silently was before the create path stopped replacing the
   * payload. It stays pinned because the refusal must never quietly become a
   * rebuild.
   */
  it("refuses to replay a second supplementary invoice whose payload was overwritten", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "ManualRefundTask",
        localId: "task_2",
        requestPayload: { invoices: [{ total: 30 }] },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow(/cannot be replayed from this screen/);
    expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
  });

  // #1356: a surviving queued payload wins over the modification record — the
  // Xero idempotency key embeds the amounts, so replaying the stored values
  // keeps the retry deduplicable against the original attempt (a pre-#1356
  // clamped operation must NOT re-bill under a fresh signed key).
  it("replays the STORED payload amounts over the record for key stability (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_legacy",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 0,
          changeFeeCents: 1000,
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -500,
      changeFeeCents: 1000,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        priceDiffCents: 0,
        changeFeeCents: 1000,
      })
    );
  });

  // F7 (#1882): the retry branch must thread recordPayment exactly like the
  // outbox dispatch (`recordPayment: payload.recordPayment ?? true`). A
  // positive-delta edit with no confirmed additional Stripe payment (e.g. an
  // unpaid Internet-Banking supplementary invoice) is queued with
  // recordPayment=false; a retry that drops the flag lets the worker default
  // to true and books a phantom Stripe-clearing payment for cash that was
  // never captured.
  it("replays the STORED recordPayment=false so a retry cannot record phantom cash (#1882)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_ib_unpaid",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 2500,
          changeFeeCents: 500,
          recordPayment: false,
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ recordPayment: false })
    );
  });

  it.each([
    ["dated with its payment, however lately it was written", false, { reason: LEGACY_ADDITIONAL_BACKFILL_REASON, createdAt: new Date("2026-04-01T00:00:00Z") }],
    ["asked for with the change, as any other extra is", true, { reason: null, createdAt: new Date("2026-07-01T00:00:01Z") }],
  ])("a paid extra of the change's own amount, %s, is card evidence for it: %s (#4521)", async (_name, recorded, row) => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({ entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: "mod_seeded", requestPayload: {} })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 2500, changeFeeCents: 500, createdAt: new Date("2026-07-01T00:00:00Z") });
    const extra = {
      id: "extra", payment: { bookingId: "book_123" }, kind: "ADDITIONAL", source: "STRIPE", status: "SUCCEEDED", amountCents: 3000,
      updatedAt: new Date("2026-07-02T00:00:00Z"), ...row,
    };
    mocks.findFirstPaymentTransaction.mockImplementation(async ({ where }: { where: WhereInput }) => (matchesWhere(extra, where) ? { id: extra.id } : null));

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(expect.objectContaining({ recordPayment: recorded }));
  });

  it("MUTATION #3953 round 9: a replay asked to record the payment asks again under the change's lock, and replays unpaid where a capture's receipt records it", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_receipt",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 2500,
          changeFeeCents: 500,
          paymentIntentId: "pi_change",
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });
    mocks.supplementaryReplayMayRecordPayment.mockResolvedValueOnce({ recordPayment: false, raisedUnpaid: true });

    // Round 11: the officer is told it was raised unpaid, and why.
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).resolves.toEqual({
      message: "Retried Xero supplementary invoice creation, raised unpaid: the card payment it would record is recorded by its own receipt, or overlaps a credit-release payment.",
      retryRowId: "op_retry",
    });

    expect(mocks.supplementaryReplayMayRecordPayment).toHaveBeenCalledWith({
      operationId: "op_123",
      bookingId: "book_123",
      bookingModificationId: "mod_receipt",
    });
    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ recordPayment: false })
    );
  });

  // #3953 round 10: a #3980 gap invoice's coverage record (`primaryInvoiceGap`,
  // `coveredPaymentIntentIds`, `coveredCaptureCents`) is never an input to the
  // create - the outbox dispatch passes none either; it lives on the QUEUED
  // row, which the replay never rewrites and which stays FAILED (not
  // CANCELLED), so the readers that filter on `queueType` keep finding it. The
  // replay's own row is a direct call's, with no `queueType`, invisible to them.
  it("replays a #3980 gap invoice with its queued amounts and payment, leaving its coverage record on the queued row (#3953)", async () => {
    const gapPayload = {
      queueType: "SUPPLEMENTARY_INVOICE",
      bookingId: "book_123",
      bookingModificationId: "mod_gap",
      priceDiffCents: 0,
      changeFeeCents: 2500,
      recordPayment: true,
      primaryInvoiceGap: true,
      coveredPaymentIntentIds: ["pi_change"],
      coveredCaptureCents: { pi_change: 2500 },
    };
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_gap",
        requestPayload: gapPayload,
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 9999,
      changeFeeCents: 9999,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "book_123",
        bookingModificationId: "mod_gap",
        priceDiffCents: 0,
        changeFeeCents: 2500,
        recordPayment: true,
      })
    );
    expect(mocks.createXeroSupplementaryInvoice.mock.calls[0]![0]).not.toHaveProperty("syncOperationId");
    // The queued row - the coverage record - is never rewritten by the replay.
    expect(
      mocks.updateManyOperation.mock.calls.filter(([args]) => "requestPayload" in ((args as { data?: object }).data ?? {}))
    ).toEqual([]);
  });

  it("defaults a stored payload without the flag to recordPayment=true like the outbox dispatch (#1882)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_pre_flag",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 2500,
          changeFeeCents: 500,
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ recordPayment: true })
    );
  });

  // F7 (#1882): the worker overwrites requestPayload with the raw Xero request
  // shape before calling Xero, so a FAILED op from a real Xero error has lost
  // the recordPayment flag. The retry must then derive it from capture
  // evidence — a SUCCEEDED ADDITIONAL Stripe transaction for this booking
  // matching the modification net — and never record cash without evidence.
  it("derives recordPayment=false when the overwritten payload has no capture evidence (#1882)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_overwritten",
        requestPayload: {
          invoices: [{ lineItems: [{ unitAmount: 30 }] }],
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });
    mocks.findFirstPaymentTransaction.mockResolvedValue(null);

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.findFirstPaymentTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          payment: { bookingId: "book_123" },
          kind: "ADDITIONAL",
          source: "STRIPE",
          status: "SUCCEEDED",
          amountCents: 3000,
        }),
      })
    );
    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ recordPayment: false })
    );
  });

  it("records payment on an overwritten-payload retry only with a SUCCEEDED ADDITIONAL capture (#1882)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_captured",
        requestPayload: {
          invoices: [{ lineItems: [{ unitAmount: 30 }] }],
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: 2500,
      changeFeeCents: 500,
      createdAt: new Date("2026-07-01T00:00:00Z"),
    });
    mocks.findFirstPaymentTransaction.mockResolvedValue({ id: "txn_1" });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ recordPayment: true })
    );
  });

  it("refuses to rebuild a supplementary invoice whose signed net is not billable (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_net_negative",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -1500,
      changeFeeCents: 1000,
    });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow("no longer has a billable Xero delta");
    expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
  });

  // #1356 (F16): the rebuilt supplementary invoice must keep the SIGNED price
  // reduction so its lines sum to the net, matching the primary queue path.
  it("replays mixed-sign supplementary invoices with the signed reduction (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_mixed",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -500,
      changeFeeCents: 1000,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      bookingId: "book_123",
      priceDiffCents: -500,
      changeFeeCents: 1000,
      bookingModificationId: "mod_mixed",
      createdByMemberId: "admin_1",
      // No queued payload and no SUCCEEDED ADDITIONAL capture in this
      // scenario, so the retry must not record cash (#1882).
      recordPayment: false,
      repairExistingLink: true,
      retryClaim: claimedRetry(500, ["mod_mixed"]),
    });
  });

  it("replays modification credit note creation with contact relink enabled", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -2500,
      changeFeeCents: 0,
    });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero modification credit note creation.",
    });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      bookingId: "book_123",
      refundAmountCents: 2500,
      bookingModificationId: "mod_123",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
    });
  });

  it("MUTATION (#3993 review M1): a retried row that already sent its create tells the writer a note may exist", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_sent",
        requestPayload: {
          invoiceId: "inv_primary",
          refundAmountCents: 2500,
          creditNotes: [{ reference: "Refunded - booking book_123" }],
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -2500,
      changeFeeCents: 0,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_sent", earlierCreateSent: true }),
    );
  });

  it("replays a stored booking-edit wording with the credit note (#3536)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_cash",
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "book_123",
          refundAmountCents: 2500,
          bookingModificationId: "mod_cash",
          refundMethod: "internet-banking",
          noteWording: "cash",
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -2500,
      changeFeeCents: 0,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ refundMethod: "internet-banking", noteWording: "cash" })
    );
  });

  // #1356: the enqueued policy-limited refund amount wins over any rebuild —
  // the modification row does not record the settlement cap, and the amount
  // is embedded in the Xero idempotency key.
  it("replays the STORED policy-limited credit-note amount over the record (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_policy",
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "book_123",
          refundAmountCents: 2500,
          bookingModificationId: "mod_policy",
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -10000,
      changeFeeCents: 0,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2500 })
    );
  });

  it("recovers the stored amount from an executor-overwritten credit-note payload (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_overwritten",
        requestPayload: {
          creditNotes: [{ lineItems: [{ quantity: 1, unitAmount: 25 }] }],
          invoiceId: "inv_orig",
          refundAmountCents: 2500,
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -10000,
      changeFeeCents: 0,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 2500 })
    );
  });

  // #1356: an account-credit settlement rebuilds as an UNAPPLIED credit note —
  // the member already holds the matching spendable credit locally, so an
  // invoice-applied note would double-count the reduction.
  it("replays account-credit modification ops as unapplied credit notes (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_account",
        requestPayload: {
          queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
          bookingId: "book_123",
          paymentId: "pay_123",
          refundAmountCents: 3750,
          bookingModificationId: "mod_account",
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -5000,
      changeFeeCents: 0,
    });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero modification account-credit note creation.",
    });

    expect(mocks.createUnappliedXeroCreditNoteForModification).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      paymentId: "pay_123",
      refundAmountCents: 3750,
      bookingModificationId: "mod_account",
      createdByMemberId: "admin_1",
      retryOfOperationId: "op_123",
    });
    expect(mocks.createXeroCreditNoteForModification).not.toHaveBeenCalled();
  });

  it("discriminates account-credit ops via the queueType column when the payload was overwritten (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_account_overwritten",
        queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
        requestPayload: {
          creditNotes: [{ lineItems: [{ quantity: 1, unitAmount: 37.5 }] }],
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -3750,
      changeFeeCents: 0,
    });
    mocks.findUniqueBooking.mockResolvedValue({
      payment: { id: "pay_123" },
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createUnappliedXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentId: "pay_123",
        refundAmountCents: 3750,
      })
    );
    expect(mocks.createXeroCreditNoteForModification).not.toHaveBeenCalled();
  });

  // #1356 (F16): the rebuilt modification credit note refunds the NET of the
  // signed components — |priceDiff| alone would over-credit by the fee on a
  // mixed-sign reduction-plus-fee edit.
  it("replays mixed-sign modification credit notes for the net, not |priceDiff| (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_mixed_net",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -1000,
      changeFeeCents: 500,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith({
      format: CLUB_FORMAT_TEST,
      bookingId: "book_123",
      refundAmountCents: 500,
      bookingModificationId: "mod_mixed_net",
      createdByMemberId: "admin_1",
      repairExistingLink: true,
    });
  });

  it("MUTATION: #3791 - rebuilds a review task's share under its own task-scoped keys", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_review",
        requestPayload: {
          queueType: "MODIFICATION_CREDIT_NOTE",
          bookingId: "book_123",
          refundAmountCents: 1000,
          bookingModificationId: "mod_review",
          reviewTaskId: "task_7",
          refundMethod: "account-credit",
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -2500,
      changeFeeCents: 0,
    });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ refundAmountCents: 1000, reviewTaskId: "task_7", refundMethod: "account-credit" }),
    );
  });

  it("MUTATION: #3791 - retries a FAILED review account note on a PARKED anchor from its executed payload, never from the anchor's zero net", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_parked",
        queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
        // The shape `createUnappliedXeroCreditNote` leaves after it ran.
        requestPayload: {
          creditNotes: [{ type: "ACCRECCREDIT" }],
          refundAmountCents: 2500,
          queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
          bookingId: "book_123",
          paymentId: "pay_123",
          bookingModificationId: "mod_parked",
          reviewTaskId: "task_9",
        },
      })
    );
    // The parked edit moved no money of its own.
    mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 0, changeFeeCents: 0 });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.createUnappliedXeroCreditNoteForModification).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "pay_123", refundAmountCents: 2500, bookingModificationId: "mod_parked", reviewTaskId: "task_9" }),
    );
  });

  it("refuses to rebuild a modification credit note when the signed net is not a reduction (#1356)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_net_positive",
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({
      bookingId: "book_123",
      priceDiffCents: -500,
      changeFeeCents: 1000,
    });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow("no longer has a refundable Xero delta");
    expect(mocks.createXeroCreditNoteForModification).not.toHaveBeenCalled();
  });

  it("repairs partial booking invoice payment recording", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        xeroObjectId: "inv_123",
        responsePayload: {
          invoice: {
            invoices: [{ total: 45.67 }],
          },
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero booking invoice payment recording.",
    });

    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledWith({
      localModel: "Payment",
      localId: "pay_123",
      invoiceId: "inv_123",
      amountCents: 4567,
      idempotencyKey: "payment:pay_123:invoice-payment:v1",
      reference: `${CLUB_NAME} invoice payment pay_123`,
      role: "INVOICE_PAYMENT",
      createdByMemberId: "admin_1",
      metadata: {
        invoiceId: "inv_123",
        amountCents: 4567,
      },
      // ALP-1312: a booking's card payment is looked for on the invoice before it is linked.
      confirmAnswered: expect.any(Function),
    });
  });

  // #4010: the repair records the cash the create would have recorded — the
  // figure stored with the invoice link, capped for applied account credit —
  // not the invoice total. The total is only an older operation's fallback.
  describe("primary invoice PARTIAL repair sizes at the stored cash figure (#4010)", () => {
    // `attempted` undefined models a record written before #4010 stored it.
    const storedAtLink = (
      primaryInvoiceCashCents: number,
      xeroInvoiceId = "inv_123",
      primaryInvoiceAttemptedCashCents: number | undefined = primaryInvoiceCashCents,
    ) => ({
      invoices: [{ lineItems: [{ quantity: 1, unitAmount: 100 }] }],
      primaryInvoiceBilledFee: {
        xeroInvoiceId,
        billedChangeFeeCents: 0,
        billedTotalCents: 10_000,
        recordedChangeFeeCentsAtLink: 0,
        primaryInvoiceCashCents,
        ...(primaryInvoiceAttemptedCashCents === undefined ? {} : { primaryInvoiceAttemptedCashCents }),
      },
    });
    const partialPrimary = (requestPayload: unknown) =>
      makeOperation({
        status: "PARTIAL",
        xeroObjectId: "inv_123",
        requestPayload,
        responsePayload: {
          invoice: { invoices: [{ total: 100 }] },
          paymentError: { message: "Xero rejected the payment" },
        },
      });
    const repairedPaymentCents = () => {
      expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
      const call = mocks.createXeroPaymentForInvoice.mock.calls[0][0];
      expect(call.metadata.amountCents).toBe(call.amountCents);
      expect(call.idempotencyKey).toBe("payment:pay_123:invoice-payment:v1");
      return call.amountCents;
    };

    it("card plus applied credit: records the card cash (total less credit), not the total", async () => {
      // $100 invoice, $20 of it paid by applied credit: the card paid $80.
      mocks.findUniqueOperation.mockResolvedValue(partialPrimary(storedAtLink(8_000)));
      await expect(
        retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
      ).resolves.toEqual({ message: "Repaired Xero booking invoice payment recording." });
      expect(repairedPaymentCents()).toBe(8_000);
    });

    // #4010 review: the stored cash is floored at an earlier unmatched payment
    // on the invoice; the repair records what the create tried to pay.
    it.each([
      { floored: 6_000, attempted: 4_000 },
      { floored: 3_000, attempted: 2_000 },
    ])("records the attempted $attempted, never the floored $floored", async ({ floored, attempted }) => {
      mocks.findUniqueOperation.mockResolvedValue(partialPrimary(storedAtLink(floored, "inv_123", attempted)));
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
      expect(repairedPaymentCents()).toBe(attempted);
    });

    it("a record from before the attempted figure falls back to the stored cash", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialPrimary(storedAtLink(8_000, "inv_123", undefined)));
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
      expect(repairedPaymentCents()).toBe(8_000);
    });

    it("card only: the stored figure is the total, so the repair is unchanged", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialPrimary(storedAtLink(10_000)));
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
      expect(repairedPaymentCents()).toBe(10_000);
    });

    it("an operation from before the stored figure falls back to the invoice total", async () => {
      // Pre-#3955: no record at all.
      mocks.findUniqueOperation.mockResolvedValue(
        partialPrimary({ invoices: [{ lineItems: [{ quantity: 1, unitAmount: 100 }] }] }),
      );
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
      expect(repairedPaymentCents()).toBe(10_000);
    });

    it("a record without the cash figure (pre-round-5) or for another invoice also falls back", async () => {
      const withoutCash: Record<string, unknown> = { ...storedAtLink(8_000, "inv_123", undefined).primaryInvoiceBilledFee };
      delete withoutCash.primaryInvoiceCashCents;
      for (const requestPayload of [
        { ...storedAtLink(8_000), primaryInvoiceBilledFee: withoutCash },
        storedAtLink(8_000, "inv_other"),
      ]) {
        vi.clearAllMocks();
        mocks.findUniqueOperation.mockResolvedValue(partialPrimary(requestPayload));
        await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });
        expect(repairedPaymentCents()).toBe(10_000);
      }
    });

    it("a stored figure of zero records no payment and says the credit took it, not that the invoice was zero", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialPrimary(storedAtLink(0)));
      await expect(
        retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
      ).resolves.toEqual({
        message:
          "Marked Xero booking invoice as repaired without payment recording: its applied account credit leaves no card cash to record.",
      });
      expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: "op_123" }),
        expect.objectContaining({
          status: "SUCCEEDED",
          responsePayload: expect.objectContaining({
            paymentSkipped: true,
            paymentSkipReason: PRIMARY_INVOICE_NOTHING_LEFT_DUE_REASON,
          }),
        }),
        { retryClaim: true, alert: false },
      );
    });
  });

  // #2258 round-2, money-adjacent: an invoice can be PARTIAL because only its
  // EMAIL failed, and every such case is an INTERNET_BANKING booking whose Xero
  // payment is deliberately skipped because the member has not paid. Repairing
  // one records a bank payment against an unpaid invoice and falsely settles it.
  it("refuses the payment repair when the PARTIAL was email-only, not a payment fault", async () => {
    const emailOnlyPartial = makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      responsePayload: storedInvoicePayload(
        { invoice: { invoices: [{ total: 45.67 }] }, paymentError: null, paymentSkipped: true },
        { error: { message: "emailInvoice failed" }, failureCause: "PROVIDER" },
      ),
    });
    mocks.findUniqueOperation.mockResolvedValue(emailOnlyPartial);

    // Not offered in the panel...
    const meta = getXeroOperationRetryMeta(emailOnlyPartial);
    expect(meta.supported).toBe(false);
    expect(meta.reason).toContain("falsely settle");

    // ...and not performed if invoked anyway.
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow();
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it.each([
    ["not yet paid", false],
    ["captured", true],
  ])("refuses it for an email-only PARTIAL stored before #5420 (%s), whose email keys all read [REDACTED]", async (_name, paymentSkipped) => {
    // What such a row holds: the writer's old `invoiceEmail...` keys, every value
    // redacted on the way in. No payment leg ran, so it is an Internet Banking
    // invoice and still reads as an email fault: no bank payment is recorded.
    const storedBefore5420 = makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      responsePayload: sanitizeForJson({
        invoice: { invoices: [{ total: 45.67 }] },
        payment: null,
        paymentError: null,
        paymentSkipped,
        invoiceEmail: null,
        invoiceEmailError: new Error("emailInvoice failed"),
        invoiceEmailWithheldByNoEmails: false,
        invoiceEmailWithheldByCreationChoice: false,
      }),
    });
    mocks.findUniqueOperation.mockResolvedValue(storedBefore5420);

    expect(getXeroOperationRetryMeta(storedBefore5420)).toMatchObject({ supported: false, reason: expect.stringContaining("falsely settle") });
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow();
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("refuses it for a withheld-by-No-emails PARTIAL too", async () => {
    const withheldPartial = makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      responsePayload: storedInvoicePayload(
        { invoice: { invoices: [{ total: 45.67 }] }, paymentError: null },
        { withheldByNoEmails: true },
      ),
    });
    mocks.findUniqueOperation.mockResolvedValue(withheldPartial);

    expect(getXeroOperationRetryMeta(withheldPartial).supported).toBe(false);
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow();
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("refuses it for a withheld-at-creation PARTIAL too (#2929)", async () => {
    // Same hazard, second reason. Like the case above, this payload carries NO
    // `paymentSkipped`, so the refusal has to come from the withhold key
    // itself -- which is the point of checking it rather than trusting that an
    // Internet Banking operation always says its payment was skipped.
    const withheldAtCreation = makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      responsePayload: storedInvoicePayload(
        { invoice: { invoices: [{ total: 45.67 }] }, paymentError: null },
        { withheldByCreationChoice: true },
      ),
    });
    mocks.findUniqueOperation.mockResolvedValue(withheldAtCreation);

    expect(getXeroOperationRetryMeta(withheldAtCreation).supported).toBe(false);
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow();
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
  });

  it("still repairs a genuine payment fault, and a legacy payload of unknown shape", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        xeroObjectId: "inv_123",
        responsePayload: {
          invoice: { invoices: [{ total: 45.67 }] },
          paymentError: { message: "Xero rejected the payment" },
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero booking invoice payment recording.",
    });
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalled();
  });

  it("repairs partial supplementary invoice payment recording", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        localModel: "BookingModification",
        localId: "mod_123",
        xeroObjectId: "inv_sup_123",
        responsePayload: {
          invoice: {
            invoices: [{ total: 30 }],
          },
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero supplementary invoice payment recording.",
    });

    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledWith({
      localModel: "BookingModification",
      localId: "mod_123",
      invoiceId: "inv_sup_123",
      amountCents: 3000,
      idempotencyKey: "booking-mod:mod_123:supplementary-payment:3000:v1",
      reference: `${CLUB_NAME} supplementary payment mod_123`,
      role: "SUPPLEMENTARY_INVOICE_PAYMENT",
      createdByMemberId: "admin_1",
      metadata: {
        invoiceId: "inv_sup_123",
        amountCents: 3000,
      },
    });
  });

  it("MUTATION #4494: a PARTIAL gap invoice whose payment would overlap the credit-release sweep's share is closed with no payment", async () => {
    const operation = makeOperation({
      status: "PARTIAL",
      localModel: "BookingModification",
      localId: "mod_123",
      xeroObjectId: "inv_sup_123",
      requestPayload: { primaryInvoiceGap: true, bookingId: "booking_1", coveredPaymentIntentIds: ["pi_release"] },
      responsePayload: { invoice: { invoices: [{ total: 30 }] } },
    });
    mocks.findUniqueOperation.mockResolvedValue(operation);
    const paymentOutcome = { payment: null, paymentSkipped: true, paymentSkipReason: "Not recorded: credit release." };
    mocks.skipPartialGapRepairPayment.mockResolvedValueOnce({ paymentOutcome, message: "Closed without recording a payment." });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).resolves.toEqual({
      message: "Closed without recording a payment.",
    });
    expect(mocks.skipPartialGapRepairPayment).toHaveBeenCalledWith(operation, expect.objectContaining({ id: "op_123" }), undefined);
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({ responsePayload: expect.objectContaining(paymentOutcome) }),
      expect.anything(),
    );
  });

  it("marks zero-total booking invoice partials as repaired without creating a payment", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        xeroObjectId: "inv_zero",
        responsePayload: {
          invoice: {
            invoices: [{ total: 0 }],
          },
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Marked zero-total Xero booking invoice as repaired without payment recording.",
    });

    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        xeroObjectType: "INVOICE",
        xeroObjectId: "inv_zero",
        responsePayload: expect.objectContaining({
          payment: null,
          paymentError: null,
          paymentSkipped: true,
          paymentSkipReason: "Zero-total invoice does not require Xero payment recording.",
        }),
      }),
      { retryClaim: true, alert: false },
    );
  });

  it("repairs the refund payment leg against the account the original leg recorded (INV-PAY-101)", async () => {
    mocks.getResolvedAccountMapping.mockResolvedValue({
      code: "090",
      itemCode: null,
      codeExplicitlyConfigured: true,
    });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: {
          allocation: { invoiceId: "inv_123", amount: 12.34 },
          refundMethod: "internet-banking",
        },
        responsePayload: {},
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: expect.objectContaining({ id: "op_123" }),
        paymentId: "pay_123",
        creditNoteId: "cn_123",
        originalInvoiceId: "inv_123",
        refundMethod: "internet-banking",
        refundMethodRecorded: true,
      })
    );
  });

  it("leaves a recorded bank-transfer note unsettled on repair while no refund account is chosen (INV-PAY-101)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: {
          allocation: { invoiceId: "inv_123", amount: 12.34 },
          refundMethod: "internet-banking",
        },
        responsePayload: {},
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    // The settlement decision (unsettled while no account is chosen) runs
    // inside the shared leg, pinned in xero-refund-note-crash-window.test.ts;
    // the repair hands it the method the row recorded.
    expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ refundMethod: "internet-banking", refundMethodRecorded: true })
    );
  });

  it("never settles a legacy note for a non-Stripe payment from the Stripe account on repair (INV-PAY-101)", async () => {
    // A pre-#3529 row carries no method. Its payment was internet banking, so
    // nothing in the ledger says a transfer was made; the old repair would
    // have marked the note paid from the Stripe account.
    mocks.getResolvedAccountMapping.mockResolvedValue({
      code: "090",
      itemCode: null,
      codeExplicitlyConfigured: true,
    });
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "INTERNET_BANKING" });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: { allocation: { invoiceId: "inv_123", amount: 12.34 } },
        responsePayload: {},
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    // A method nobody recorded, read off an internet-banking payment: the
    // shared leg's `resolveRefundSettlement` leaves it unsettled.
    expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ refundMethod: "internet-banking", refundMethodRecorded: false })
    );
  });

  it("does not re-repair a note that was left unsettled by design (INV-PAY-101)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: {
          allocation: { invoiceId: "inv_123", amount: 12.34 },
          refundMethod: "internet-banking",
        },
        responsePayload: { refundPaymentSkipped: true, refundPaymentSkipReason: "unset" },
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.finishRefundCreditNoteSettlement).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ refundPaymentSkipped: true, refundPaymentSkipReason: "unset" }),
        // #4279: the note is adopted inside that completion, only if its claim wins.
        canonicalRefundNote: { paymentId: "pay_123", creditNoteId: "cn_123" },
      }),
      { retryClaim: true },
    );
    expect(mocks.updatePayment).not.toHaveBeenCalledWith(expect.objectContaining({ data: { xeroRefundCreditNoteId: "cn_123" } }));
  });

  it("MUTATION (INV-ADDPAY-041): a PARTIAL row's repair never writes a note Xero voided into the payment's pointer", async () => {
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE" });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL", entityType: "CREDIT_NOTE", operationType: "CREATE", xeroObjectId: "cn_123",
        requestPayload: { allocation: { invoiceId: "inv_123", amount: 12.34 } },
        responsePayload: { allocation: { allocations: [{ amount: 12.34 }] } },
      })
    );
    mocks.findManyXeroObjectLink.mockImplementation((async ({ where }: any) =>
      where?.role === "REFUND_CREDIT_NOTE" ? [{ xeroObjectId: "cn_123", metadata: { amountCents: 1234, status: "VOIDED" } }] : []) as never);
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    try {
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

      expect(mocks.updatePayment).not.toHaveBeenCalledWith(expect.objectContaining({ data: { xeroRefundCreditNoteId: "cn_123" } }));
    } finally {
      mocks.findManyXeroObjectLink.mockImplementation((async () => []) as never);
    }
  });

  it("repairs partial refund credit note follow-up actions", async () => {
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE" });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: {
          allocation: {
            invoiceId: "inv_123",
            amount: 12.34,
          },
        },
        responsePayload: {
          allocation: {
            allocations: [{ amount: 12.34 }],
          },
        },
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero refund credit note follow-up actions.",
    });

    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
    // #4279: no pointer write of its own; the completion adopts the note once its claim wins.
    expect(mocks.updatePayment).not.toHaveBeenCalledWith(expect.objectContaining({ data: { xeroRefundCreditNoteId: "cn_123" } }));
    expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: expect.objectContaining({ id: "op_123" }),
        paymentId: "pay_123",
        originalInvoiceId: "inv_123",
        creditNoteId: "cn_123",
        adoptAsCanonicalRefundNote: true,
        // `INV-PAY-101`: a pre-#3529 row carries no method, and this payment's
        // source is Stripe, so the repair settles it as the card refund it was.
        refundMethod: "card",
        refundMethodRecorded: false,
      })
    );
  });

  it("surfaces a payment that fails in the shared leg, which has already left the row PARTIAL (#3548)", async () => {
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE" });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_123",
        requestPayload: { allocation: { invoiceId: "inv_123", amount: 12.34 } },
        responsePayload: {},
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });
    mocks.finishRefundCreditNoteSettlement.mockResolvedValueOnce({ refundPaymentErr: new Error("Xero 503") });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toThrow("Xero 503");
  });

  it("repairs failed refund credit note creates from the existing Xero credit note", async () => {
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE" });
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        xeroObjectId: "cn_legacy_123",
        xeroObjectNumber: "CN-123",
        requestPayload: {
          allocation: {
            invoiceId: "inv_legacy_123",
            amount: 0.1,
          },
        },
        responsePayload: "{\"response\":{\"statusCode\":400}}",
      })
    );
    mocks.updatePayment.mockResolvedValue({ id: "pay_123" });

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero refund credit note follow-up actions.",
    });

    expect(mocks.createXeroCreditNote).not.toHaveBeenCalled();
    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
    // #4279: the FAILED arm hands the adoption to the completion too.
    expect(mocks.updatePayment).not.toHaveBeenCalledWith(expect.objectContaining({ data: { xeroRefundCreditNoteId: "cn_legacy_123" } }));
    expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: expect.objectContaining({ id: "op_123" }),
        paymentId: "pay_123",
        originalInvoiceId: "inv_legacy_123",
        creditNoteId: "cn_legacy_123",
        adoptAsCanonicalRefundNote: true,
        refundMethod: "card",
      })
    );
  });

  it("repairs partial modification credit note allocations", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        xeroObjectId: "cn_123",
        requestPayload: {
          invoiceId: "inv_123",
          refundAmountCents: 2500,
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Repaired Xero modification credit note allocation.",
    });

    expect(mocks.allocateCreditNoteToInvoice).toHaveBeenCalledWith(
      "cn_123",
      "inv_123",
      2500,
      {
        localModel: "BookingModification",
        localId: "mod_123",
        role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        createdByMemberId: "admin_1",
        lookFirst: true,
      }
    );
  });

  // #3535: a clearing note planned across the primary and a supplementary
  // invoice replays exactly that plan, skipping the target already allocated.
  it("repairs a partial clearing note across its recorded invoices, skipping one already allocated", async () => {
    mocks.findManyXeroObjectLink.mockResolvedValueOnce([
      { role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", metadata: { creditNoteId: "cn_clear", invoiceId: "inv_primary", amountCents: 30000 } },
      // A different note's allocation to the same invoice does not count.
      { role: "MODIFICATION_CREDIT_NOTE_ALLOCATION", metadata: { creditNoteId: "cn_other", invoiceId: "inv_supp", amountCents: 11000 } },
    ]);
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Booking",
        localId: "booking_7",
        xeroObjectId: "cn_clear",
        requestPayload: {
          invoiceId: "inv_primary",
          refundAmountCents: 41000,
          clearsUnpaidInvoice: true,
          allocations: [
            { invoiceId: "inv_primary", amountCents: 30000 },
            { invoiceId: "inv_supp", amountCents: 11000 },
          ],
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Repaired Xero modification credit note allocation." });

    expect(mocks.allocateCreditNoteToInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.allocateCreditNoteToInvoice).toHaveBeenCalledWith("cn_clear", "inv_supp", 11000, {
      localModel: "Booking",
      localId: "booking_7",
      role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
      createdByMemberId: "admin_1",
      lookFirst: true,
    });
  });

  // #3535: a plan whose invoice id was redacted into storage is refused, never
  // replayed against "[REDACTED]".
  it("refuses to replay a clearing note's plan when an invoice id in it was redacted", async () => {
    const redactedPlan = makeOperation({
      status: "PARTIAL",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Booking",
      localId: "booking_7",
      xeroObjectId: "cn_clear",
      requestPayload: {
        invoiceId: "inv_primary",
        refundAmountCents: 41000,
        allocations: [
          { invoiceId: "inv_primary", amountCents: 30000 },
          { invoiceId: "[REDACTED]", amountCents: 11000 },
        ],
      },
    });
    expect(getXeroOperationRetryMeta(redactedPlan)).toEqual({
      supported: false,
      reason: expect.stringContaining("redacted invoice id"),
    });
    mocks.findUniqueOperation.mockResolvedValue(redactedPlan);
    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).rejects.toThrow(/redacted invoice id/);
    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
  });

  it("replays membership cancellation credit note creation using the stored request payload", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "MemberSubscription",
        localId: "sub_123",
        requestPayload: {
          requestId: "request_1",
          participantId: "participant_1",
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({
      message: "Retried Xero membership cancellation credit note creation.",
    });

    expect(mocks.createXeroMembershipCancellationCreditNote).toHaveBeenCalledWith({
      subscriptionId: "sub_123",
      requestId: "request_1",
      participantId: "participant_1",
      createdByMemberId: "admin_1",
      syncOperation: expect.objectContaining({ id: "op_123" }),
    });
  });

  // #3635: a kept late capture's invoice goes back to the outbox from its
  // queued payload, which its worker keeps beside the request it sent.
  it("returns a failed or partial kept late-capture invoice to the outbox with its queued payload", async () => {
    const queued = {
      queueType: "KEPT_LATE_CAPTURE_INVOICE",
      bookingId: "booking_1",
      manualRefundTaskId: "task_kept",
      paymentIntentId: "pi_kept",
      capturedCents: 24000,
      capturedOn: "2026-06-10",
    };
    for (const status of ["FAILED", "PARTIAL"] as const) {
      mocks.updateManyOperation.mockReset();
      const operation = makeOperation({
        status,
        localModel: "ManualRefundTask",
        localId: "task_kept",
        queueType: "KEPT_LATE_CAPTURE_INVOICE",
        requestPayload: { ...queued, invoices: [{ type: "ACCREC" }] },
      });
      expect(getXeroOperationRetryMeta(operation)).toEqual({ supported: true, reason: null });
      mocks.findUniqueOperation.mockResolvedValue(operation);
      mocks.updateManyOperation.mockResolvedValue({ count: 1 });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Queued the kept-payment Xero invoice for retry.",
      });
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: requeuedWhere({ status: { in: ["FAILED", "PARTIAL"] }, manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
        data: expect.objectContaining({ status: "PENDING", requestPayload: queued }),
      });
    }

    // Unreadable cents are never guessed.
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          localModel: "ManualRefundTask",
          localId: "task_kept",
          queueType: "KEPT_LATE_CAPTURE_INVOICE",
          requestPayload: { ...queued, capturedCents: null },
        }),
      ).supported,
    ).toBe(false);
  });

  // #4369, #4525 (M13): a failed card refund's reversal goes back to the outbox
  // from its queued payload, keeping the invoice it sent so a replay's export
  // manifest reads those lines rather than rebuilding them.
  it("returns a partial failed-card-refund reversal to the outbox, keeping the invoice it sent", async () => {
    const queued = {
      queueType: "CARD_REFUND_REVERSAL_INVOICE",
      bookingId: "booking_1",
      paymentId: "payment_1",
      closeTaskId: "close_1",
      amountCents: 5000,
      closedOn: "2026-06-10",
    };
    const invoices = [{ type: "ACCREC", lineItems: [{ description: "Returned", lineAmount: 50 }] }];
    for (const [stored, expected] of [
      [{ ...queued, invoices }, { ...queued, invoices }],
      [queued, queued],
    ] as const) {
      mocks.updateManyOperation.mockReset();
      const operation = makeOperation({
        status: "PARTIAL",
        localModel: "Payment",
        localId: "payment_1",
        queueType: "CARD_REFUND_REVERSAL_INVOICE",
        requestPayload: stored,
      });
      expect(getXeroOperationRetryMeta(operation)).toEqual({ supported: true, reason: null });
      mocks.findUniqueOperation.mockResolvedValue(operation);
      mocks.updateManyOperation.mockResolvedValue({ count: 1 });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Queued the failed-card-refund reversal invoice for retry.",
      });
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: requeuedWhere({ status: { in: ["FAILED", "PARTIAL"] }, manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
        data: expect.objectContaining({ status: "PENDING", requestPayload: expected }),
      });
    }
  });

  // #3924 round 9 (`INV-PAY-122`): a late card charge's change invoice that
  // FAILED goes back to the outbox on its own row, so its worker - not an
  // inline replay minting a row that does not name the charge - records the
  // invoice where the charge's receipt reads it, and queues the note a
  // "Paid another way" close waits for.
  it("MUTATION: returns a FAILED late-capture change invoice to the outbox on its own row, never replaying it inline", async () => {
    const queued = {
      queueType: "SUPPLEMENTARY_INVOICE",
      bookingId: "book_123",
      priceDiffCents: 3000,
      changeFeeCents: 0,
      bookingModificationId: "mod_123",
      recordPayment: true,
      paymentIntentId: "pi_late",
      keptLateCaptureDay: "2026-06-10",
      invoices: [{ type: "ACCREC" }],
    };
    const operation = makeOperation({
      status: "FAILED",
      entityType: "INVOICE",
      operationType: "CREATE",
      localModel: "BookingModification",
      localId: "mod_123",
      queueType: "SUPPLEMENTARY_INVOICE",
      requestPayload: queued,
    });
    mocks.findUniqueOperation.mockResolvedValue(operation);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
    mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued the late card charge's change invoice for retry.",
    });
    expect(mocks.findUniqueManualRefundTask).toHaveBeenCalledWith({
      where: { lateCaptureApprovalIntentId: "pi_late" },
      select: { id: true },
    });
    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      where: requeuedWhere({ status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
      // #3953 round 11: the stored payload - the intent the note step reads,
      // and the charge day - is kept as it stands, never written back.
      data: expect.objectContaining({ status: "PENDING" }),
    });
    expect(mocks.updateManyOperation.mock.calls[0]![0].data).not.toHaveProperty("requestPayload");
    expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
  });

  it("MUTATION #3953 round 11: decides the late charge's change invoice again under the change's lock before requeueing it, and never writes back the payload it read", async () => {
    const queued = {
      queueType: "SUPPLEMENTARY_INVOICE",
      bookingId: "book_123",
      priceDiffCents: 3000,
      changeFeeCents: 0,
      bookingModificationId: "mod_123",
      recordPayment: true,
      paymentIntentId: "pi_late",
    };
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        queueType: "SUPPLEMENTARY_INVOICE",
        requestPayload: queued,
      }),
    );
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
    mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
    // A receipt's switch (or this check) set the row unpaid since it was read.
    mocks.supplementaryReplayMayRecordPayment.mockResolvedValueOnce({ recordPayment: false, raisedUnpaid: true });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

    expect(mocks.supplementaryReplayMayRecordPayment).toHaveBeenCalledWith({
      operationId: "op_123",
      bookingId: "book_123",
      bookingModificationId: "mod_123",
    });
    expect(mocks.supplementaryReplayMayRecordPayment.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.updateManyOperation.mock.invocationCallOrder[0]!,
    );
    for (const [args] of mocks.updateManyOperation.mock.calls) {
      expect((args as { data: object }).data).not.toHaveProperty("requestPayload");
    }
  });

  // #3924 round 10 (finding 2): one whose change is already linked to its
  // invoice in Xero is never sent again.
  it("MUTATION: round 10: refuses with a 409 a late charge's change invoice already linked in Xero, and says to mark it resolved", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        queueType: "SUPPLEMENTARY_INVOICE",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 3000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          recordPayment: true,
          paymentIntentId: "pi_late",
        },
      }),
    );
    mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
    mocks.findFirstXeroObjectLink.mockResolvedValueOnce({ xeroObjectId: "inv_linked" });

    const refused = retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    await expect(refused).rejects.toBeInstanceOf(XeroOperationRetryError);
    await expect(refused).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("Mark this operation resolved as fixed in Xero instead"),
    });
    // Round 12: no close and no card refund yet - nothing is said not to be
    // recorded by hand, and a later card refund is.
    await expect(refused).rejects.toMatchObject({
      message: expect.stringMatching(
        /instead, and do that first, before recording anything by hand in Xero\. If this charge is refunded to the card, record that refund by hand in Xero: once this operation is resolved the app raises no refund note for it\.$/,
      ),
    });
    await expect(refused).rejects.not.toMatchObject({ message: expect.stringMatching(/Do not record/) });
    // Round 11 (`INV-SSOT`): the receipt reader's own link query.
    expect(mocks.findFirstXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [{ localModel: "BookingModification", localId: "mod_123" }],
          xeroObjectType: "INVOICE",
          role: "SUPPLEMENTARY_INVOICE",
          active: true,
        },
        select: { xeroObjectId: true },
      }),
    );
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    expect(mocks.createXeroSupplementaryInvoice).not.toHaveBeenCalled();
  });

  // #3924 round 12 (F1): once the row is resolved, a refund closed as paid
  // another way reads the linked invoice as its receipt and its note follows,
  // but every card-refund path reads the row resolved by hand - so the 409
  // says which share to record by hand and which never to.
  describe("round 12: what the linked change invoice's 409 says to record by hand", () => {
    const linkedLateChange = () =>
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        queueType: "SUPPLEMENTARY_INVOICE",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 40000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          recordPayment: true,
          paymentIntentId: "pi_late",
        },
      });
    const refusal = async ({
      closeCents,
      cardCents,
      mayBeInXeroCents = 0,
      notesCanStillLand = false,
      notedLaterCents = 0,
    }: {
      closeCents: number | null;
      cardCents: number;
      mayBeInXeroCents?: number;
      notesCanStillLand?: boolean;
      notedLaterCents?: number;
    }) => {
      mocks.findUniqueOperation.mockResolvedValue(linkedLateChange());
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ id: "task_late" });
      mocks.findUniqueManualRefundTask.mockResolvedValueOnce({ paymentId: "payment_1" });
      mocks.findFirstXeroObjectLink.mockResolvedValueOnce({ xeroObjectId: "inv_linked" });
      mocks.findLateCaptureRefundPaidAnotherWay.mockResolvedValueOnce(
        closeCents === null ? null : { id: "close_1", paymentId: "payment_1", amountCents: closeCents },
      );
      mocks.readUnnotedLateCaptureCardRefunds.mockResolvedValueOnce({
        byHandCents: cardCents,
        mayBeInXeroCents,
        notesCanStillLand,
        notedLaterCents,
      });
      const error = await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(XeroOperationRetryError);
      expect(error).toMatchObject({ status: 409 });
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
      return (error as Error).message;
    };

    it("MUTATION: card only - the whole card refund is recorded by hand, and nothing is said not to be", async () => {
      const message = await refusal({ closeCents: null, cardCents: 40000 });
      expect(message).toMatch(/Record the \$400\.00 refunded to the card by hand in Xero: once this operation is resolved the app raises no refund note for a card refund of this charge\.$/);
      expect(message).not.toMatch(/Do not record/);
      expect(mocks.readUnnotedLateCaptureCardRefunds).toHaveBeenCalledWith("payment_1", "pi_late");
    });

    it("MUTATION: split - the close's share is not recorded by hand, the card share is", async () => {
      const message = await refusal({ closeCents: 25000, cardCents: 15000 });
      expect(message).toMatch(/Do not record the \$250\.00 paid back another way by hand: the app raises that refund note against the invoice already there, through the nightly credit check or the Xero repair tool\./);
      expect(message).toMatch(/Record the \$150\.00 refunded to the card by hand in Xero/);
    });

    it("MUTATION: close only - nothing to record by hand", async () => {
      const message = await refusal({ closeCents: 40000, cardCents: 0 });
      expect(message).toMatch(/Do not record the \$400\.00 paid back another way by hand/);
      expect(message).not.toMatch(/Record the|record that refund by hand/);
    });

    // Round 13: a $0 close leaves nothing paid back another way, so the
    // officer is still told a later card refund is theirs to record.
    it("MUTATION: round 13: a $0 close with no card refund still says to record any later card refund by hand", async () => {
      const message = await refusal({ closeCents: 0, cardCents: 0 });
      expect(message).not.toMatch(/Do not record/);
      expect(message).toMatch(/If this charge is refunded to the card, record that refund by hand in Xero: once this operation is resolved the app raises no refund note for it\.$/);
    });

    // Round 14: the row is resolved before anything is recorded by hand -
    // until then a card note waiting for the receipt may still be sent.
    it("MUTATION: round 14: says to mark the row resolved first, before recording anything by hand", async () => {
      const message = await refusal({ closeCents: null, cardCents: 40000 });
      expect(message).toMatch(
        /^This late card charge's change invoice is already in Xero, so retrying it could raise a second invoice\. Mark this operation resolved as fixed in Xero instead, and do that first, before recording anything by hand in Xero\. /,
      );
    });

    // Round 14: a card note sent without a reply may be in Xero - named apart,
    // never in the amount to record by hand, and checked in Xero first.
    it("MUTATION: round 14: a card note sent without a reply is named apart, to check in Xero before recording", async () => {
      const message = await refusal({ closeCents: null, cardCents: 25000, mayBeInXeroCents: 15000 });
      expect(message).toMatch(/Record the \$250\.00 refunded to the card by hand in Xero/);
      expect(message).toMatch(
        /A refund credit note for \$150\.00 refunded to the card may be in Xero: the app sent one, or tried to, and cannot tell whether Xero holds one now\. Check Xero for that credit note first, and record that \$150\.00 by hand only if Xero does not hold it\.$/,
      );
      expect(message).not.toMatch(/If this charge is refunded to the card/);
      const onlySent = await refusal({ closeCents: null, cardCents: 0, mayBeInXeroCents: 15000 });
      expect(onlySent).not.toMatch(/Record the|If this charge is refunded to the card/);
      expect(onlySent).toMatch(/Check Xero for that credit note first/);
    });

    // Round 14: while the card verdict still names an invoice in Xero, the
    // app's card notes land against it, and nothing says the app raises no
    // note. Round 15: what no note asks for yet is noted the next time the app
    // notes this charge, so the officer is told NOT to record it by hand.
    it("MUTATION: round 15: while card notes can still land, says the app notes the gap later and never to record it by hand", async () => {
      const message = await refusal({ closeCents: null, cardCents: 0, notesCanStillLand: true, notedLaterCents: 5000 });
      expect(message).toMatch(
        /Do not record the \$50\.00 refunded to the card that no refund note answers yet by hand: the app notes it against this charge's receipt in Xero the next time it notes this charge, as it notes this charge's other card refunds\.$/,
      );
      expect(message).not.toMatch(/Record the|raises no refund note/);
      const nothing = await refusal({ closeCents: null, cardCents: 0, notesCanStillLand: true });
      expect(nothing).not.toMatch(/Record the|Do not record|If this charge is refunded to the card|raises no refund note/);
    });
  });

  // #3924 round 10 (finding 3): an ordinary card edit's invoice names its
  // `paymentIntentId` too, but no approval task owns it: the inline replay.
  it("MUTATION: round 10: an ordinary card edit's FAILED invoice - an intent no approval task owns - keeps the inline replay", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        queueType: "SUPPLEMENTARY_INVOICE",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 3000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          recordPayment: true,
          paymentIntentId: "pi_card_edit",
        },
      }),
    );
    mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 3000, changeFeeCents: 0 });
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.findUniqueManualRefundTask).toHaveBeenCalledWith({
      where: { lateCaptureApprovalIntentId: "pi_card_edit" },
      select: { id: true },
    });
    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledTimes(1);
    expect(mocks.updateManyOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PENDING" }) }),
    );
  });

  // #4525 review: that inline replay hands the queued capture to the sender,
  // so the payment's capture receipt names it rather than freezing a conflict.
  it("MUTATION #4525: the inline replay of an ordinary card edit's FAILED invoice names its queued capture for the receipt", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 3000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          recordPayment: true,
          paymentIntentId: "pi_card_edit",
        },
      }),
    );
    mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 3000, changeFeeCents: 0 });
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ bookingModificationId: "mod_123", captureIntentId: "pi_card_edit" }),
    );
  });

  it("replays a change invoice that names no late charge inline, as before", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "FAILED",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel: "BookingModification",
        localId: "mod_123",
        requestPayload: {
          queueType: "SUPPLEMENTARY_INVOICE",
          bookingId: "book_123",
          priceDiffCents: 3000,
          changeFeeCents: 0,
          bookingModificationId: "mod_123",
          recordPayment: true,
        },
      })
    );
    mocks.findUniqueBookingModification.mockResolvedValue({ bookingId: "book_123", priceDiffCents: 3000, changeFeeCents: 0 });
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroSupplementaryInvoice).toHaveBeenCalledTimes(1);
  });

  // #3635 composition (`INV-INT-025`): a kept late-capture invoice an officer
  // recorded by hand in Xero is never re-run - refused on read, and a resolve
  // landing between the read and the requeue makes the claim lose.
  it("never re-runs a kept late-capture invoice resolved in Xero", async () => {
    const queued = {
      queueType: "KEPT_LATE_CAPTURE_INVOICE",
      bookingId: "booking_1",
      manualRefundTaskId: "task_kept",
      paymentIntentId: "pi_kept",
      capturedCents: 24000,
      capturedOn: "2026-06-10",
    };
    const kept = makeOperation({
      localModel: "ManualRefundTask",
      localId: "task_kept",
      queueType: "KEPT_LATE_CAPTURE_INVOICE",
      requestPayload: { ...queued, invoices: [{ type: "ACCREC" }] },
    });
    const resolved = { ...kept, manuallyResolvedAt: RESOLVED_AT };
    expect(getXeroOperationRetryMeta(resolved)).toEqual({
      supported: false,
      reason: RESOLVED_IN_XERO_RETRY_REASON,
    });
    mocks.findUniqueOperation.mockResolvedValue(resolved);
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(
      XeroOperationResolvedInXeroError
    );
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();

    mocks.findUniqueOperation
      .mockReset()
      .mockResolvedValueOnce(kept)
      // #5228: the requeue's own read, before the resolve lands.
      .mockResolvedValueOnce(kept)
      .mockResolvedValueOnce({ ...resolved });
    mocks.updateManyOperation.mockImplementation(async (args: { where: { AND: Array<Record<string, unknown>> } }) => ({
      count: args.where.AND[0]!.manuallyResolvedAt === null ? 0 : 1,
    }));
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(
      XeroOperationResolvedInXeroError
    );
  });

  // #3642: the combined group invoice's rows go back to the outbox; a failed
  // abandon VOID used to be terminal, with no Retry and no alert.
  it("returns a failed group settlement VOID to the outbox with its queued payload", async () => {
    const payload = {
      queueType: "GROUP_SETTLEMENT_INVOICE_VOID",
      settlementId: "settle_1",
      xeroInvoiceId: "inv_1",
    };
    const operation = makeOperation({
      operationType: "UPDATE",
      localModel: "GroupBookingSettlement",
      localId: "settle_1",
      queueType: "GROUP_SETTLEMENT_INVOICE_VOID",
      requestPayload: payload,
    });
    expect(getXeroOperationRetryMeta(operation)).toEqual({ supported: true, reason: null });
    mocks.findUniqueOperation.mockResolvedValue(operation);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued the group settlement invoice operation for retry.",
    });
    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      where: requeuedWhere({ status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
      data: expect.objectContaining({ status: "PENDING", requestPayload: payload }),
    });
  });

  // #3994 review F1: the shared requeue refuses every outbox-run kind the same way.
  it("refuses to requeue a group settlement invoice whose sibling was resolved in Xero after it was queued", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        localModel: "GroupBookingSettlement",
        localId: "settle_1",
        queueType: "GROUP_SETTLEMENT_INVOICE",
        correlationKey: "group-settlement:settle_1:invoice:v1",
        createdAt: new Date("2026-06-01T00:00:00.000Z"),
      })
    );
    mocks.findFirstOperation.mockResolvedValue({
      id: "op_resolved_sibling",
      manuallyResolvedAt: new Date("2026-06-10T00:00:00.000Z"),
    });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("mark this operation resolved too"),
    });
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
  });

  it("rebuilds a failed group settlement CREATE's queued payload, which its worker overwrote", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        localModel: "GroupBookingSettlement",
        localId: "settle_1",
        queueType: "GROUP_SETTLEMENT_INVOICE",
        requestPayload: { invoices: [{ type: "ACCREC" }] },
      })
    );
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });

    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      where: requeuedWhere({ status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
      data: expect.objectContaining({
        status: "PENDING",
        requestPayload: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: "settle_1" },
      }),
    });
  });

  it("refuses to retry a group settlement operation that is not FAILED, or was already requeued", async () => {
    const running = makeOperation({
      status: "PARTIAL",
      localModel: "GroupBookingSettlement",
      localId: "settle_1",
      queueType: "GROUP_SETTLEMENT_INVOICE",
    });
    expect(getXeroOperationRetryMeta(running).supported).toBe(false);

    mocks.findUniqueOperation.mockResolvedValue({ ...running, status: "FAILED" });
    mocks.updateManyOperation.mockResolvedValue({ count: 0 });
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("answers 409, not a uniqueness 500, when the organiser already queued the same attempt again (#3642 D6)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        localModel: "GroupBookingSettlement",
        localId: "settle_1",
        queueType: "GROUP_SETTLEMENT_INVOICE",
      })
    );
    mocks.updateManyOperation.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
    );

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      status: 409,
    });
  });

  // #3971: every subscription invoice failed on a redacted charge id and this
  // screen said "not supported by the current replay helper", so the officer
  // could only mark it non-replayable or resolved.
  describe("membership subscription invoice retry (#3971)", () => {
    const LEGACY_STORED_PAYLOAD = {
      queueType: "MEMBERSHIP_SUBSCRIPTION_INVOICE",
      chargeId: "[REDACTED]",
    };
    const failedSubscriptionInvoice = (overrides: Record<string, unknown> = {}) =>
      makeOperation({
        localModel: "MembershipSubscriptionCharge",
        localId: "charge_1",
        queueType: "MEMBERSHIP_SUBSCRIPTION_INVOICE",
        requestPayload: LEGACY_STORED_PAYLOAD,
        ...overrides,
      });
    const unInvoicedCharge = {
      status: "QUEUED",
      billingBasis: "INVOICE",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
    };

    it("offers Retry on a failed row stored with the blanked chargeId", () => {
      expect(getXeroOperationRetryMeta(failedSubscriptionInvoice())).toEqual({
        supported: true,
        reason: null,
      });
      // The queue-type column alone is enough, and the payload alone is enough.
      expect(
        getXeroOperationRetryMeta(failedSubscriptionInvoice({ requestPayload: null })).supported,
      ).toBe(true);
      expect(
        getXeroOperationRetryMeta(failedSubscriptionInvoice({ queueType: undefined })).supported,
      ).toBe(true);
    });

    it("offers no Retry for a row not anchored on a charge, or not FAILED", () => {
      expect(
        getXeroOperationRetryMeta(failedSubscriptionInvoice({ localId: null })),
      ).toEqual({
        supported: false,
        reason: "This invoice retry path is not supported by the current replay helper.",
      });
      expect(getXeroOperationRetryMeta(failedSubscriptionInvoice({ status: "SUCCEEDED" })).supported).toBe(false);
    });

    it("returns the row to the outbox keyed by its localId, under the same row and correlation key", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedSubscriptionInvoice());
      mocks.findUniqueSubscriptionCharge.mockResolvedValue(unInvoicedCharge);
      mocks.updateManyOperation.mockResolvedValue({ count: 1 });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Queued the membership subscription invoice for retry.",
      });
      expect(mocks.findUniqueSubscriptionCharge).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "charge_1" } }),
      );
      expect(mocks.updateManyOperation).toHaveBeenCalledTimes(1);
      expect(mocks.updateManyOperation).toHaveBeenCalledWith({
        where: requeuedWhere({ status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE }),
        data: expect.objectContaining({
          status: "PENDING",
          // The blanked id is dropped, not carried back into the queue.
          requestPayload: { queueType: "MEMBERSHIP_SUBSCRIPTION_INVOICE" },
        }),
      });
      // Nothing runs inline: the outbox claim is the one execution authority.
      expect(mocks.createXeroInvoiceForBooking).not.toHaveBeenCalled();
      expect(mocks.createXeroEntranceFeeInvoice).not.toHaveBeenCalled();
    });

    // #4986 (INV-INT-040): the outbox worker skips every task while the module
    // is off, so a retry then would sit PENDING and go out unchecked later.
    it("refuses with Xero off, before reading the charge or writing the row (#4986)", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedSubscriptionInvoice());
      mocks.findUniqueSubscriptionCharge.mockResolvedValue(unInvoicedCharge);
      setXeroInvoicingEnabled(false);
      try {
        await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
          status: 409,
          message: SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE,
        });
      } finally {
        setXeroInvoicingEnabled(true);
      }
      expect(mocks.findUniqueSubscriptionCharge).not.toHaveBeenCalled();
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    });

    it("refuses a charge that already has a Xero invoice, so this screen never raises a second", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedSubscriptionInvoice());
      mocks.findUniqueSubscriptionCharge.mockResolvedValue({
        ...unInvoicedCharge,
        status: "EMAILED",
        xeroInvoiceId: "inv_1",
        xeroInvoiceNumber: "INV-0042",
      });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("already has Xero invoice INV-0042"),
      });
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    });

    it("refuses a charge that no longer needs an invoice, and a charge that is gone", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedSubscriptionInvoice());
      for (const charge of [
        { ...unInvoicedCharge, status: "VOIDED" },
        { ...unInvoicedCharge, status: "NOT_REQUIRED" },
        { ...unInvoicedCharge, billingBasis: "NO_INVOICE" },
      ]) {
        mocks.findUniqueSubscriptionCharge.mockResolvedValue(charge);
        await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
          status: 409,
        });
      }
      mocks.findUniqueSubscriptionCharge.mockResolvedValue(null);
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
        status: 404,
      });
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    });

    // #3994 review F1: the outbox cancels a copy whose sibling an officer
    // resolved after it was queued, so the retry refuses up front instead of
    // reporting a queued retry that never runs.
    it("refuses, before any write, when a sibling for the same charge was resolved in Xero after this row was queued", async () => {
      const queuedAt = new Date("2026-06-01T00:00:00.000Z");
      mocks.findUniqueOperation.mockResolvedValue(
        failedSubscriptionInvoice({ correlationKey: "membership-charge:charge_1:invoice-and-email:v1", createdAt: queuedAt }),
      );
      mocks.findUniqueSubscriptionCharge.mockResolvedValue(unInvoicedCharge);
      mocks.findFirstOperation.mockResolvedValue({
        id: "op_resolved_sibling",
        manuallyResolvedAt: new Date("2026-06-10T00:00:00.000Z"),
      });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/op_resolved_sibling[\s\S]*Retry on the charge in Subscription billing/),
      });
      expect(mocks.findFirstOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: { not: "op_123" },
            correlationKey: { in: ["membership-charge:charge_1:invoice-and-email:v1"] },
            manuallyResolvedAt: { gt: queuedAt },
          }),
        }),
      );
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    });

    it("answers 409 while another attempt for the same charge is live (the active-correlation-key index)", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedSubscriptionInvoice());
      mocks.findUniqueSubscriptionCharge.mockResolvedValue(unInvoicedCharge);
      mocks.updateManyOperation.mockRejectedValue(
        Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
      );

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
        status: 409,
      });
    });
  });

  it("atomically queues applied-credit allocation for sole outbox execution", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "Payment",
        localId: "pay_123",
        requestPayload: {
          queueType: XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
          bookingId: "b1",
        },
      })
    );

    await expect(
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })
    ).resolves.toEqual({ message: "Queued applied-credit allocation retry." });

    expect(mocks.updateManyOperation).toHaveBeenCalledWith({
      // No resolved guard: applied-credit rows are retry-only (#3635 N2).
      where: requeuedWhere({ status: { in: ["FAILED", "PARTIAL"] } }),
      data: {
        status: "PENDING",
        startedAt: null,
        completedAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
    expect(mocks.allocateAppliedCreditForBooking).not.toHaveBeenCalled();
    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
  });

  // #5228: a Retry never puts a row on PENDING with a request the outbox cannot
  // claim - there it would be skipped on every pass, silently. It refuses and
  // leaves the row FAILED, where an officer still sees it.
  it("MUTATION (#5228): refuses to queue an applied-credit row whose stored request names no queue type, and leaves it as it is", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "Payment",
        localId: "pay_123",
        queueType: XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
        requestPayload: { allocations: [{ invoice: { invoiceID: "inv_1" }, amount: 20 }] },
      })
    );

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("not queued again"),
    });
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    expect(mocks.allocateAppliedCreditForBooking).not.toHaveBeenCalled();
  });

  it("never executes a failed applied-credit child inline after its parent can race deallocation", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "MemberCreditNoteAllocation",
        localId: "slice_1",
        requestPayload: {
          creditNoteId: "cn_1",
          invoiceId: "inv_1",
          amountCents: 2500,
          appliedCreditContext: {
            parentOperationId: "parent_op_1",
            bookingId: "booking_1",
            paymentId: "payment_1",
          },
        },
      }),
    );

    await expect(
      Promise.all([
        retryXeroSyncOperation("child_op_1", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" }),
        retryXeroSyncOperation("child_op_1", CLUB_FORMAT_TEST, { createdByMemberId: "admin_2" }),
      ]),
    ).rejects.toThrow("Retry the serialized parent applied-credit operation parent_op_1");
    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
  });

  it.each([
    ["existing-note", "MemberCreditNoteAllocation", "slice_legacy_1"],
    ["minted remainder", "Payment", "payment_legacy_1"],
  ])(
    "never executes a contextless legacy %s child inline",
    async (_label, localModel, localId) => {
      mocks.findUniqueOperation.mockResolvedValue(
        makeOperation({
          entityType: "ALLOCATION",
          operationType: "ALLOCATE",
          localModel,
          localId,
          requestPayload: {
            creditNoteId: "cn_legacy_1",
            invoiceId: "inv_legacy_1",
            amountCents: 2500,
          },
        }),
      );

      await expect(
        retryXeroSyncOperation("legacy_child_1", CLUB_FORMAT_TEST, {
          createdByMemberId: "admin_1",
        }),
      ).rejects.toThrow(
        "This legacy applied-credit child allocation must be retried through its serialized parent workflow.",
      );
      expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
      expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    },
  );

  it("still executes an unrelated queue-shaped Payment allocation retry", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        entityType: "ALLOCATION",
        operationType: "ALLOCATE",
        localModel: "Payment",
        localId: "payment_repair_1",
        requestPayload: {
          queueType: XERO_OUTBOX_CREDIT_NOTE_ALLOCATION_TYPE,
          creditNoteId: "cn_repair_1",
          invoiceId: "inv_repair_1",
          amountCents: 1200,
          role: "CREDIT_NOTE_ALLOCATION",
        },
      }),
    );

    await expect(
      retryXeroSyncOperation("repair_allocation_1", CLUB_FORMAT_TEST, {
        createdByMemberId: "admin_1",
      }),
    ).resolves.toEqual({ message: "Retried Xero credit note allocation." });
    expect(mocks.allocateCreditNoteToInvoice).toHaveBeenCalledWith(
      "cn_repair_1",
      "inv_repair_1",
      1200,
      {
        localModel: "Payment",
        localId: "payment_repair_1",
        createdByMemberId: "admin_1",
        lookFirst: true,
      },
    );
  });
  it("queues checkpointed applied-credit deallocation without an inline provider call", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({
      entityType: "ALLOCATION",
      operationType: "UPDATE",
      localModel: "Payment",
      localId: "pay_123",
      requestPayload: {
        queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
        bookingId: "b1",
        checkpoint: { allocationIds: ["alloc-1"] },
      },
    }));
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued applied-credit deallocation retry.",
    });
    expect(mocks.deallocateExcessAppliedCreditForBooking).not.toHaveBeenCalled();
  });

  it("lets only one of two simultaneous applied-credit retries win the CAS", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({
      entityType: "ALLOCATION",
      operationType: "UPDATE",
      localModel: "Payment",
      localId: "pay_123",
      requestPayload: {
        queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
        bookingId: "b1",
        checkpoint: { allocationIds: ["alloc-1"] },
      },
    }));
    mocks.updateManyOperation
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    const results = await Promise.allSettled([
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST),
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(mocks.deallocateExcessAppliedCreditForBooking).not.toHaveBeenCalled();
  });

  it("accepts PARTIAL applied-credit operations for outbox requeue", async () => {
    mocks.findUniqueOperation.mockResolvedValue(makeOperation({
      status: "PARTIAL",
      entityType: "ALLOCATION",
      operationType: "UPDATE",
      localModel: "Payment",
      localId: "pay_123",
      requestPayload: {
        queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
        bookingId: "b1",
      },
    }));
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued applied-credit deallocation retry.",
    });
  });

  it("throws a typed retry error for unsupported operations", async () => {
    mocks.findUniqueOperation.mockResolvedValue(
      makeOperation({
        status: "PARTIAL",
      })
    );

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      name: "XeroOperationRetryError",
      status: 400,
    } satisfies Partial<XeroOperationRetryError>);
  });
});

// #4256: the PARTIAL repairs claim their row first, PARTIAL -> RUNNING, like
// every other retry that writes the original. A resolve, a mark or a second
// retry landing after the read makes the claim lose: nothing written, no Xero.
describe("PARTIAL repairs claim the original before they write or call Xero (#4256)", () => {
  const partialInvoice = (totalDollars: number, send: Partial<XeroInvoiceSendOutcome> = {}, extra: Record<string, unknown> = {}) =>
    makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      xeroObjectNumber: "INV-0042",
      responsePayload: storedInvoicePayload(
        { invoice: { invoices: [{ total: totalDollars }] }, paymentError: { message: "Xero 503" }, ...extra },
        send,
      ),
    });
  const partialRefundNote = () =>
    makeOperation({
      status: "PARTIAL",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      xeroObjectId: "cn_123",
      requestPayload: { allocation: { invoiceId: "inv_123", amount: 12.34 } },
      responsePayload: {},
    });
  // #4259: a booking edit's note whose allocation failed after Xero raised it.
  const partialModificationNote = () =>
    makeOperation({
      status: "PARTIAL",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "BookingModification",
      localId: "mod_123",
      xeroObjectId: "cn_mod",
      xeroObjectNumber: "CN-0099",
      requestPayload: { invoiceId: "inv_123", refundAmountCents: 2500 },
      responsePayload: { creditNote: { creditNotes: [{ creditNoteID: "cn_mod" }] }, allocationError: { message: "Xero 503" } },
    });
  const branches = [
    ["the invoice payment repair", () => partialInvoice(45.67)],
    ["the zero-cash invoice repair", () => partialInvoice(0)],
    ["the refund-note repair", partialRefundNote],
    ["the modification credit-note repair", partialModificationNote],
  ] as const;
  const noSideEffect = () => {
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.finishRefundCreditNoteSettlement).not.toHaveBeenCalled();
    expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.updatePayment).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirstOperation.mockResolvedValue(null);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
    mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE" });
    mocks.createXeroPaymentForInvoice.mockResolvedValue("xpay_1");
    mocks.finishRefundCreditNoteSettlement.mockResolvedValue({ refundPaymentErr: null });
    mocks.completeXeroSyncOperation.mockResolvedValue({ id: "op_123" });
    mocks.findFirstXeroObjectLink.mockResolvedValue(null);
    mocks.findManyXeroObjectLink.mockResolvedValue([]);
  });

  it.each(branches)("MUTATION: %s claims PARTIAL only, unresolved and replayable, before anything else", async (_label, row) => {
    mocks.findUniqueOperation.mockResolvedValue(row());
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" });

    expect(mocks.updateManyOperation.mock.calls[0][0]).toEqual({
      where: { id: "op_123", status: "PARTIAL", manuallyResolvedAt: null, replayable: true },
      // #4256 review F1: the marker a stale reset reads to return a dead repair to PARTIAL.
      data: { status: "RUNNING", startedAt: expect.any(Date), lastErrorCode: XERO_PARTIAL_REPAIR_RUNNING_CODE },
    });
    const claimOrder = mocks.updateManyOperation.mock.invocationCallOrder[0];
    for (const sideEffect of [
      mocks.createXeroPaymentForInvoice,
      mocks.finishRefundCreditNoteSettlement,
      mocks.allocateCreditNoteToInvoice,
      mocks.completeXeroSyncOperation,
      mocks.updatePayment,
    ]) {
      for (const order of sideEffect.mock.invocationCallOrder) expect(claimOrder).toBeLessThan(order);
    }
  });

  it.each(branches)("MUTATION: a resolve landing before %s claims makes it write nothing and call Xero for nothing", async (_label, row) => {
    // The read saw the row unresolved; the re-read after the lost claim sees the mark.
    mocks.findUniqueOperation
      .mockResolvedValueOnce(row())
      .mockResolvedValueOnce({ manuallyResolvedAt: RESOLVED_AT, requestPayload: null });
    mocks.updateManyOperation.mockImplementation(async (args: { where: Record<string, unknown> }) => ({
      count: args.where.manuallyResolvedAt === null ? 0 : 1,
    }));

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(
      XeroOperationResolvedInXeroError,
    );
    noSideEffect();
  });

  it.each(branches)("MUTATION: a mark non-replayable landing before %s claims makes it write nothing", async (_label, row) => {
    mocks.findUniqueOperation
      .mockResolvedValueOnce(row())
      .mockResolvedValueOnce({ manuallyResolvedAt: null, requestPayload: null, replayable: false });
    mocks.updateManyOperation.mockImplementation(async (args: { where: Record<string, unknown> }) => ({
      count: args.where.replayable === true ? 0 : 1,
    }));

    const refusal = retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    // Its own class, so the queued-retry drain skips its row (review, permissions F1).
    await expect(refusal).rejects.toBeInstanceOf(XeroOperationNotReplayableError);
    await expect(refusal).rejects.toMatchObject({
      status: 409,
      message: "This operation is not marked replayable.",
    });
    noSideEffect();
  });

  it.each(branches)("MUTATION: %s loses to a write that took the row out of PARTIAL (Mark failed, a requeue)", async (_label, row) => {
    mocks.findUniqueOperation
      .mockResolvedValueOnce(row())
      .mockResolvedValueOnce({ manuallyResolvedAt: null, requestPayload: null });
    // The row is no longer PARTIAL: only a PARTIAL-only claim misses it.
    mocks.updateManyOperation.mockImplementation(async (args: { where: { status?: unknown } }) => ({
      count: args.where.status === "PARTIAL" ? 0 : 1,
    }));

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("already claimed"),
    });
    noSideEffect();
  });

  it.each(branches)("MUTATION: two retries racing on %s run its side effect once", async (_label, row) => {
    mocks.findUniqueOperation.mockImplementation(async () => ({ ...row(), manuallyResolvedAt: null }));
    let status = "PARTIAL";
    mocks.updateManyOperation.mockImplementation(async (args: { where: { status?: unknown }; data: { status?: string } }) => {
      const matches =
        args.where.status === status ||
        (typeof args.where.status === "object" &&
          (args.where.status as { in?: string[] } | null)?.in?.includes(status));
      if (!matches) return { count: 0 };
      if (args.data.status) status = args.data.status;
      return { count: 1 };
    });

    const results = await Promise.allSettled([
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST),
      retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    // #4259: the loser lost the claim, not some other read.
    expect(results.find((r): r is PromiseRejectedResult => r.status === "rejected")?.reason).toMatchObject({
      status: 409,
      message: expect.stringContaining("already claimed"),
    });
    // One run's worth: at most one payment write, one settle, one allocation, one completion.
    for (const sideEffect of [
      mocks.createXeroPaymentForInvoice,
      mocks.finishRefundCreditNoteSettlement,
      mocks.allocateCreditNoteToInvoice,
      mocks.completeXeroSyncOperation,
    ]) {
      expect(sideEffect.mock.calls.length).toBeLessThanOrEqual(1);
    }
  });

  it("closes the repaired invoice row SUCCEEDED with the payment, keeping its invoice number", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(expect.objectContaining({ id: "op_123" }), {
      status: "SUCCEEDED",
      responsePayload: expect.objectContaining({
        invoice: { invoices: [{ total: 45.67 }] },
        payment: { paymentID: "xpay_1", amount: 45.67 },
        paymentError: null,
      }),
      xeroObjectType: "INVOICE",
      xeroObjectId: "inv_123",
      xeroObjectNumber: "INV-0042",
    }, { retryClaim: true, alert: false });
  });

  /** A card invoice row stored before #5420: the writer's old keys, each `invoiceEmail...` value redacted. */
  const cardInvoiceStoredBefore5420 = (paymentLeg: Record<string, unknown>, lastErrorMessage: string | null = null) =>
    makeOperation({
      status: "PARTIAL",
      xeroObjectId: "inv_123",
      xeroObjectNumber: "INV-0042",
      lastErrorMessage,
      responsePayload: sanitizeForJson({
        invoice: { invoices: [{ total: 45.67 }] },
        paymentSkipped: false,
        ...paymentLeg,
        invoiceEmail: null,
        invoiceEmailError: null,
        invoiceEmailFailureCause: null,
        invoiceEmailSkipped: true,
        invoiceEmailWithheldByNoEmails: false,
        invoiceEmailWithheldByCreationChoice: false,
        invoiceEmailWithheldForEnvironment: false,
      }),
    });

  it("MUTATION: a card invoice stored before #5420 closes SUCCEEDED once repaired, with no email message (#5420)", async () => {
    // Its redacted email keys used to read as "the email failed", so the repair
    // left it PARTIAL for an email a card invoice is never due.
    mocks.findUniqueOperation.mockResolvedValue(cardInvoiceStoredBefore5420({ payment: null, paymentError: new Error("Xero 503") }));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
    const completion = mocks.completeXeroSyncOperation.mock.calls[0][1];
    expect(completion).toMatchObject({ status: "SUCCEEDED", responsePayload: { paymentError: null } });
    expect(completion).not.toHaveProperty("lastErrorMessage");
  });

  it("a card invoice the repair left PARTIAL before #5420, its payment recorded, is offered Retry and closes without paying again (#5420)", async () => {
    const leftPartial = cardInvoiceStoredBefore5420(
      { payment: { paymentID: "xpay_earlier", amount: 45.67 }, paymentError: null },
      PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE,
    );
    mocks.findUniqueOperation.mockResolvedValue(leftPartial);
    mocks.findManyXeroObjectLink.mockResolvedValue([
      { xeroObjectId: "xpay_earlier", xeroObjectType: "PAYMENT", role: "INVOICE_PAYMENT", metadata: { invoiceId: "inv_123", amountCents: 4567 } },
    ]);

    expect(getXeroOperationRetryMeta(leftPartial).supported).toBe(true);
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation.mock.calls[0][1]).toMatchObject({ status: "SUCCEEDED" });
    expect(mocks.completeXeroSyncOperation.mock.calls[0][1]).not.toHaveProperty("lastErrorMessage");
  });

  it("leaves it PARTIAL while its invoice email fault remains, which the repair does not send", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67, { error: "SES refused" }));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({
        status: "PARTIAL",
        responsePayload: expect.objectContaining({ paymentError: null, invoiceSendError: "SES refused" }),
        // #4256 review: the stale payment fault's message is replaced.
        lastErrorMessage: PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE,
      }),
      { retryClaim: true, alert: false },
    );
  });

  it("MUTATION: a failed payment write gives the row back PARTIAL with its payload, guarded on this claim", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    const refusal = new Error("Xero 503 again");
    mocks.createXeroPaymentForInvoice.mockRejectedValue(refusal);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBe(refusal);

    const claim = mocks.updateManyOperation.mock.calls[0][0];
    expect(mocks.updateManyOperation.mock.calls[1][0]).toEqual({
      where: { id: "op_123", status: "RUNNING", startedAt: claim.data.startedAt },
      data: {
        status: "PARTIAL",
        lastErrorCode: null,
        lastErrorMessage: "Xero 503 again",
        completedAt: expect.any(Date),
      },
    });
    // Not FAILED, which would replace the payload the repair reads.
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
    expect(retryAbandonedItsClaim(refusal)).toBe(false);
  });

  it("a refund-note leg that completed the row itself before throwing is not overwritten", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialRefundNote());
    mocks.finishRefundCreditNoteSettlement.mockResolvedValueOnce({ refundPaymentErr: new Error("Xero 503") });
    // The shared leg already wrote PARTIAL, so the claim's give-back matches nothing.
    mocks.updateManyOperation.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toThrow("Xero 503");
    expect(mocks.updateManyOperation.mock.calls[1][0].where).toMatchObject({ status: "RUNNING" });
    expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
  });

  it("refuses a row read as not replayable with its own error, before any claim", async () => {
    mocks.findUniqueOperation.mockResolvedValue({ ...partialInvoice(45.67), replayable: false });
    const refusal = retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    await expect(refusal).rejects.toBeInstanceOf(XeroOperationNotReplayableError);
    await expect(refusal).rejects.toMatchObject({ status: 400 });
    expect(mocks.updateManyOperation).not.toHaveBeenCalled();
    noSideEffect();
  });

  it("sends Xero the stored cash, and completes onto its own claim with no repeated-failure alert", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 4567, invoiceId: "inv_123", idempotencyKey: "payment:pay_123:invoice-payment:v1" }),
    );
    const claimedAt = mocks.updateManyOperation.mock.calls[0][0].data.startedAt;
    expect(mocks.completeXeroSyncOperation.mock.calls[0][0]).toEqual({ id: "op_123", startedAt: claimedAt });
    expect(mocks.completeXeroSyncOperation.mock.calls[0][2]).toEqual({ retryClaim: true, alert: false });
  });

  it("a zero-cash repair with an email fault stays PARTIAL, records no payment and says the email is what is left", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(0, { error: "SES refused" }));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({
        status: "PARTIAL",
        responsePayload: expect.objectContaining({ payment: null, paymentError: null, paymentSkipped: true }),
        lastErrorMessage: PARTIAL_REPAIR_EMAIL_STILL_FAILED_MESSAGE,
      }),
      { retryClaim: true, alert: false },
    );
  });

  it("a give-back records the Xero status code of the error that stopped the repair", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    const refusal = Object.assign(new Error("Service Unavailable"), { response: { statusCode: 503 } });
    mocks.createXeroPaymentForInvoice.mockRejectedValue(refusal);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBe(refusal);
    expect(mocks.updateManyOperation.mock.calls[1][0].data).toMatchObject({
      status: "PARTIAL",
      lastErrorCode: "503",
      lastErrorMessage: "Service Unavailable",
    });
  });

  it.each([
    ["AUTHORISED", 0],
    ["DELETED", 1],
  ])("MUTATION: ALP-1300: the booking's own payment on the invoice in Xero, %s, is paid again %i times", async (status, sends) => {
    const { readXeroInvoice } = await import("@/lib/xero-invoice-balance");
    vi.mocked(readXeroInvoice).mockResolvedValueOnce({ invoiceID: "inv_123", payments: [{ paymentID: "xpay_there", reference: "Stripe payment", amount: 45.67, status }] } as never);
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledTimes(sends);
  });

  it("MUTATION: ALP-1300: a payment with no reference is not ours because an earlier send stored none", async () => {
    const { readXeroInvoice } = await import("@/lib/xero-invoice-balance");
    vi.mocked(readXeroInvoice).mockResolvedValueOnce({ invoiceID: "inv_123", payments: [{ paymentID: "xpay_bank", amount: 45.67, status: "AUTHORISED" }] } as never);
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyOperation.mockResolvedValueOnce([{ status: "FAILED", xeroObjectId: null, requestPayload: null }]);
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    // Known by its amount alone (ALP-1312): none is sent, and finance is asked.
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.createOperation.mock.calls.map(([call]) => call.data.lastErrorCode)).toEqual(["PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT"]);
  });

  // Xero can answer a blank reference as null, which is also how a stored send with none is read: the two must not match.
  it("MUTATION: ALP-1300: a null reference in Xero beside an earlier send that stored none does not make it ours", async () => {
    const { readXeroInvoice } = await import("@/lib/xero-invoice-balance");
    vi.mocked(readXeroInvoice).mockResolvedValueOnce({ invoiceID: "inv_123", payments: [{ paymentID: "xpay_bank", reference: null, amount: 45.67, status: "AUTHORISED" }] } as never);
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyOperation.mockResolvedValueOnce([{ status: "FAILED", xeroObjectId: null, requestPayload: { payments: [{ amount: 45.67 }] } }]);
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    // Known by its amount alone (ALP-1312): none is sent, and finance is asked.
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.createOperation.mock.calls.map(([call]) => call.data.lastErrorCode)).toEqual(["PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT"]);
  });

  it("MUTATION: ALP-1300: a link whose payment is no longer on the invoice in Xero does not close the row: it is paid", async () => {
    const { readXeroInvoice } = await import("@/lib/xero-invoice-balance");
    vi.mocked(readXeroInvoice).mockResolvedValueOnce({ invoiceID: "inv_123", payments: [] } as never);
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyXeroObjectLink.mockResolvedValue([{ xeroObjectId: "xpay_deleted_since", xeroObjectType: "PAYMENT", role: "INVOICE_PAYMENT", metadata: { invoiceId: "inv_123", amountCents: 4567 } }]);
    await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an extra invoice's payment repair", () => ({ ...partialInvoice(45.67), localModel: "BookingModification", localId: "mod_123" }), mocks.createXeroPaymentForInvoice],
    ["the refund-note repair", partialRefundNote, mocks.finishRefundCreditNoteSettlement],
    ["the modification credit-note repair", partialModificationNote, mocks.allocateCreditNoteToInvoice],
  ])("MUTATION: ALP-1300: a write that may be in Xero stays unanswered when %s is refused", async (_label, row, send) => {
    for (const lastErrorCode of ["XERO_WRITE_UNANSWERED", "ORPHANED_STALE_RUNNING"]) {
      mocks.updateManyOperation.mockClear();
      mocks.findUniqueOperation.mockResolvedValue({ ...row(), lastErrorCode });
      send.mockRejectedValueOnce(Object.assign(new Error("Before the lock date"), { response: { statusCode: 400 } }));
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toThrow("Before the lock date");
      expect(mocks.updateManyOperation.mock.calls[1][0].data).toMatchObject({ status: "PARTIAL", lastErrorCode: "XERO_WRITE_UNANSWERED", lastErrorMessage: expect.stringMatching(/timed out.*Before the lock date/) });
    }
  });

  it.each([
    ["the payment repair", 45.67, PARTIAL_REPAIR_CLAIM_LOST_MESSAGE],
    ["the zero-cash repair", 0, "This operation was reset while the repair ran, so it was not closed. Retry it once to close it."],
  ])("MUTATION: %s whose completion lost its claim never reports it repaired", async (_label, total, message) => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(total));
    // An operator's Mark failed / Reset stale running took the claim back mid-run.
    mocks.completeXeroSyncOperation.mockResolvedValue(null);
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message });
  });

  const paymentLink = (metadata: Record<string, unknown>, xeroObjectId = "xpay_earlier") => ({
    xeroObjectId,
    xeroObjectType: "PAYMENT",
    role: "INVOICE_PAYMENT",
    metadata,
  });

  it.each([
    ["the repair's or the create's own link (amountCents)", { invoiceId: "inv_123", amountCents: 4567 }],
    ["the inbound sync's link (amountCents, #5749)", { invoiceId: "inv_123", amountCents: 4567, status: "AUTHORISED" }],
    ["a link stored before #5749 (dollar amount)", { invoiceId: "inv_123", amount: 45.67, status: "AUTHORISED" }],
  ])("MUTATION: a payment already recorded for this invoice at this amount - %s - is never sent again; the row closes on it", async (_label, metadata) => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink(metadata)]);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: UNPROVEN_CARD_PAYMENT_CLOSED_MESSAGE,
    });
    // ALP-1312: known by its amount alone, so finance is asked, once, before the row closes.
    const asked = { entityType: "REVIEW", localModel: "Booking", localId: "book_123", lastErrorCode: "PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT", replayable: false, requestPayload: expect.objectContaining({ gapCents: 4567, xeroPaymentId: "xpay_earlier" }) };
    expect(mocks.createOperation.mock.calls.map(([call]) => call.data)).toEqual([expect.objectContaining(asked)]);
    expect(mocks.createOperation.mock.invocationCallOrder[0]).toBeLessThan(mocks.completeXeroSyncOperation.mock.invocationCallOrder[0]!);
    expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_123" }),
      expect.objectContaining({
        status: "SUCCEEDED",
        responsePayload: expect.objectContaining({ paymentError: null, payment: { paymentID: "xpay_earlier", amount: 45.67 } }),
      }),
      { retryClaim: true, alert: false },
    );
  });

  // Review C: the inbound sync links every payment Xero reports on the invoice.
  it.each([
    ["a DELETED payment", { invoiceId: "inv_123", amount: 45.67, status: "DELETED" }],
    ["a VOIDED payment", { invoiceId: "inv_123", amountCents: 4567, status: "VOIDED" }],
    ["a part payment of a different amount", { invoiceId: "inv_123", amount: 20, status: "AUTHORISED" }],
    ["a payment against another invoice", { invoiceId: "inv_other", amount: 45.67, status: "AUTHORISED" }],
    ["a link with no readable amount", { invoiceId: "inv_123", status: "AUTHORISED" }],
  ])("MUTATION: %s is not this repair's payment, so the repair still pays", async (_label, metadata) => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink(metadata)]);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Repaired Xero booking invoice payment recording.",
    });
    expect(mocks.createXeroPaymentForInvoice).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 4567 }));
    expect(mocks.completeXeroSyncOperation.mock.calls[0][1].responsePayload.payment).toEqual({ paymentID: "xpay_1", amount: 45.67 });
  });

  it("a closing-on-the-recorded-payment whose completion lost its claim says the payment is already recorded (review D)", async () => {
    mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
    mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink({ invoiceId: "inv_123", amountCents: 4567 })]);
    mocks.completeXeroSyncOperation.mockResolvedValue(null);

    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "The payment is already recorded in Xero; retry once to close this operation.",
    });
  });

  describe("#4525 (M13): the repaired payment's capture receipt", () => {
    const receipt = {
      bookingId: "book_123", paymentIntentId: "pi_123", paymentKey: "payment:pay_123:invoice-payment:v1",
      amountCents: 4567, invoiceId: "inv_123", reference: `${CLUB_NAME} invoice payment pay_123`,
    };

    beforeEach(() => {
      mocks.findFirstOperation.mockResolvedValue({ id: "outbound-payment-operation" });
    });

    it("records the payment it sent for the booking payment's capture, after the row closes", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message: "Repaired Xero booking invoice payment recording." });
      expect(captureReceipts.record).toHaveBeenCalledWith({ ...receipt, providerPaymentId: "xpay_1" });
      expect(captureReceipts.record.mock.invocationCallOrder[0]).toBeGreaterThan(mocks.completeXeroSyncOperation.mock.invocationCallOrder[0]!);
      expect(mocks.findFirstOperation).toHaveBeenCalledWith({
        where: { direction: "OUTBOUND", entityType: "PAYMENT", idempotencyKey: receipt.paymentKey, xeroObjectId: "xpay_1" },
        select: { id: true },
      });
    });

    it("records the payment an earlier run linked, and sends none", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink({ invoiceId: "inv_123", amountCents: 4567 })]);
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(captureReceipts.record).toHaveBeenCalledWith({ ...receipt, providerPaymentId: "xpay_earlier" });
    });

    it("closes on an inbound bank payment without attributing it to a Stripe capture", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink({ invoiceId: "inv_123", amountCents: 4567 })]);
      mocks.findFirstOperation.mockResolvedValue(null);
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
      expect(captureReceipts.record).not.toHaveBeenCalled();
    });

    it("recognises the original invoice sender's stored payment without a separate payment operation", async () => {
      mocks.findUniqueOperation.mockResolvedValue({ ...partialInvoice(45.67, {}, { payment: { paymentID: "xpay_earlier", amount: 45.67 } }) });
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      mocks.findManyXeroObjectLink.mockResolvedValue([paymentLink({ invoiceId: "inv_123", amountCents: 4567 })]);
      mocks.findFirstOperation.mockResolvedValue(null);
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(mocks.createXeroPaymentForInvoice).not.toHaveBeenCalled();
      expect(captureReceipts.record).toHaveBeenCalledWith({ ...receipt, providerPaymentId: "xpay_earlier" });
    });

    it("keeps a successful repair closed when receipt provenance cannot be read", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findFirstOperation.mockRejectedValue(new Error("receipt provenance unavailable"));
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message: "Repaired Xero booking invoice payment recording." });
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
      expect(captureReceipts.record).not.toHaveBeenCalled();
    });

    it("records nothing, and still closes the row, when no capture can be named", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: null });
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message: "Repaired Xero booking invoice payment recording." });
      expect(captureReceipts.record).not.toHaveBeenCalled();
    });

    // The split saved with the invoice's link (`intentsRecordedByPrimaryCash`) names the captures its cash covers.
    const cashSplitAtLink = (split: Record<string, unknown>) =>
      mocks.findFirstOperation.mockImplementation(async (args: { where: { entityType: string } }) => (args.where.entityType === "PAYMENT"
        ? { id: "outbound-payment-operation" }
        : { id: "create-operation", requestPayload: { primaryInvoiceBilledFee: {
          xeroInvoiceId: "inv_123", billedChangeFeeCents: 0, billedTotalCents: 4567, recordedChangeFeeCentsAtLink: 0, primaryInvoiceCashCents: 4567, ...split } } }));

    it("names the one capture the invoice's cash came from, not the intent the payment points at now", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      cashSplitAtLink({ paymentIntentIdsRecordedAtLink: [], partiallyRecordedCaptureAtLink: { paymentIntentId: "pi_first", cents: 4567 } });
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(captureReceipts.record).toHaveBeenCalledWith({ ...receipt, paymentIntentId: "pi_first", providerPaymentId: "xpay_1" });
    });

    it("records nothing, and still closes the row, when the invoice's cash came from several captures", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialInvoice(45.67));
      mocks.findUniquePayment.mockResolvedValue({ id: "pay_123", source: "STRIPE", bookingId: "book_123", stripePaymentIntentId: "pi_123" });
      cashSplitAtLink({ paymentIntentIdsRecordedAtLink: ["pi_first"], partiallyRecordedCaptureAtLink: { paymentIntentId: "pi_123", cents: 567 } });
      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message: "Repaired Xero booking invoice payment recording." });
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
      expect(captureReceipts.record).not.toHaveBeenCalled();
    });

    it("names a supplementary invoice's capture from its stored payload", async () => {
      mocks.findUniqueOperation.mockResolvedValue({
        ...partialInvoice(30), localModel: "BookingModification", localId: "mod_123", xeroObjectId: "inv_sup",
        requestPayload: { bookingId: "book_123", paymentIntentId: "pi_change" },
      });
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);
      expect(captureReceipts.record).toHaveBeenCalledWith(expect.objectContaining({
        bookingId: "book_123", paymentIntentId: "pi_change", paymentKey: "booking-mod:mod_123:supplementary-payment:3000:v1",
        amountCents: 3000, invoiceId: "inv_sup", providerPaymentId: "xpay_1",
      }));
    });
  });

  describe("the FAILED refund-note repair claims its row too (review F3)", () => {
    const failedRefundNote = () => ({ ...partialRefundNote(), status: "FAILED" });

    // #4356: its own marker, not the PARTIAL one, so a stale reset still gives
    // it back FAILED, and no other caller's late outcome lands on the claim.
    it("MUTATION: claims FAILED only before it settles, with its own repair marker, and completes onto the claim", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedRefundNote());
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

      const claim = mocks.updateManyOperation.mock.calls[0][0];
      expect(claim).toEqual({
        where: { id: "op_123", status: "FAILED", manuallyResolvedAt: null, replayable: true },
        data: { status: "RUNNING", startedAt: expect.any(Date), lastErrorCode: XERO_REFUND_NOTE_REPAIR_RUNNING_CODE },
      });
      expect(mocks.updateManyOperation.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.finishRefundCreditNoteSettlement.mock.invocationCallOrder[0],
      );
      expect(mocks.finishRefundCreditNoteSettlement).toHaveBeenCalledWith(
        expect.objectContaining({ operation: { id: "op_123", startedAt: claim.data.startedAt }, retryClaim: true }),
      );
    });

    it.each(["FAILED", "PARTIAL"])("reports claim lost when a %s note's recorded-payment completion returns null", async (status) => {
      mocks.findUniqueOperation.mockResolvedValue({
        ...failedRefundNote(), status, responsePayload: { refundPaymentSkipped: true },
      });
      mocks.completeXeroSyncOperation.mockResolvedValueOnce(null);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: PARTIAL_REPAIR_CLAIM_LOST_MESSAGE,
      });
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
      expect(mocks.finishRefundCreditNoteSettlement).not.toHaveBeenCalled();
    });

    // #4356: a row another caller completed PARTIAL after the read is not this repair's to take.
    it("MUTATION: a row that went PARTIAL after its read is already claimed, and it settles nothing", async () => {
      mocks.findUniqueOperation
        .mockResolvedValueOnce(failedRefundNote())
        .mockResolvedValueOnce({ manuallyResolvedAt: null, requestPayload: null });
      // The row now reads PARTIAL: only a claim that still matches PARTIAL takes it.
      mocks.updateManyOperation.mockImplementation(async (args: { where: { status?: unknown } }) => ({
        count: args.where.status === "FAILED" ? 0 : 1,
      }));

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("already claimed"),
      });
      noSideEffect();
    });

    it("MUTATION: a resolve landing before its claim makes it settle nothing", async () => {
      mocks.findUniqueOperation
        .mockResolvedValueOnce(failedRefundNote())
        .mockResolvedValueOnce({ manuallyResolvedAt: RESOLVED_AT, requestPayload: null });
      mocks.updateManyOperation.mockResolvedValue({ count: 0 });

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBeInstanceOf(
        XeroOperationResolvedInXeroError,
      );
      noSideEffect();
    });

    it("a throw before the leg completes abandons the claim to FAILED, guarded on it", async () => {
      mocks.findUniqueOperation.mockResolvedValue(failedRefundNote());
      const refusal = new Error("Credit note cn_123 is VOIDED in Xero");
      mocks.finishRefundCreditNoteSettlement.mockRejectedValueOnce(refusal);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBe(refusal);
      const claimedAt = mocks.updateManyOperation.mock.calls[0][0].data.startedAt;
      expect(mocks.failXeroSyncOperation).toHaveBeenCalledWith({ id: "op_123", startedAt: claimedAt }, refusal, undefined, {
        retryClaim: true,
      });
    });
  });

  // #4259: the modification note repair claims its row like the others, and
  // closes it, where it used to leave the repaired row PARTIAL for ever.
  describe("the PARTIAL modification credit-note repair (#4259)", () => {
    const allocationLink = {
      role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
      metadata: { creditNoteId: "cn_mod", invoiceId: "inv_123", amountCents: 2500 },
    };

    it("MUTATION: allocates the plan, then closes its row SUCCEEDED onto its own claim, clearing the allocation fault", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialModificationNote());

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST, { createdByMemberId: "admin_1" })).resolves.toEqual({
        message: "Repaired Xero modification credit note allocation.",
      });

      expect(mocks.allocateCreditNoteToInvoice).toHaveBeenCalledWith("cn_mod", "inv_123", 2500, {
        localModel: "BookingModification",
        localId: "mod_123",
        role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
        createdByMemberId: "admin_1",
        lookFirst: true,
      });
      const claimedAt = mocks.updateManyOperation.mock.calls[0][0].data.startedAt;
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        { id: "op_123", startedAt: claimedAt },
        {
          status: "SUCCEEDED",
          responsePayload: {
            creditNote: { creditNotes: [{ creditNoteID: "cn_mod" }] },
            allocationError: null,
            repairedAllocations: [{ invoiceId: "inv_123", amountCents: 2500 }],
          },
          xeroObjectType: "CREDIT_NOTE",
          xeroObjectId: "cn_mod",
          xeroObjectNumber: "CN-0099",
        },
        // Review N1: the shared close; `alert: false` is moot on a SUCCEEDED close.
        { retryClaim: true, alert: false },
      );
      expect(mocks.allocateCreditNoteToInvoice.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.completeXeroSyncOperation.mock.invocationCallOrder[0],
      );
    });

    it("MUTATION: reads the plan's allocation links only once it holds the claim", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialModificationNote());
      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

      const linkReads = mocks.findManyXeroObjectLink.mock.calls
        .map((call, index) => ({ where: call[0]?.where, order: mocks.findManyXeroObjectLink.mock.invocationCallOrder[index] }))
        .filter((read) => read.where?.xeroObjectType === "ALLOCATION");
      expect(linkReads).toHaveLength(1);
      // #4767: the note's own role and the role-less one the generic ALLOCATE retry writes.
      expect(linkReads[0].where).toEqual({
        localModel: "BookingModification",
        localId: "mod_123",
        xeroObjectType: "ALLOCATION",
        role: { in: ["MODIFICATION_CREDIT_NOTE_ALLOCATION", "CREDIT_NOTE_ALLOCATION"] },
        active: true,
      });
      expect(mocks.updateManyOperation.mock.invocationCallOrder[0]).toBeLessThan(linkReads[0].order);
    });

    it("a row repaired before #4259 - every planned invoice already allocated - closes with no Xero call", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialModificationNote());
      mocks.findManyXeroObjectLink.mockResolvedValue([allocationLink]);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Repaired Xero modification credit note allocation.",
      });
      expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation.mock.calls[0][1]).toMatchObject({
        status: "SUCCEEDED",
        responsePayload: { allocationError: null, repairedAllocations: [] },
      });
    });

    it("MUTATION: a refused allocation gives the row back PARTIAL with its payload, guarded on this claim", async () => {
      mocks.findUniqueOperation.mockResolvedValue(partialModificationNote());
      const refusal = new Error("Xero 503 on the allocation");
      mocks.allocateCreditNoteToInvoice.mockRejectedValueOnce(refusal);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).rejects.toBe(refusal);

      const claim = mocks.updateManyOperation.mock.calls[0][0];
      expect(mocks.updateManyOperation.mock.calls[1][0]).toEqual({
        where: { id: "op_123", status: "RUNNING", startedAt: claim.data.startedAt },
        data: {
          status: "PARTIAL",
          lastErrorCode: null,
          lastErrorMessage: "Xero 503 on the allocation",
          completedAt: expect.any(Date),
        },
      });
      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
      expect(mocks.failXeroSyncOperation).not.toHaveBeenCalled();
    });

    it.each([
      ["after allocating", [] as unknown[], MODIFICATION_NOTE_REPAIR_CLAIM_LOST_MESSAGE],
      ["with nothing left to allocate", [allocationLink], REPAIR_RESET_NOT_CLOSED_MESSAGE],
    ])("MUTATION: a completion that lost its claim %s never reports the row repaired", async (_label, links, message) => {
      mocks.findUniqueOperation.mockResolvedValue(partialModificationNote());
      mocks.findManyXeroObjectLink.mockResolvedValue(links);
      // An operator's Mark failed / Reset stale running took the claim back mid-run.
      mocks.completeXeroSyncOperation.mockResolvedValue(null);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message });
    });

    // Review F2 (as #4680): a clearing note spread over two invoices re-checks
    // its claim before each allocation, so one reset mid-run sends no more.
    const twoTargetNote = () =>
      makeOperation({
        ...partialModificationNote(),
        localModel: "Booking",
        localId: "booking_7",
        requestPayload: {
          invoiceId: "inv_primary",
          refundAmountCents: 41000,
          clearsUnpaidInvoice: true,
          allocations: [
            { invoiceId: "inv_primary", amountCents: 30000 },
            { invoiceId: "inv_supp", amountCents: 11000 },
          ],
        },
      });

    it.each([
      ["after the first allocation", [true, false], ["inv_primary"], MODIFICATION_NOTE_REPAIR_CLAIM_LOST_MESSAGE],
      ["before any allocation", [false], [] as string[], REPAIR_RESET_NOT_CLOSED_MESSAGE],
    ])("MUTATION: a claim lost %s makes no further Xero call and never closes the row", async (_label, holds, allocatedInvoices, message) => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());
      for (const held of holds) mocks.holdsXeroOperationClaim.mockResolvedValueOnce(held);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({ message });

      expect(mocks.allocateCreditNoteToInvoice.mock.calls.map((call) => call[1])).toEqual(allocatedInvoices);
      expect(mocks.completeXeroSyncOperation).not.toHaveBeenCalled();
      const claimedAt = mocks.updateManyOperation.mock.calls[0][0].data.startedAt;
      expect(mocks.holdsXeroOperationClaim).toHaveBeenCalledTimes(holds.length);
      for (const call of mocks.holdsXeroOperationClaim.mock.calls) expect(call[0]).toEqual({ id: "op_123", startedAt: claimedAt });
    });

    it("checks its claim before every allocation, and closes the row once both have gone", async () => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Repaired Xero modification credit note allocation.",
      });
      expect(mocks.allocateCreditNoteToInvoice.mock.calls.map((call) => call[1])).toEqual(["inv_primary", "inv_supp"]);
      const [check1, check2] = mocks.holdsXeroOperationClaim.mock.invocationCallOrder;
      const [allocate1, allocate2] = mocks.allocateCreditNoteToInvoice.mock.invocationCallOrder;
      expect(check1).toBeLessThan(allocate1);
      expect(allocate1).toBeLessThan(check2);
      expect(check2).toBeLessThan(allocate2);
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledTimes(1);
    });

    // #4767: before #4757 the repair tool could offer the generic ALLOCATE retry
    // of the note's own failed attempt, which links the allocation as
    // CREDIT_NOTE_ALLOCATION, without the note's role. The note's retry reads
    // that link as done for the same note, invoice AND amount (Xero's key), so
    // it never sends that allocation again; any other link is not it.
    const rolelessLink = (metadata: Record<string, unknown>) => ({
      role: "CREDIT_NOTE_ALLOCATION",
      metadata: { creditNoteId: "cn_mod", invoiceId: "inv_primary", amountCents: 30000, ...metadata },
    });

    it("MUTATION: allocates only the invoice left after a role-less link landed for the first, and never re-sends the linked one", async () => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());
      mocks.findManyXeroObjectLink.mockResolvedValue([rolelessLink({})]);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Repaired Xero modification credit note allocation.",
      });
      expect(mocks.allocateCreditNoteToInvoice.mock.calls.map((call) => call.slice(0, 3))).toEqual([["cn_mod", "inv_supp", 11000]]);
      expect(mocks.completeXeroSyncOperation.mock.calls[0][1]).toMatchObject({
        status: "SUCCEEDED",
        responsePayload: { allocationError: null, repairedAllocations: [{ invoiceId: "inv_supp", amountCents: 11000 }] },
      });
    });

    it("MUTATION: closes with no Xero call once role-less links cover every planned invoice", async () => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());
      mocks.findManyXeroObjectLink.mockResolvedValue([
        rolelessLink({}),
        rolelessLink({ invoiceId: "inv_supp", amountCents: 11000 }),
      ]);

      await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
        message: "Repaired Xero modification credit note allocation.",
      });
      expect(mocks.allocateCreditNoteToInvoice).not.toHaveBeenCalled();
      expect(mocks.completeXeroSyncOperation.mock.calls[0][1]).toMatchObject({
        status: "SUCCEEDED",
        responsePayload: { repairedAllocations: [] },
      });
    });

    it.each([
      ["another credit note", { creditNoteId: "cn_other" }],
      ["another invoice", { invoiceId: "inv_elsewhere" }],
      ["another amount", { amountCents: 29999 }],
      ["no recorded amount", { amountCents: undefined }],
    ])("MUTATION: a role-less link for %s does not stand for the planned allocation, which is sent", async (_label, metadata) => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());
      mocks.findManyXeroObjectLink.mockResolvedValue([rolelessLink(metadata)]);

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

      expect(mocks.allocateCreditNoteToInvoice.mock.calls.map((call) => call.slice(0, 3))).toEqual([
        ["cn_mod", "inv_primary", 30000],
        ["cn_mod", "inv_supp", 11000],
      ]);
    });

    it("MUTATION: a link with another role naming the same note, invoice and amount does not stand for it", async () => {
      mocks.findUniqueOperation.mockResolvedValue(twoTargetNote());
      mocks.findManyXeroObjectLink.mockResolvedValue([{ ...rolelessLink({}), role: "APPLIED_CREDIT_ALLOCATION" }]);

      await retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST);

      expect(mocks.allocateCreditNoteToInvoice.mock.calls.map((call) => call[1])).toEqual(["inv_primary", "inv_supp"]);
    });
  });
});

describe("admin grant credit note retry (#4431)", () => {
  const grant = (overrides: Record<string, unknown> = {}) =>
    makeOperation({
      status: "FAILED",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "MemberCredit",
      localId: "credit_1",
      queueType: "ADMIN_GRANT_CREDIT_NOTE",
      requestPayload: {
        queueType: "ADMIN_GRANT_CREDIT_NOTE",
        amountCents: 2500,
        mappingKey: "hutFeeRefunds",
        memberCreditId: "credit_1",
      },
      ...overrides,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirstOperation.mockResolvedValue(null);
    mocks.updateManyOperation.mockResolvedValue({ count: 1 });
  });

  it("requeues the same failed row and does not call the payment credit-note creator", async () => {
    expect(getXeroOperationRetryMeta(grant())).toEqual({ supported: true, reason: null });
    expect(getXeroOperationRetryMeta(grant({ status: "PARTIAL" })).supported).toBe(true);
    expect(
      getXeroOperationRetryMeta(
        makeOperation({
          entityType: "CREDIT_NOTE",
          operationType: "CREATE",
          localModel: "MemberCredit",
          localId: "credit_1",
        }),
      ).supported,
    ).toBe(false);

    mocks.findUniqueOperation.mockResolvedValue(grant());
    await expect(retryXeroSyncOperation("op_123", CLUB_FORMAT_TEST)).resolves.toEqual({
      message: "Queued admin grant credit note retry.",
    });
    expect(mocks.updateManyOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        where: requeuedWhere(expect.objectContaining({ status: { in: ["FAILED", "PARTIAL"] } })),
        data: expect.objectContaining({
          status: "PENDING",
          startedAt: null,
          completedAt: null,
          lastErrorCode: null,
          lastErrorMessage: null,
        }),
      }),
    );
    expect(mocks.updateManyOperation.mock.calls[0][0].data.requestPayload).toBeUndefined();
    expect(mocks.createXeroCreditNote).not.toHaveBeenCalled();
    expect(mocks.createUnappliedXeroCreditNote).not.toHaveBeenCalled();
    expect(mocks.createXeroCreditNoteForModification).not.toHaveBeenCalled();
  });
});
