// #3372 (owner, 7 Oct 2026: "Count + add close action"; 8 Oct: "Keep it
// together"): closing a card refund Stripe gave up on, because the treasurer
// paid the member back another way. The order of the writes is the safety
// property, so the transaction client records every call in one list.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

const mocks = vi.hoisted(() => ({
  findOperation: vi.fn(),
  claim: vi.fn(),
  findPayment: vi.fn(),
  findBooking: vi.fn(),
  findTransaction: vi.fn(),
  createRecord: vi.fn(),
  writeLedgerRows: vi.fn(),
  listOperations: vi.fn(),
  applyLocalRefundAllocation: vi.fn(),
  enqueueXeroRefundCreditNoteOperation: vi.fn(),
  enqueueReversal: vi.fn(),
  kick: vi.fn(),
  createAuditLog: vi.fn(),
  readLateCaptureXeroReceipt: vi.fn(),
  findKeptLateCaptureInvoiceIdForPayment: vi.fn(),
  listRecords: vi.fn(),
  findApprovalTask: vi.fn(),
  findCapture: vi.fn(),
  enqueueKeptReceipt: vi.fn(),
  keptReceiptHeldForOfficer: vi.fn(),
  // #4104: the payment's refund-note coverage and the cash behind it.
  noteCoverageCents: vi.fn(async () => 0),
  noteEligibleCashCents: vi.fn(async () => 0),
  // #4145: a cancel's made part, recorded as its card refund event inside the close.
  // #4145: the booking's events, by query - the cancel the made part is dated after, and the once-check's.
  findBookingEvents: vi.fn<(args: unknown) => Promise<Array<{ type: string; reason?: string | null; snapshot: unknown; occurredAt?: Date }>>>(async () => []),
  createBookingEvent: vi.fn<(args: unknown) => Promise<unknown>>(async () => ({})),
  createStillOwedRow: vi.fn<(args: unknown) => Promise<{ id: string }>>(async () => ({ id: "op-rest" })),
  // #4879, #5535: nothing held back on these payments unless a test says so (its realdb proofs:
  // `superseded-refund-other-doors-hold-back.realdb.test.ts`, `card-refund-dashboard-answer-journal.realdb.test.ts`).
  readCardPlanHeldBack: vi.fn<(...args: unknown[]) => Promise<{ byTransaction: Map<string, number>; superseded: { byTransaction: Map<string, number> } }>>(
    async () => ({ byTransaction: new Map<string, number>(), superseded: { byTransaction: new Map<string, number>() } }),
  ),
}));

vi.mock("@/lib/xero-resolved-in-xero-fences", () => ({
  readResolvedRefundCreditNoteCoverage: async () => ({ coveredCents: 0, unreadableOperationIds: [] }),
  sumRefundCreditNoteCoverageCents: () => mocks.noteCoverageCents(),
}));
// #4383 review M1: no capped capture carries a note raised before #4383 here; the realdb proof covers one.
vi.mock("@/lib/late-capture-card-notes-in-xero", () => ({ readLateCapturePreCapOverNoteCents: async () => 0 }));
vi.mock("@/lib/refund-note-eligible-cash", () => ({
  resolveRefundNoteEligibleCash: async () => ({ eligibleCashCents: await mocks.noteEligibleCashCents(), neverReceivedPaymentIntentIds: [] }),
}));
// #5017 review (money M1): the cover also reads earlier closes' unlinked notes and unlinked reversals.
// No earlier close here, so both are nothing; `card-refund-paid-another-way-xero.test.ts` drives them.
vi.mock("@/lib/card-refund-paid-another-way-cash", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPaidAnotherWayUncoveredCents: async () => 0,
}));
vi.mock("@/lib/xero-card-refund-reversal-outbox", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readPendingCardRefundReversalCents: async () => 0,
}));

// #4516 (M4c): the close's journal posting runs on PostgreSQL (`member-money-refunds.realdb.test.ts`); here, its
// call, its order and what it is told.
const journalDoors = vi.hoisted(() => ({
  postPaidAnotherWayClose: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 0),
  resolveCardRefundSliceObligations: vi.fn(async () => [{ scope: "cancellation", id: "b-1" }]),
}));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  recoveryRowSlices: ((await importOriginal()) as typeof import("@/lib/member-money/doors")).recoveryRowSlices,
  resolveBookingMoneyPostingContext: async () => ({ journal: "context" }),
  resolveCardRefundSliceObligations: journalDoors.resolveCardRefundSliceObligations,
  postPaidAnotherWayClose: (...args: unknown[]) => {
    calls.push("journal");
    return journalDoors.postPaidAnotherWayClose(...args);
  },
}));

vi.mock("server-only", () => ({}));
const warned = vi.hoisted(() => ({ spare: vi.fn<() => Promise<unknown>>(async () => null), leave: vi.fn<(tx: unknown, journal: unknown, input: { locked: { operation: { allocationPlan: unknown } }; readLocked: () => Promise<{ payment: never; operation: { id: string } }> }) => Promise<unknown>>(async () => null) }));
vi.mock("@/lib/card-refund-spare-on-debt", async (original) => ({ ...((await original()) as object), readSpareOnDebt: warned.spare }));
vi.mock("@/lib/card-refund-left-to-refunds", () => ({ leaveToWarnedRefunds: warned.leave }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/payment-recovery", () => ({
  CLAIMABLE_PAYMENT_RECOVERY_STATUSES: ["PENDING", "FAILED"],
}));
vi.mock("@/lib/card-plan-held-back", () => ({
  readCardPlanHeldBack: (...args: unknown[]) => {
    calls.push("read-held-back");
    return mocks.readCardPlanHeldBack(...args);
  },
  chargesForDebtPaidAnotherWay: () => [{ id: "txn-next" }],
}));
vi.mock("@/lib/payment-transactions", () => ({
  applyLocalRefundAllocation: (...args: unknown[]) => {
    calls.push("allocate");
    return mocks.applyLocalRefundAllocation(...args);
  },
  lockPaymentForRefundedTotal: () => {
    calls.push("lock-payment-row");
    return Promise.resolve();
  },
  RefundAllocationRacedError: class RefundAllocationRacedError extends Error {},
  RefundAllocationExceedsCapturedError: class RefundAllocationExceedsCapturedError extends Error {},
}));
vi.mock("@/lib/booking-ledger-write", () => ({
  buildBookingLedgerRows: (postings: unknown[]) => postings,
  writeBookingLedgerRows: (_store: unknown, rows: unknown[]) => {
    calls.push("ledger-line");
    return mocks.writeLedgerRows(rows);
  },
}));
vi.mock("@/lib/xero-card-refund-reversal-invoice", () => ({
  enqueueCardRefundReversalInvoiceOperation: (...args: unknown[]) => {
    calls.push("xero-reversal");
    return mocks.enqueueReversal(...args);
  },
}));
vi.mock("@/lib/xero-operation-outbox", () => ({
  enqueueXeroRefundCreditNoteOperation: (...args: unknown[]) => {
    calls.push("xero-note");
    return mocks.enqueueXeroRefundCreditNoteOperation(...args);
  },
  kickQueuedXeroOutboxOperationsIfConnected: mocks.kick,
}));
vi.mock("@/lib/xero-supplementary-invoice-enqueue", () => ({
  // #4324 (review C4): a change capture's anchor.
  lockSupplementaryInvoiceAnchor: (_tx: unknown, anchorId: string) => {
    calls.push(`lock-anchor:${anchorId}`);
    return Promise.resolve();
  },
}));
vi.mock("@/lib/late-capture-xero-receipt", () => ({
  // Round 11: a paid-another-way path never reads the card-refund verdict.
  readLateCaptureXeroReceipt: () => {
    throw new Error("a paid-another-way path read readLateCaptureXeroReceipt");
  },
  readPaidAnotherWayLateCaptureXeroReceipt: mocks.readLateCaptureXeroReceipt,
  findKeptLateCaptureInvoiceIdForPayment: mocks.findKeptLateCaptureInvoiceIdForPayment,
}));
vi.mock("@/lib/club-time-zone-runtime", () => ({
  readClubTimeZoneOutsideRequest: () => Promise.resolve("Pacific/Auckland"),
}));
vi.mock("@/lib/xero-kept-late-capture-invoice", () => ({
  lockKeptLateCaptureTask: () => {
    calls.push("lock-approval-task");
    return Promise.resolve();
  },
  keptLateCaptureDocumentDate: () => "2026-06-19",
  enqueueXeroKeptLateCaptureInvoiceOperation: (...args: unknown[]) => {
    calls.push("xero-receipt");
    return mocks.enqueueKeptReceipt(...args);
  },
}));
vi.mock("@/lib/kept-late-capture-receipt-rows", () => ({
  keptReceiptHeldForOfficer: mocks.keptReceiptHeldForOfficer,
}));
// #4381: which document records the capture is the keep's reading, proved in
// `card-refund-paid-another-way-xero.test.ts`; here every capture is the
// kept-capture invoice's, as before #4381.
vi.mock("@/lib/late-capture-kept-xero", () => ({
  readKeptCaptureRecord: async () => ({ firstCut: "kept-invoice" }),
}));
vi.mock("@/lib/audit", () => ({
  createAuditLog: (...args: unknown[]) => {
    calls.push("audit");
    return mocks.createAuditLog(...args);
  },
}));
vi.mock("@/lib/prisma", () => {
  const tx = {
    $executeRaw: (strings: TemplateStringsArray) => {
      calls.push(strings.join("").includes("pg_advisory_xact_lock(1)") ? "lock(1)" : "raw");
      return Promise.resolve(1);
    },
    paymentRecoveryOperation: {
      findUnique: (...args: unknown[]) => {
        calls.push("read-operation");
        return mocks.findOperation(...args);
      },
      updateMany: (...args: unknown[]) => {
        calls.push("claim");
        return mocks.claim(...args);
      },
      // #4516: a still-owed rest's own row.
      create: (args: unknown) => {
        calls.push("still-owed-row");
        return mocks.createStillOwedRow(args);
      },
    },
    payment: {
      findUnique: (...args: unknown[]) => {
        calls.push("read-payment");
        return mocks.findPayment(...args);
      },
    },
    booking: { findUnique: (...args: unknown[]) => mocks.findBooking(...args) },
    bookingEvent: {
      findMany: (args: unknown) => mocks.findBookingEvents(args),
      create: (args: unknown) => {
        calls.push("booking-event");
        return mocks.createBookingEvent(args);
      },
    },
    paymentTransaction: {
      findUnique: (...args: unknown[]) => mocks.findTransaction(...args),
      findMany: async () => [],
      findFirst: (...args: unknown[]) => mocks.findCapture(...args),
    },
    manualRefundTask: {
      create: (...args: unknown[]) => {
        calls.push("record");
        return mocks.createRecord(...args);
      },
      findUnique: (...args: unknown[]) => {
        calls.push("read-approval-task");
        return mocks.findApprovalTask(...args);
      },
    },
  };
  return {
    prisma: {
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      paymentRecoveryOperation: { findMany: mocks.listOperations },
      // #4851: a legacy whole-group row reads its settlement before it is listed.
      groupBookingSettlement: { findMany: vi.fn().mockResolvedValue([]) },
      manualRefundTask: { findMany: mocks.listRecords, findUnique: (...args: unknown[]) => mocks.findApprovalTask(...args) },
      paymentTransaction: { findFirst: (...args: unknown[]) => mocks.findCapture(...args), findMany: async () => [] },
      // #5535: an undone match's row reads the row it came off through its answer; none is on file here.
      cardRefundDashboardAnswer: { findMany: async () => [] },
    },
  };
});

import { closedAfterHold, refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import {
  CardRefundPaidAnotherWayError,
  closeCardRefundPaidAnotherWay,
  deadCardRefundOperationWhere,
  lastErrorSuggestsStripeMayHaveRefunded,
  listDeadCardRefunds,
  PAID_ANOTHER_WAY_MARKER,
} from "@/lib/card-refund-paid-another-way";
import { AnotherRefundSizesSupersededRowError, AppRefundBeforeResendError, UnattributedCardRefundBeforeResendError } from "@/lib/card-refund-resend-preflight";
import { deadCardRefundStillOwed } from "@/lib/card-refund-dead-row";
import type { PaidBackChoice, PaidBackRestChoice } from "@/lib/card-refund-paid-back";
import { SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL, SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL } from "@/lib/card-refund-repair-copy";
import { getNetCollectedPaymentParts } from "@/lib/payment-net-collected";
import { openCardRefundOwedCents } from "@/lib/open-card-refund-owed";
import { CAPACITY_RACE_REFUND_EVENT_REASON } from "@/lib/booking-events";
import { MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";

const CREATED = new Date("2026-06-20T00:00:00.000Z");

function deadOperation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    attempts: 5,
    idempotencyKey: "booking_cancel_refund_recovery_b-1",
    bookingId: "b-1",
    paymentId: "p-1",
    paymentIntentId: "pi_1",
    stripeKeyPrefix: null,
    paymentTransactionId: null,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000 }],
    amountCents: 15_000,
    createdAt: CREATED,
    succeededAt: null as Date | null,
    lastError: "Stripe: card_declined",
    ...overrides,
  };
}

/** A cancelled $200.00 card booking whose $150.00 refund Stripe gave up on. */
function payment(operation = deadOperation(), overrides: Record<string, unknown> = {}) {
  return {
    id: "p-1",
    xeroInvoiceId: "inv-1",
    bookingId: "b-1",
    status: "SUCCEEDED",
    amountCents: 20_000,
    refundedAmountCents: 0,
    additionalAmountCents: 0,
    additionalPaymentStatus: null,
    transactions: [],
    source: "STRIPE",
    _count: { transactions: 1 },
    dashboardRefundAnswers: [],
    recoveryOperations: [operation],
    refunds: [],
    booking: {
      deletedAt: null,
      status: "CANCELLED",
      creditsApplied: [],
      creditsFromCancellation: [],
      manualRefundTasks: [],
      organiserSettled: false, parentBookingId: null,
    },
    ...overrides,
  };
}

/**
 * Full when the amount is the whole $150.00 owed, part otherwise - unless a
 * case says which. The treasurer saw $150.00 owed unless a case says otherwise.
 */
const close = (
  amountCents = 15_000,
  note: string | null = "Bank transfer, ref 123",
  paidBack: PaidBackChoice = amountCents === 15_000 ? "full" : "partial",
  expectedOwedCents = 15_000,
  // #4516: a part close says what happens to the rest; these cases keep the old rule unless they say otherwise.
  rest: PaidBackRestChoice | null = paidBack === "partial" ? "club-keeps" : null,
) =>
  closeCardRefundPaidAnotherWay({
    operationId: "op-1",
    amountCents,
    paidBack,
    rest,
    expectedOwedCents,
    note,
    actingMemberId: "treasurer-1",
  });

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  mocks.findBookingEvents.mockImplementation(async () => []);
  mocks.findOperation.mockResolvedValue(deadOperation());
  mocks.findPayment.mockResolvedValue(payment());
  mocks.findBooking.mockResolvedValue({ id: "b-1", lodgeId: "lodge-1", memberId: "member-1" });
  mocks.findTransaction.mockResolvedValue({ paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 0 });
  mocks.createRecord.mockResolvedValue({ id: "task-1" });
  mocks.writeLedgerRows.mockResolvedValue(undefined);
  mocks.claim.mockResolvedValue({ count: 1 });
  mocks.applyLocalRefundAllocation.mockResolvedValue(undefined);
  mocks.enqueueXeroRefundCreditNoteOperation.mockResolvedValue({ queueOperationId: "xop-1" });
  mocks.enqueueReversal.mockResolvedValue({ queueOperationId: "rev-1", message: "queued" });
  mocks.kick.mockResolvedValue(undefined);
  mocks.createAuditLog.mockResolvedValue(undefined);
  mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "none" });
  mocks.findKeptLateCaptureInvoiceIdForPayment.mockResolvedValue(null);
  mocks.listRecords.mockResolvedValue([]);
  mocks.findApprovalTask.mockResolvedValue({ id: "approval-1", status: "COMPLETED", createdAt: CREATED });
  mocks.findCapture.mockResolvedValue({ status: "SUCCEEDED", amountCents: 15_000 });
  mocks.enqueueKeptReceipt.mockResolvedValue({ queueOperationId: "xop-receipt" });
  mocks.keptReceiptHeldForOfficer.mockResolvedValue(false);
});

describe("closing a dead card refund as paid another way", () => {
  it("takes lock(1), re-reads, locks the payment row BEFORE reading it, claims, and only then records the money, the record, its line, the Xero note and the audit", async () => {
    const result = await close();

    expect(calls).toEqual([
      "lock(1)",
      "read-operation",
      "lock-payment-row",
      "read-payment",
      "claim",
      "read-held-back", // #4879: after the claim, so a superseded refund's own close does not hold its charge back
      "allocate",
      "record",
      "ledger-line",
      "journal", // #4516: R14, after the record and its line, before Xero
      "xero-note",
      "audit",
    ]);
    expect(result).toMatchObject({ amountCents: 15_000, owedCents: 15_000, xeroQueued: "refund-note" });
  });

  it("claims only a dead card refund, and closes it to SUCCEEDED with the marker and no retry time", async () => {
    await close();

    expect(mocks.claim).toHaveBeenCalledWith({
      where: { id: "op-1", ...deadCardRefundOperationWhere, allocationPlan: { equals: deadOperation().allocationPlan }, lastError: deadOperation().lastError },
      data: expect.objectContaining({
        status: "SUCCEEDED",
        nextRetryAt: null,
        processingStartedAt: null,
        lastError: PAID_ANOTHER_WAY_MARKER,
      }),
    });
    expect(deadCardRefundOperationWhere).toMatchObject({
      status: { in: ["PENDING", "FAILED"] },
      attempts: { gte: 5 },
    });
  });

  it("MUTATION: records the money on the charges the refund was meant to come off, then where its debt was held", async () => {
    await close(10_000);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "p-1", amountCents: 10_000, preferTransactionIds: ["txn-1", "txn-next"] }),
    );
  });

  it("MUTATION #4879, #5535: leaves the cash of the payment's other card refunds alone, read after the claim and passed to the allocation", async () => {
    const heldBack = new Map([["txn-superseded", 9_000], ["txn-owed", 5_000]]);
    mocks.readCardPlanHeldBack.mockResolvedValueOnce({ byTransaction: heldBack, superseded: { byTransaction: new Map([["txn-superseded", 9_000]]) } });

    await close(10_000);

    expect(mocks.readCardPlanHeldBack).toHaveBeenCalledWith(expect.anything(), "p-1");
    expect(calls.indexOf("claim")).toBeLessThan(calls.indexOf("read-held-back"));
    expect(calls.indexOf("read-held-back")).toBeLessThan(calls.indexOf("allocate"));
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: "p-1", heldBackByTransaction: heldBack }),
    );
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(1);
  });

  it("MUTATION #5535: a payment that owes more than it holds still closes, past a superseded capture's cash alone", async () => {
    const { RefundAllocationExceedsCapturedError } = await import("@/lib/payment-transactions");
    const superseded = new Map([["txn-superseded", 9_000]]);
    mocks.readCardPlanHeldBack.mockResolvedValueOnce({ byTransaction: new Map([...superseded, ["txn-owed", 5_000]]), superseded: { byTransaction: superseded } });
    mocks.applyLocalRefundAllocation.mockRejectedValueOnce(new RefundAllocationExceedsCapturedError());

    await close(10_000);

    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledTimes(2);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenLastCalledWith(expect.objectContaining({ amountCents: 10_000, heldBackByTransaction: superseded }));
  });

  it("MUTATION ALP-1203: the claim names the refund counted on a slice no refund is marked on, and leaves the rest of the plan as it was", async () => {
    const made = { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_made" };
    const [asked, bank] = [5_000, 6_000].map((amountCents) => ({ paymentTransactionId: "txn-1", amountCents }));
    const row = deadOperation({ allocationPlan: [made, asked, bank] });
    // Another row's second slice took a refund too, which is none of this row's.
    const other = deadOperation({ id: "op-other", idempotencyKey: "booking_modification_refund_recovery_other", allocationPlan: [1_000, 3_000].map((amountCents) => ({ paymentTransactionId: "txn-9", amountCents })) });
    const refund = (stripeRefundId: string, amountCents: number, charge = "txn-1") => ({ stripeRefundId, paymentTransactionId: charge, amountCents, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") });
    const closesOn = async (refunds: object[], amountCents: number) => {
      mocks.findOperation.mockResolvedValue(row);
      mocks.findPayment.mockResolvedValue(payment(row, { recoveryOperations: [row, other], refunds: [...refunds, refund("re_other", 3_000, "txn-9")], amountCents: 40_000, refundedAmountCents: 18_000 - amountCents, status: "PARTIALLY_REFUNDED" }));
      await close(amountCents, "Bank transfer", "full", amountCents);
      return (mocks.claim.mock.lastCall as unknown as [{ data: { allocationPlan?: unknown } }])[0].data.allocationPlan;
    };
    expect(await closesOn([refund("re_made", 4_000), refund("re_asked", 5_000)], 6_000)).toEqual([made, { ...asked, countedAtClose: "re_asked" }, bank]);
    expect(await closesOn([refund("re_made", 4_000)], 11_000)).toBeUndefined();
  });

  it("M7: prefers only the charges it still had to refund, not a slice Stripe already sent", async () => {
    const twoSlices = deadOperation({
      amountCents: 15_000,
      allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 5_000 },
        { paymentTransactionId: "txn-2", amountCents: 10_000 },
      ],
    });
    mocks.findOperation.mockResolvedValue(twoSlices);
    mocks.findPayment.mockResolvedValue(
      payment(twoSlices, {
        refundedAmountCents: 5_000,
        status: "PARTIALLY_REFUNDED",
        refunds: [
          { paymentTransactionId: "txn-1", amountCents: 5_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") },
        ],
      }),
    );

    const result = await close(10_000, "Bank transfer", "full", 10_000);

    expect(result.owedCents).toBe(10_000);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 10_000, preferTransactionIds: ["txn-2", "txn-next"] }),
    );
    // #4145 (`INV-PAY-134`): the $50.00 Stripe made went back to the card - the
    // cancel's card refund event records that part, inside the close, dated by
    // the refund and marked as made before the rest was paid another way.
    expect(mocks.createBookingEvent).toHaveBeenCalledTimes(1);
    expect(mocks.createBookingEvent).toHaveBeenCalledWith({
      data: {
        bookingId: "b-1",
        type: "REFUNDED",
        occurredAt: new Date("2026-06-20T01:00:00.000Z"),
        amountCents: 5_000,
        actorMemberId: null,
        reason: "$50.00 refunded to the original payment method.",
        snapshot: { kind: "card_refund_made_before_paid_another_way" },
      },
    });
    expect(calls.indexOf("booking-event")).toBeGreaterThan(calls.indexOf("claim"));
  });

  /** A cancel's row of three slices: $30.00 marked made, $20.00 matched by a recorded refund, $100.00 unsent. */
  function mixedSlices(idempotencyKey = "booking_cancel_refund_recovery_b-1") {
    const operation = deadOperation({
      idempotencyKey,
      amountCents: 15_000,
      allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 3_000, madeRefundId: "re_marked" },
        { paymentTransactionId: "txn-2", amountCents: 2_000 },
        { paymentTransactionId: "txn-3", amountCents: 10_000 },
      ],
    });
    mocks.findOperation.mockResolvedValue(operation);
    mocks.findPayment.mockResolvedValue(
      payment(operation, {
        refundedAmountCents: 5_000,
        status: "PARTIALLY_REFUNDED",
        refunds: [
          // Stripe made it on 21 June; the app recorded it a week later.
          { stripeRefundId: "re_marked", paymentTransactionId: "txn-1", amountCents: 3_000, status: "succeeded", createdAt: new Date("2026-06-28T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-21T00:00:00.000Z") },
          // No Stripe time: read at when the app recorded it.
          { stripeRefundId: "re_matched", paymentTransactionId: "txn-2", amountCents: 2_000, status: "succeeded", createdAt: new Date("2026-06-25T00:00:00.000Z"), stripeCreatedAt: null },
        ],
      }),
    );
  }

  it("#4145 MUTATION: mixed marked and matched slices - the event is for every slice made, dated by the latest refund as Stripe made it", async () => {
    mixedSlices();

    await close(10_000, "Bank transfer", "full", 10_000);

    // Dated by the matched refund (25 June), never by the marked one alone (21 June), nor by the app's record of it (28 June).
    expect(mocks.createBookingEvent).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 5_000, occurredAt: new Date("2026-06-25T00:00:00.000Z") }),
    });
  });

  it("MUTATION (#4516 review L2): the journal closes the reservations of the row's unmade slices only, never one a made slice's refund answers", async () => {
    mixedSlices();

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(journalDoors.postPaidAnotherWayClose).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
      attemptKeys: ["booking_cancel_refund_recovery_b-1", "booking_cancel_refund_b-1_txn-2_2000", "booking_cancel_refund_b-1_txn-3_10000"],
    }));
  });

  it("#4145 MUTATION: a capacity race's row records its made part as the capacity race's event, through the same writer and with no booking-wide once-check", async () => {
    mixedSlices("capacity_claim_failed_refund_recovery_b-1_pi_1");

    await close(10_000, "Bank transfer", "full", 10_000);

    // Only the cancel the event is dated after is read: no booking-wide once-check.
    expect(mocks.findBookingEvents).toHaveBeenCalled();
    for (const [args] of mocks.findBookingEvents.mock.calls) expect(args).toMatchObject({ where: { type: "CANCELLED" } });
    expect(mocks.createBookingEvent).toHaveBeenCalledWith({
      data: {
        bookingId: "b-1",
        type: "REFUNDED",
        occurredAt: new Date("2026-06-25T00:00:00.000Z"),
        amountCents: 5_000,
        actorMemberId: null,
        reason: CAPACITY_RACE_REFUND_EVENT_REASON,
        snapshot: { kind: "card_refund_made_before_paid_another_way" },
      },
    });
  });

  it("#4145 MUTATION: a made part Stripe dated in the cancel's own second, just before it, is dated at the cancel - never before it in the history", async () => {
    mixedSlices();
    // The cancel at 00:00:00.400 on 25 June; Stripe's whole-second time for the latest refund reads 00:00:00.000.
    const cancelledAt = new Date("2026-06-25T00:00:00.400Z");
    mocks.findBookingEvents.mockImplementation(async (args) =>
      (args as { where: { type: unknown } }).where.type === "CANCELLED" ? [{ type: "CANCELLED", occurredAt: cancelledAt, snapshot: { refundMethod: "card" } }] : [],
    );

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(mocks.findBookingEvents).toHaveBeenCalledWith({
      where: { bookingId: "b-1", type: "CANCELLED" },
      orderBy: { occurredAt: "asc" },
      select: { type: true, occurredAt: true, snapshot: true },
    });
    expect(mocks.createBookingEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ amountCents: 5_000, occurredAt: cancelledAt }) });
  });

  it("#4145 MUTATION: a cancel earlier than Stripe's time leaves the made part dated by Stripe - the cancel is a floor, not the date", async () => {
    mixedSlices();
    mocks.findBookingEvents.mockImplementation(async (args) =>
      (args as { where: { type: unknown } }).where.type === "CANCELLED" ? [{ type: "CANCELLED", occurredAt: new Date("2026-06-24T00:00:00.000Z"), snapshot: { refundMethod: "card" } }] : [],
    );

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(mocks.createBookingEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ occurredAt: new Date("2026-06-25T00:00:00.000Z") }) });
  });

  it("#4145 MUTATION: a settlement marker is not the cancel - one after the made time but before the cancel does not date the event", async () => {
    mixedSlices();
    // The made part's latest refund reads 00:00:00.000; a settlement marker at .200; the real cancel at .700.
    const realCancel = new Date("2026-06-25T00:00:00.700Z");
    mocks.findBookingEvents.mockImplementation(async (args) =>
      (args as { where: { type: unknown } }).where.type === "CANCELLED"
        ? [
            { type: "CANCELLED", occurredAt: new Date("2026-06-25T00:00:00.200Z"), snapshot: { kind: MANUAL_SETTLEMENT_REVERSAL_EVENT_KIND } },
            { type: "CANCELLED", occurredAt: realCancel, snapshot: { refundMethod: "card" } },
          ]
        : [],
    );

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(mocks.createBookingEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ occurredAt: realCancel }) });
  });

  it.each([
    ["an edit's refund", "booking_modification_refund_recovery_mod-1"],
    ["another booking's capacity race (b-10, whose key starts with b-1's)", "capacity_claim_failed_refund_recovery_b-10_pi_1"],
  ])("#4145: %s records no cancel refund event", async (_label, idempotencyKey) => {
    mixedSlices(idempotencyKey);

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(mocks.createRecord).toHaveBeenCalledTimes(1);
    expect(mocks.createBookingEvent).not.toHaveBeenCalled();
  });

  it("#4145 MUTATION: a payment holding less than the row's unsent slices - the event is what was made, never the plan less the capped figure", async () => {
    const twoSlices = deadOperation({
      amountCents: 15_000,
      allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 5_000 },
        { paymentTransactionId: "txn-2", amountCents: 10_000 },
      ],
    });
    mocks.findOperation.mockResolvedValue(twoSlices);
    // $50.00 made on its slice, and $130.00 more refunded off the payment by other means: it holds $20.00.
    mocks.findPayment.mockResolvedValue(
      payment(twoSlices, {
        refundedAmountCents: 18_000,
        status: "PARTIALLY_REFUNDED",
        refunds: [
          { stripeRefundId: "re_slice", paymentTransactionId: "txn-1", amountCents: 5_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") },
          { stripeRefundId: "re_other", paymentTransactionId: "txn-2", amountCents: 13_000, status: "succeeded", createdAt: new Date("2026-06-20T02:00:00.000Z") },
        ],
      }),
    );
    // Owed: the $100.00 slice unsent, capped at the $20.00 the payment still holds.
    const result = await close(2_000, "Bank transfer", "full", 2_000);

    expect(result.owedCents).toBe(2_000);
    expect(mocks.createBookingEvent).toHaveBeenCalledWith({ data: expect.objectContaining({ amountCents: 5_000 }) });
  });

  it("#4145: a cancel's row with nothing made writes no card refund event - all of it was paid another way", async () => {
    await close(15_000, "Bank transfer", "full", 15_000);

    expect(mocks.createRecord).toHaveBeenCalledTimes(1);
    expect(mocks.createBookingEvent).not.toHaveBeenCalled();
  });

  it("#4145: a made part already recorded by a cancel made before #4145 is not recorded twice", async () => {
    const twoSlices = deadOperation({
      amountCents: 15_000,
      allocationPlan: [
        { paymentTransactionId: "txn-1", amountCents: 5_000 },
        { paymentTransactionId: "txn-2", amountCents: 10_000 },
      ],
    });
    mocks.findOperation.mockResolvedValue(twoSlices);
    mocks.findPayment.mockResolvedValue(
      payment(twoSlices, {
        refundedAmountCents: 5_000,
        status: "PARTIALLY_REFUNDED",
        refunds: [{ paymentTransactionId: "txn-1", amountCents: 5_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") }],
      }),
    );
    mocks.findBookingEvents.mockImplementation(async (args) =>
      (args as { where: { type: unknown } }).where.type === "CANCELLED" ? [] : [{ type: "REFUNDED", reason: "50% refunded to the original payment method.", snapshot: null }],
    );

    await close(10_000, "Bank transfer", "full", 10_000);

    expect(mocks.createBookingEvent).not.toHaveBeenCalled();
  });

  it("M2: writes the persisted record, born COMPLETED under its own key, for the amount paid back - and says it was part", async () => {
    await close(10_000);

    expect(mocks.createRecord).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "b-1",
        paymentId: "p-1",
        kind: "CANCELLED_BOOKING_HAND_BACK",
        occurrenceKey: "card-refund-paid-another-way:op-1",
        amountCents: 10_000,
        raisedAmountCents: 15_000,
        status: "COMPLETED",
        completedByMemberId: "treasurer-1",
        note: "Bank transfer, ref 123",
        reason: expect.stringContaining("paid back in part another way by the treasurer; the club keeps the rest"),
      }),
      select: { id: true },
    });
  });

  it("a full close's record says it was paid back in full", async () => {
    await close(15_000);
    expect(mocks.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amountCents: 15_000, raisedAmountCents: 15_000, reason: expect.stringContaining("paid back in full another way") }),
      }),
    );
  });

  it("M2: posts the ledger's bank-refund line on that record, keyed on it", async () => {
    await close(10_000);

    expect(mocks.writeLedgerRows).toHaveBeenCalledWith([
      expect.objectContaining({
        bookingId: "b-1",
        lodgeId: "lodge-1",
        kind: "BANK_REFUND",
        sign: -1,
        unitCents: 10_000,
        anchorKind: "REVIEW_TASK",
        anchorId: "task-1",
        settlementMethod: "INTERNET_BANKING",
        postingKey: expect.stringContaining("task-1"),
      }),
    ]);
  });

  it("audits the close under the payment category, with the note, the amounts and the record", async () => {
    await close();

    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.card-refund.paid-another-way",
        category: "payment",
        actorMemberId: "treasurer-1",
        subjectMemberId: "member-1",
        entityType: "PaymentRecoveryOperation",
        entityId: "op-1",
        details: "Bank transfer, ref 123",
        metadata: expect.objectContaining({
          paidBack: "full",
          amountCents: 15_000,
          owedCents: 15_000,
          noLongerOwedCents: 0,
          manualRefundTaskId: "task-1",
        }),
      }),
      expect.anything(),
    );
  });

  it("C: audits a part close as part, with what stopped being owed", async () => {
    await close(10_000);
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.stringContaining("paid back in part"),
        metadata: expect.objectContaining({ paidBack: "partial", amountCents: 10_000, owedCents: 15_000, noLongerOwedCents: 5_000 }),
      }),
      expect.anything(),
    );
  });

  describe("#4516 (M4c): the rest of a part close, as the treasurer chose", () => {
    it("still owed: the record closes exactly what was paid, and the rest moves to a dead row of its own", async () => {
      const result = await close(10_000, "Bank transfer", "partial", 15_000, "still-owed");
      expect(mocks.createRecord).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ amountCents: 10_000, raisedAmountCents: 10_000, reason: expect.stringContaining("the rest is still owed to the member") }),
      }));
      expect(mocks.createStillOwedRow).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", attempts: 5, nextRetryAt: null,
          bookingId: "b-1", paymentId: "p-1", paymentIntentId: "pi_1", amountCents: 5_000,
          idempotencyKey: "card_refund_still_owed_task-1", stripeKeyPrefix: "card_refund_still_owed_task-1",
          allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000 }],
        }),
      }));
      expect(result).toMatchObject({ rest: "still-owed", stillOwedOperationId: "op-rest" });
      expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
        summary: expect.stringContaining("the rest is still owed to the member"),
        metadata: expect.objectContaining({ rest: "still-owed", stillOwedCents: 5_000, noLongerOwedCents: 0, stillOwedOperationId: "op-rest" }),
      }), expect.anything());
    });

    it("MUTATION (#5535): the rest of an undone match's debt still says so, so its cash stays held on the payment's other charges", async () => {
      const undone = { ...deadOperation(), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000, undoneRefundId: "re_dash" }] };
      mocks.findOperation.mockResolvedValue(undone);
      mocks.findPayment.mockResolvedValue(payment(undone));
      await close(10_000, "Bank transfer", "partial", 15_000, "still-owed");
      const [{ data }] = mocks.createStillOwedRow.mock.calls[0] as unknown as [{ data: { allocationPlan: unknown } }];
      expect(data.allocationPlan).toEqual([{ paymentTransactionId: "txn-1", amountCents: 5_000, undoneRefundId: "re_dash" }]);
    });

    it("the club keeps it: no row for the rest, and the record keeps what was owed, as before", async () => {
      await close(10_000, "Bank transfer", "partial", 15_000, "club-keeps");
      expect(mocks.createStillOwedRow).not.toHaveBeenCalled();
      expect(mocks.createRecord).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({ amountCents: 10_000, raisedAmountCents: 15_000, reason: expect.stringContaining("the club keeps the rest") }),
      }));
    });

    it("MUTATION: the journal is told the bank cash, the exact choice, the row's keys and its charges, after the record and its line", async () => {
      await close(10_000, "Bank transfer", "partial", 15_000, "club-keeps");
      expect(journalDoors.postPaidAnotherWayClose).toHaveBeenCalledWith(expect.anything(), { journal: "context" }, expect.objectContaining({
        bookingId: "b-1", debts: [{ obligation: { scope: "cancellation", id: "b-1" }, amountCents: 10_000, restCents: 5_000 }], recordId: "task-1", amountCents: 10_000, restCents: 5_000, rest: "club-keeps",
        attemptKeys: ["booking_cancel_refund_recovery_b-1", "booking_cancel_refund_b-1_txn-1_15000"], transactionIds: ["txn-1"], actorMemberId: "treasurer-1",
      }));
      expect(calls.indexOf("journal")).toBeGreaterThan(calls.indexOf("ledger-line"));
      expect(calls.indexOf("journal")).toBeGreaterThan(calls.indexOf("record"));
    });

    it("a full close tells the journal there is no rest", async () => {
      await close();
      expect(journalDoors.postPaidAnotherWayClose).toHaveBeenCalledWith(expect.anything(), expect.anything(),
        expect.objectContaining({ amountCents: 15_000, restCents: 0, rest: null }));
    });
  });

  it("M3: a cancellation's card refund queues its own bank-transfer note for exactly the amount, keyed on the record", async () => {
    await close(10_000);
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "p-1",
      10_000,
      expect.objectContaining({
        refundMethod: "internet-banking",
        createdByMemberId: "treasurer-1",
        paidAnotherWayTaskId: "task-1",
      }),
    );
    expect(mocks.kick).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: M4 (round 7): the note is dated the club day of the close", async () => {
    await close();
    // The frozen clock: 2026-07-01T00:00Z is midday 1 July in the club's zone.
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "p-1",
      15_000,
      expect.objectContaining({ documentDate: "2026-07-01" }),
    );
  });

  // #4369: a re-planned door row whose slice records a refund Stripe failed
  // later. The card note covers $50 of the $150 close, so the close queues a
  // $50 Stripe reversal and a $150 bank note, and does not store the cover.
  it("MUTATION: a re-planned row's failed refund still noted in Xero queues both documents for the whole close", async () => {
    mocks.findOperation.mockResolvedValue(
      deadOperation({
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] }],
      }),
    );
    mocks.noteCoverageCents.mockResolvedValueOnce(9_000);
    mocks.noteEligibleCashCents.mockResolvedValueOnce(4_000);
    const result = await close();
    expect(mocks.enqueueReversal).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5_000, closeTaskId: "task-1" }));
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith("p-1", 15_000, expect.objectContaining({ paidAnotherWayTaskId: "task-1" }));
    expect(result.xeroQueued).toBe("stripe-reversal-and-bank-note");
    expect(mocks.kick).toHaveBeenCalledTimes(1);
    expect(mocks.createRecord.mock.calls[0]?.[0]?.data).not.toHaveProperty("reviewContext");
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.stringContaining("money back in the Stripe account"),
      }),
      expect.anything(),
    );
  });

  it("MUTATION (A-F1): a close no card note answers keeps nothing in its record's review context", async () => {
    await close(15_000);
    expect(mocks.createRecord.mock.calls[0]?.[0]?.data).not.toHaveProperty("reviewContext");
  });

  it("M3: says honestly when no note was queued", async () => {
    mocks.enqueueXeroRefundCreditNoteOperation.mockResolvedValue({ queueOperationId: null });
    const result = await close();
    expect(result.xeroQueued).toBe("nothing");
    expect(mocks.kick).not.toHaveBeenCalled();
  });

  // Owner, 8 Oct 2026: "Raise a refund note for all".
  it.each([
    ["an approved refund request's", "refund_request_refund_rr-1"],
    ["an edit's", "booking_modification_refund_recovery_mod-1"],
    ["an edit review's on a cancelled booking", "edit_financial_review_refund_task-9"],
  ])("MUTATION: %s refund queues its own bank-transfer note too, keyed on the record", async (_kind, idempotencyKey) => {
    const other = deadOperation({ idempotencyKey });
    mocks.findOperation.mockResolvedValue(other);
    mocks.findPayment.mockResolvedValue(payment(other));
    const result = await close(10_000);
    expect(result.xeroQueued).toBe("refund-note");
    expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
      "p-1",
      10_000,
      expect.objectContaining({ refundMethod: "internet-banking", paidAnotherWayTaskId: "task-1" }),
    );
    expect(mocks.createRecord).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1" }) }),
    );
  });

  it("a superseded payment's refund queues its note too", async () => {
    const superseded = deadOperation({
      type: "REFUND_SUPERSEDED_PAYMENT",
      idempotencyKey: "superseded_refund_pi_1",
      allocationPlan: null,
      paymentTransactionId: "txn-1",
    });
    mocks.findOperation.mockResolvedValue(superseded);
    mocks.findPayment.mockResolvedValue(payment(superseded));
    const result = await close(15_000);
    expect(result.xeroQueued).toBe("refund-note");
  });

  describe("F4: a note only where there is an invoice to credit", () => {
    it("MUTATION: no invoice: no note, the record's key says so, and the money and line are still recorded", async () => {
      mocks.findPayment.mockResolvedValue(payment(deadOperation(), { xeroInvoiceId: null }));
      const result = await close();
      expect(result.xeroQueued).toBe("nothing");
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.kick).not.toHaveBeenCalled();
      expect(mocks.createRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1:no-xero-note" }),
        }),
      );
      expect(mocks.writeLedgerRows).toHaveBeenCalledTimes(1);
    });

    it("no invoice of its own, but a kept late capture's: the note credits that", async () => {
      mocks.findPayment.mockResolvedValue(payment(deadOperation(), { xeroInvoiceId: null }));
      mocks.findKeptLateCaptureInvoiceIdForPayment.mockResolvedValue("kept-inv-1");
      const result = await close();
      expect(result.xeroQueued).toBe("refund-note");
    });
  });

  // #3924 round 6 (owner, 8 Oct 2026: "Record receipt, then credit").
  describe("a late card charge's refund: record the receipt, then credit it", () => {
    const LATE_KEY = "late_capture_approval_refund_recovery_pi_late";
    function lateCharge() {
      const late = deadOperation({ idempotencyKey: LATE_KEY });
      mocks.findOperation.mockResolvedValue(late);
      mocks.findPayment.mockResolvedValue(payment(late));
      mocks.readLateCaptureXeroReceipt.mockImplementation(() => {
        calls.push("read-receipt");
        return Promise.resolve({ kind: "none" });
      });
    }

    it("MUTATION review C4, CONC-1: a change capture's plan is read under its change's anchor, taken after the task row and held to the kept-capture invoice", async () => {
      lateCharge();
      mocks.findTransaction.mockResolvedValue({
        paymentId: "p-1",
        amountCents: 15_000,
        refundedAmountCents: 0,
        kind: "ADDITIONAL",
        bookingModificationId: "mod-1",
        reason: null,
      });
      await close();
      const anchor = calls.indexOf("lock-anchor:mod-1");
      expect(anchor).toBeGreaterThan(calls.indexOf("lock-approval-task"));
      // CONC-1: before the plan reads what records the capture, so a change invoice committed first is read.
      expect(anchor).toBeLessThan(calls.indexOf("read-receipt"));
      expect(anchor).toBeLessThan(calls.indexOf("xero-receipt"));
    });

    it("MUTATION: no receipt in Xero: the approval task is locked BEFORE the receipt is read, the receipt is queued, and the note waits for it", async () => {
      lateCharge();
      const result = await close();

      expect(calls).toEqual([
        "lock(1)",
        "read-operation",
        "lock-payment-row",
        "read-payment",
        "read-approval-task",
        "lock-approval-task",
        // #4381: the task again, under its row lock.
        "read-approval-task",
        // #4324 (review CONC-1): the capture's anchor is read for (a change capture only) before the receipt.
        "read-approval-task",
        "read-receipt",
        "claim",
        "read-held-back",
        "allocate",
        "record",
        "ledger-line",
        "journal", // #4516: R14
        // #4324 (review C4): the task row again, then (a change capture only) its anchor.
        "lock-approval-task",
        "read-approval-task",
        "xero-receipt",
        "audit",
      ]);
      expect(result.xeroQueued).toBe("receipt-then-refund-note");
      // Never the note now: it is the receipt's worker's, once the receipt is in Xero.
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.enqueueKeptReceipt).toHaveBeenCalledWith(
        expect.objectContaining({
          manualRefundTaskId: "approval-1",
          bookingId: "b-1",
          paymentIntentId: "pi_late",
          // The receipt is the GROSS charge, as for a kept one (`INV-PAY-110`).
          capturedCents: 15_000,
          capturedOn: "2026-06-19",
          createdByMemberId: "treasurer-1",
        }),
      );
      expect(mocks.createRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1:note-after-receipt" }),
        }),
      );
      expect(mocks.kick).toHaveBeenCalledTimes(1);
    });

    it("a part close still records the GROSS charge as the receipt; the note is for what was paid back", async () => {
      lateCharge();
      const result = await close(10_000);
      expect(result).toMatchObject({ amountCents: 10_000, xeroQueued: "receipt-then-refund-note" });
      expect(mocks.enqueueKeptReceipt).toHaveBeenCalledWith(expect.objectContaining({ capturedCents: 15_000 }));
    });

    it("MUTATION: a receipt the app already recorded takes its note now, and queues no second receipt", async () => {
      lateCharge();
      mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: "kept-inv-1" });
      const result = await close();
      expect(result.xeroQueued).toBe("refund-note");
      expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).toHaveBeenCalledWith(
        "p-1",
        15_000,
        expect.objectContaining({ refundMethod: "internet-banking", paidAnotherWayTaskId: "task-1" }),
      );
      expect(mocks.createRecord).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1" }) }),
      );
    });

    it("MUTATION: M5 (round 7): that note names the receipt's invoice, and never the capture's intent", async () => {
      lateCharge();
      mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: "kept-inv-1" });
      await close();
      const options = mocks.enqueueXeroRefundCreditNoteOperation.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options.creditsInvoiceId).toBe("kept-inv-1");
      expect(options).not.toHaveProperty("paymentIntentId");
    });

    // Round 8 (owner, 8 Oct 2026: "Raise a refund note for all"): a receipt
    // recorded but not yet in Xero - a change's invoice queued, sending or
    // FAILED - has no invoice to name yet. Its note waits for it: no second
    // receipt is queued, and that invoice's worker queues the note.
    it("MUTATION: a receipt recorded but not yet in Xero gets the waiting key, queues nothing, and its note follows the invoice", async () => {
      lateCharge();
      mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: null });
      const result = await close();
      expect(result.xeroQueued).toBe("refund-note-after-receipt");
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
      // Round 10: nothing queued, so no kick.
      expect(mocks.kick).not.toHaveBeenCalled();
      expect(mocks.createRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1:note-after-receipt" }),
        }),
      );
    });

    it("the list tells a receipt on its way apart from one the close queues", async () => {
      mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: null });
      const late = deadOperation({ idempotencyKey: LATE_KEY });
      mocks.listOperations.mockResolvedValue([{ ...late, payment: payment(late) }]);
      expect(await listDeadCardRefunds()).toEqual([
        expect.objectContaining({ operationId: "op-1", xeroRefundNote: "after-receipt-on-its-way" }),
      ]);
    });

    // Round 8 (concurrency): an officer resolved the receipt between the plan
    // and its requeue; the plan no longer holds.
    it("MUTATION: a receipt an officer changed under the close is a 409, and nothing commits", async () => {
      lateCharge();
      mocks.enqueueKeptReceipt.mockResolvedValue({ queueOperationId: null, changedByOfficer: true, message: "resolved" });
      await expect(close()).rejects.toMatchObject({ status: 409 });
      expect(mocks.kick).not.toHaveBeenCalled();
    });

    it("MUTATION: M2 (round 7): the receipt's enqueue is asked to put a failed unsent row back to run", async () => {
      lateCharge();
      await close();
      expect(mocks.enqueueKeptReceipt).toHaveBeenCalledWith(expect.objectContaining({ requeueFailedUnsent: true }));
    });

    it("never the booking's invoice: a receipt an officer resolved by hand in Xero gets no app note and no second receipt", async () => {
      lateCharge();
      mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "resolved-by-hand" });
      const result = await close();
      expect(result.xeroQueued).toBe("nothing");
      expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
      expect(mocks.createRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ occurrenceKey: "card-refund-paid-another-way:op-1:no-xero-note" }),
        }),
      );
    });

    it.each([
      ["the charge was never taken", () => mocks.findCapture.mockResolvedValue({ status: "FAILED", amountCents: 15_000 })],
      ["the charge is not on record", () => mocks.findCapture.mockResolvedValue(null)],
      ["no approval task owns it", () => mocks.findApprovalTask.mockResolvedValue(null)],
    ])("nothing to record when %s", async (_why, arrange) => {
      lateCharge();
      arrange();
      const result = await close();
      expect(result.xeroQueued).toBe("nothing");
      expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
      expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    });

    it("a receipt the enqueue will not queue is a fault: the close fails rather than promise a note that never comes", async () => {
      lateCharge();
      mocks.enqueueKeptReceipt.mockResolvedValue({ queueOperationId: null, message: "no longer kept" });
      await expect(close()).rejects.toThrow(/receipt could not be queued/);
      expect(mocks.kick).not.toHaveBeenCalled();
    });

    // Round 9 (both lenses): a receipt row that failed after it may have
    // reached Xero is left FAILED for an officer - the enqueue says so - and
    // the close never reports it as queued.
    describe("round 9: a receipt that reaches Xero only through an officer's retry", () => {
      it("MUTATION: a receipt held for an officer is reported as held - never as queued - in the result and the audit", async () => {
        lateCharge();
        mocks.enqueueKeptReceipt.mockResolvedValue({
          queueOperationId: "xop-receipt",
          awaitingOfficerRetry: true,
          message: "held",
        });
        const result = await close();
        expect(result.xeroQueued).toBe("receipt-held-for-officer");
        // Round 10: nothing was queued, so the outbox is not kicked.
        expect(mocks.kick).not.toHaveBeenCalled();
        const audit = mocks.createAuditLog.mock.calls[0]?.[0] as { summary: string; metadata: Record<string, unknown> };
        expect(audit.metadata.xeroQueued).toBe("receipt-held-for-officer");
        expect(audit.summary).toMatch(
          /may already be in Xero, so check Xero first\. If it is not there, retry it from the Xero operations list, and the refund note follows\. If it is already in Xero, mark it resolved as fixed in Xero and record this refund by hand\.$/,
        );
      });

      it("MUTATION: the list promises the same, from the same fact the enqueue answers", async () => {
        mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "none" });
        mocks.keptReceiptHeldForOfficer.mockResolvedValue(true);
        const late = deadOperation({ idempotencyKey: LATE_KEY });
        mocks.listOperations.mockResolvedValue([{ ...late, payment: payment(late) }]);
        expect(await listDeadCardRefunds()).toEqual([
          expect.objectContaining({ operationId: "op-1", xeroRefundNote: "after-receipt-held-for-officer" }),
        ]);
        expect(mocks.keptReceiptHeldForOfficer).toHaveBeenCalledWith(expect.anything(), "approval-1");
      });

      it("MUTATION: a change's invoice that FAILED is told apart from one on its way, in the list, the result and the audit", async () => {
        mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: null, invoiceFailed: true });
        const late = deadOperation({ idempotencyKey: LATE_KEY });
        mocks.listOperations.mockResolvedValue([{ ...late, payment: payment(late) }]);
        expect(await listDeadCardRefunds()).toEqual([
          expect.objectContaining({ operationId: "op-1", xeroRefundNote: "after-receipt-failed" }),
        ]);

        lateCharge();
        mocks.readLateCaptureXeroReceipt.mockResolvedValue({ kind: "recorded", invoiceId: null, invoiceFailed: true });
        const result = await close();
        expect(result.xeroQueued).toBe("refund-note-after-failed-receipt");
        expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
        expect(mocks.kick).not.toHaveBeenCalled();
        const audit = mocks.createAuditLog.mock.calls[0]?.[0] as { summary: string };
        expect(audit.summary).toMatch(
          /invoice failed before it reached Xero\. Retry it from the Xero operations list, and the refund note follows\.$/,
        );
      });

      // Round 10 (finding 2): a change's invoice that FAILED after it
      // attempted `createInvoices` may be in Xero, so it is held for an
      // officer's check of Xero, as a held receipt row is.
      it("MUTATION: round 10: a failed change invoice that may be in Xero is held for an officer, in the list, the result and the audit", async () => {
        const attempted = { kind: "recorded", invoiceId: null, invoiceFailed: true, invoiceMayBeInXero: true } as const;
        mocks.readLateCaptureXeroReceipt.mockResolvedValue(attempted);
        const late = deadOperation({ idempotencyKey: LATE_KEY });
        mocks.listOperations.mockResolvedValue([{ ...late, payment: payment(late) }]);
        expect(await listDeadCardRefunds()).toEqual([
          expect.objectContaining({ operationId: "op-1", xeroRefundNote: "after-receipt-held-for-officer" }),
        ]);

        lateCharge();
        mocks.readLateCaptureXeroReceipt.mockResolvedValue(attempted);
        const result = await close();
        expect(result.xeroQueued).toBe("receipt-held-for-officer");
        expect(mocks.enqueueKeptReceipt).not.toHaveBeenCalled();
        expect(mocks.kick).not.toHaveBeenCalled();
        const audit = mocks.createAuditLog.mock.calls[0]?.[0] as { summary: string };
        expect(audit.summary).toMatch(/so check Xero first\./);
      });

      it("a queued receipt's audit adds nothing", async () => {
        lateCharge();
        await close();
        const audit = mocks.createAuditLog.mock.calls[0]?.[0] as { summary: string };
        expect(audit.summary).toBe("Card refund Stripe gave up on closed as paid back in full another way");
      });
    });

    it("the list says the receipt comes first, without taking the approval task's lock", async () => {
      const late = deadOperation({ idempotencyKey: LATE_KEY });
      mocks.listOperations.mockResolvedValue([{ ...late, payment: payment(late) }]);
      const rows = await listDeadCardRefunds();
      expect(rows).toEqual([expect.objectContaining({ operationId: "op-1", xeroRefundNote: "after-receipt" })]);
      expect(calls).not.toContain("lock-approval-task");
    });
  });

  it("MUTATION: M6 (round 7): a refund that owes nothing is refused for every kind, and writes nothing", async () => {
    const sent = deadOperation();
    mocks.findOperation.mockResolvedValue(sent);
    mocks.findPayment.mockResolvedValue(
      payment(sent, {
        refundedAmountCents: 15_000,
        status: "PARTIALLY_REFUNDED",
        refunds: [
          { paymentTransactionId: "txn-1", amountCents: 15_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") },
        ],
      }),
    );
    await expect(close(0, "Bank transfer, ref 123", "full", 0)).rejects.toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("MUTATION: F3: a whole superseded payment's refund closes, through the fence, when its charge still holds exactly that", async () => {
    const superseded = deadOperation({
      type: "REFUND_SUPERSEDED_PAYMENT",
      idempotencyKey: "superseded_refund_pi_1",
      allocationPlan: null,
      paymentTransactionId: "txn-1",
    });
    mocks.findOperation.mockResolvedValue(superseded);
    mocks.findPayment.mockResolvedValue(payment(superseded));
    await close(15_000);
    expect(mocks.findTransaction).toHaveBeenCalledTimes(1);
    expect(mocks.applyLocalRefundAllocation).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 15_000, preferTransactionIds: ["txn-1", "txn-next"] }),
    );
  });
});

describe("a close that must not happen writes nothing", () => {
  async function expectRefusal(promise: Promise<unknown>, status: number) {
    await expect(promise).rejects.toBeInstanceOf(CardRefundPaidAnotherWayError);
    await expect(promise).rejects.toMatchObject({ status });
    expect(mocks.applyLocalRefundAllocation).not.toHaveBeenCalled();
    expect(mocks.enqueueXeroRefundCreditNoteOperation).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  }

  it("a lost claim - a second click, or the row moved since the read - records no money", async () => {
    mocks.claim.mockResolvedValue({ count: 0 });
    await expectRefusal(close(), 409);
    expect(calls).toEqual(["lock(1)", "read-operation", "lock-payment-row", "read-payment", "claim"]);
  });

  it("MUTATION (#4312 F2): a re-send's mark landing between the owed read and the claim fails the claim", async () => {
    // The row as it stands at the claim: a mark (`markResentSlices`, `pairResendRecordedFirst`) wrote its plan after the close read it.
    const stored = { ...deadOperation(), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000, madeRefundId: "re_resend" }] };
    mocks.claim.mockImplementation(async ({ where }: { where: { allocationPlan?: { equals: unknown } } }) => ({
      count: where.allocationPlan && JSON.stringify(where.allocationPlan.equals) !== JSON.stringify(stored.allocationPlan) ? 0 : 1,
    }));
    const refused = close();
    await expectRefusal(refused, 409);
    await expect(refused).rejects.toThrow("changed while you were closing it");
    expect(calls).toEqual(["lock(1)", "read-operation", "lock-payment-row", "read-payment", "claim"]);
  });

  it("MUTATION (INV-PAY-186): a failure that rewrites a held row's words between its read and the claim fails the claim", async () => {
    // The row as it stands at the claim: a refund failed after the close read it, and the words now name one more (`tellOfHeldRows`).
    const stored = refundsToCheckSentence(["re_held", "re_failed"]);
    mocks.findOperation.mockResolvedValue(deadOperation({ lastError: refundsToCheckSentence(["re_held"]) }));
    mocks.claim.mockImplementation(async ({ where }: { where: { lastError?: string | null } }) => ({ count: where.lastError === stored ? 1 : 0 }));
    const refused = close();
    await expectRefusal(refused, 409);
    await expect(refused).rejects.toThrow("changed while you were closing it");
    expect(calls).toEqual(["lock(1)", "read-operation", "lock-payment-row", "read-payment", "claim"]);
    // Read with the words as they stand, it closes, and keeps every refund they name.
    mocks.findOperation.mockResolvedValue(deadOperation({ lastError: stored }));
    await close();
    expect(mocks.claim).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ lastError: closedAfterHold(stored, PAID_ANOTHER_WAY_MARKER) }) }));
  });

  it("a second click that reads the refund already closed never reaches the claim", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ status: "SUCCEEDED" }));
    await expectRefusal(close(), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("a refund still being retried", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ attempts: 4 }));
    await expectRefusal(close(), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION: C7 (round 7): what is owed moved since the treasurer saw it - refused with a 409 before the claim", async () => {
    await expectRefusal(close(15_000, "Bank transfer", "full", 14_000), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(calls).toEqual(["lock(1)", "read-operation", "lock-payment-row", "read-payment"]);
  });

  it("more than it still owes", async () => {
    await expectRefusal(close(15_001), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("nothing, when something is owed", async () => {
    await expectRefusal(close(0), 400);
  });

  describe("C: the treasurer's full-or-part answer must agree with what is owed (owner, 8 Oct 2026)", () => {
    it("MUTATION: 'full' for less than is owed", async () => {
      await expectRefusal(close(10_000, "Bank transfer", "full"), 400);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION: 'partial' for all of it", async () => {
      await expectRefusal(close(15_000, "Bank transfer", "partial"), 400);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION: 'partial' for nothing", async () => {
      await expectRefusal(close(0, "Bank transfer", "partial"), 400);
    });

    it("an answer that is neither", async () => {
      await expectRefusal(close(15_000, "Bank transfer", "most" as PaidBackChoice), 400);
      expect(calls).toEqual([]);
    });
  });

  describe("#4516 (owner, 2 Nov 2026: \"Ask exactly and officer chooses\"): a part close says what happens to the rest", () => {
    it("MUTATION: a part close with no answer for the rest is refused, with nothing written - there is no default", async () => {
      await expectRefusal(close(10_000, "Bank transfer", "partial", 15_000, null), 400);
      expect(calls).toEqual([]);
    });

    it("a full close carrying an answer for a rest it does not have is refused", async () => {
      await expectRefusal(close(15_000, "Bank transfer", "full", 15_000, "still-owed"), 400);
      expect(calls).toEqual([]);
    });
  });

  it("no note", async () => {
    await expectRefusal(close(15_000, "   "), 400);
    expect(calls).toEqual([]);
  });

  it("part of a superseded payment's refund", async () => {
    const superseded = deadOperation({
      type: "REFUND_SUPERSEDED_PAYMENT",
      idempotencyKey: "superseded_refund_pi_1",
      allocationPlan: null,
      paymentTransactionId: "txn-1",
    });
    mocks.findOperation.mockResolvedValue(superseded);
    mocks.findPayment.mockResolvedValue(payment(superseded));
    await expectRefusal(close(10_000), 400);
  });

  describe("F3: a superseded payment's refund that cannot close whole", () => {
    const superseded = () =>
      deadOperation({
        type: "REFUND_SUPERSEDED_PAYMENT",
        idempotencyKey: "superseded_refund_pi_1",
        allocationPlan: null,
        paymentTransactionId: "txn-1",
      });

    it("MUTATION: capped below its own amount - the payment holds less than it owes", async () => {
      // $100 of the $200 payment already went back another way, so the cap is
      // $100 while the refund's own charge still owes $150.
      mocks.findOperation.mockResolvedValue(superseded());
      mocks.findPayment.mockResolvedValue(payment(superseded(), { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" }));
      await expectRefusal(close(10_000, "Bank transfer", "full", 10_000), 409);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("delta review 1: MUTATION: both short, the payment no shorter than the charge, names procedure A, not C", async () => {
      // The charge holds $100 of the row's $150 and the payment as a whole $100: lowering the row to the charge settles both.
      mocks.findOperation.mockResolvedValue(superseded());
      mocks.findPayment.mockResolvedValue(payment(superseded(), { refundedAmountCents: 10_000, status: "PARTIALLY_REFUNDED" }));
      mocks.findTransaction.mockResolvedValue({ paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 5_000 });
      const both = close(10_000, "Bank transfer", "full", 10_000);
      await expectRefusal(both, 409);
      await expect(both).rejects.toMatchObject({ message: SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL });
      // The payment shorter than the charge: lowering the row would not settle it, so C.
      mocks.findPayment.mockResolvedValue(payment(superseded(), { refundedAmountCents: 12_000, status: "PARTIALLY_REFUNDED" }));
      const paymentShort = close(8_000, "Bank transfer", "full", 8_000);
      await expectRefusal(paymentShort, 409);
      await expect(paymentShort).rejects.toMatchObject({ message: SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL });
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION: for nothing - its charge was refunded in full already - is refused, not closed with no record", async () => {
      mocks.findOperation.mockResolvedValue(superseded());
      mocks.findPayment.mockResolvedValue(
        payment(superseded(), {
          refundedAmountCents: 15_000,
          status: "PARTIALLY_REFUNDED",
          refunds: [
            { paymentTransactionId: "txn-1", amountCents: 15_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") },
          ],
        }),
      );
      // Its charge reads fully refunded, so the fence alone would let it through.
      mocks.findTransaction.mockResolvedValue({ paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 15_000 });
      // Round 7 (M6): refused before anything is read, as for every kind.
      await expectRefusal(close(0, "Bank transfer", "full", 0), 400);
      expect(mocks.claim).not.toHaveBeenCalled();
    });
  });

  it("an organiser child's refund, which has no ledger of its own to record against", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ idempotencyKey: "organiser_child_refund_mod_m1" }));
    await expectRefusal(close(), 409);
  });

  it("a group settlement's refund, which is not owed on the payment it hangs on", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ idempotencyKey: "group_settlement_refund_recovery_s1" }));
    await expectRefusal(close(), 409);
  });

  it("an allocation the payment can no longer hold rolls the claim back with it", async () => {
    const { RefundAllocationExceedsCapturedError } = await import("@/lib/payment-transactions");
    mocks.applyLocalRefundAllocation.mockRejectedValue(new RefundAllocationExceedsCapturedError());
    await expect(close()).rejects.toMatchObject({ status: 409 });
    expect(mocks.createRecord).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("an allocation raced by another writer is a 409 too", async () => {
    const { RefundAllocationRacedError } = await import("@/lib/payment-transactions");
    mocks.applyLocalRefundAllocation.mockRejectedValue(new RefundAllocationRacedError());
    await expect(close()).rejects.toMatchObject({ status: 409 });
  });

  it("C3: any other allocation failure is a fault, not a refusal - it reaches the route's 500", async () => {
    const fault = new Error("connection reset");
    mocks.applyLocalRefundAllocation.mockRejectedValue(fault);
    const outcome = close();
    await expect(outcome).rejects.toBe(fault);
    await expect(outcome).rejects.not.toBeInstanceOf(CardRefundPaidAnotherWayError);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("M7: a superseded payment's refund whose charge no longer holds exactly what it owes", async () => {
    const superseded = deadOperation({
      type: "REFUND_SUPERSEDED_PAYMENT",
      idempotencyKey: "superseded_refund_pi_1",
      allocationPlan: null,
      paymentTransactionId: "txn-1",
    });
    mocks.findOperation.mockResolvedValue(superseded);
    mocks.findPayment.mockResolvedValue(payment(superseded));
    // $20 of the charge was handed back locally (no refund row), so it holds $130, not $150.
    mocks.findTransaction.mockResolvedValue({ paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 2_000 });
    await expectRefusal(close(15_000), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("a payment that belongs to another booking", async () => {
    mocks.findBooking.mockResolvedValue({ id: "b-other", lodgeId: "lodge-1", memberId: "member-1" });
    await expectRefusal(close(), 409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });
});

describe("the list on the stuck-states page", () => {
  it("says which rows take no Xero note: no invoice to credit", async () => {
    const own = deadOperation();
    mocks.listOperations.mockResolvedValue([{ ...own, payment: payment(own, { xeroInvoiceId: null }) }]);
    const rows = await listDeadCardRefunds();
    expect(rows).toEqual([expect.objectContaining({ operationId: "op-1", xeroRefundNote: "none" })]);
  });

  it("MUTATION (ALP-1347): says what it is short of beyond what the payment still holds, and how many Stripe refunds it warns of", async () => {
    // $150.00 owed, and the payment holds $140.00. Two refunds have $50.00 to spare.
    const own = deadOperation();
    warned.spare.mockResolvedValueOnce({ cents: 5_000, centsByRefund: new Map([["re_a", 3_000], ["re_b", 2_000]]), paidByAnAnswer: false });
    mocks.listOperations.mockResolvedValue([{ ...own, payment: payment(own, { refundedAmountCents: 6_000 }) }]);
    expect(await listDeadCardRefunds()).toEqual([expect.objectContaining({ owedCents: 14_000, owedBeyondPaymentCents: 1_000, refundsMayHavePaidCents: 4_000, refundsMayHavePaidCount: 2 })]);
  });

  it("names the Stripe refunds a hold stopped the row on, and none for any other failure (#5535)", async () => {
    const listedWith = async (lastError: string | null) => {
      const own = deadOperation({ lastError });
      mocks.listOperations.mockResolvedValue([{ ...own, payment: payment(own) }]);
      const [listed] = await listDeadCardRefunds();
      expect(listed!.stripeMayHaveRefunded).toBe(lastError === "socket hang up");
      return listed!.refundsToCheck;
    };
    expect(await listedWith(new AppRefundBeforeResendError(["re_own"]).message)).toEqual(["re_own"]);
    expect(await listedWith(new UnattributedCardRefundBeforeResendError(["re_a", "re_b"]).message)).toEqual(["re_a", "re_b"]);
    expect(await listedWith(new AnotherRefundSizesSupersededRowError(["re_c"]).message)).toEqual(["re_c"]);
    expect(await listedWith("socket hang up")).toEqual([]);
    expect(await listedWith(null)).toEqual([]);
  });

  it("lists a charge-backed refund and both organiser-card refunds, with what each still owes", async () => {
    const own = deadOperation();
    mocks.listOperations.mockResolvedValue([
      { ...own, payment: payment(own) },
      { ...deadOperation({ id: "op-group", idempotencyKey: "group_settlement_refund_recovery_s1" }), payment: payment() },
      { ...deadOperation({ id: "op-child", idempotencyKey: "organiser_child_refund_mod_m1" }), payment: payment() },
    ]);

    const rows = await listDeadCardRefunds();

    expect(rows).toEqual([
      expect.objectContaining({
        operationId: "op-1",
        bookingId: "b-1",
        owedCents: 15_000,
        wholeAmountOnly: false,
        xeroRefundNote: "now",
        stripeMayHaveRefunded: false,
        laterStripeRefunds: [],
        tryCardAgainRefusal: null,
        settleKind: "charge",
      }),
      expect.objectContaining({
        operationId: "op-group",
        settleKind: "legacy-group",
        owedCents: 0,
        wholeAmountOnly: true,
        xeroRefundNote: "none",
        tryCardAgainRefusal: expect.stringContaining("old refund of the whole group"),
      }),
      expect.objectContaining({
        operationId: "op-child",
        settleKind: "organiser-child",
        owedCents: 15_000,
        wholeAmountOnly: true,
        xeroRefundNote: "now", // #5267: the joiner's invoice is credited, as the close will,
        tryCardAgainRefusal: null,
      }),
    ]);
    expect(mocks.listOperations).toHaveBeenCalledWith(expect.objectContaining({ where: deadCardRefundOperationWhere }));
  });

  // #4368 (owner decision, 25 Oct 2026): it was left out (M6, round 7); it now stays, for its
  // "Nothing left owed" close, naming the refund that covers it - never offered as a $0 "Paid another way".
  it("MUTATION: M6 (round 7), #4368: still leaves out one that owes nothing when no later Stripe refund covers it", async () => {
    const sent = deadOperation();
    // The payment holds nothing more to refund, and no Stripe refund was made since the row was raised.
    mocks.listOperations.mockResolvedValue([
      { ...sent, payment: payment(sent, { refundedAmountCents: 20_000, status: "REFUNDED", refunds: [] }) },
    ]);
    expect(await listDeadCardRefunds()).toEqual([]);
  });

  it("MUTATION: #5535: names the Stripe refund whose undone match raised a row, and no other row's", async () => {
    const raised = { ...deadOperation(), idempotencyKey: "card_refund_still_owed_answer-ans1", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000, undoneRefundId: "re_dash" }] };
    mocks.listOperations.mockResolvedValue([{ ...raised, payment: payment(raised) }]);
    expect(await listDeadCardRefunds()).toEqual([expect.objectContaining({ owedCents: 15_000, undoneRefundId: "re_dash" })]);
    const ordinary = deadOperation();
    mocks.listOperations.mockResolvedValue([{ ...ordinary, payment: payment(ordinary) }]);
    expect((await listDeadCardRefunds())[0]).not.toHaveProperty("undoneRefundId");
  });

  it("MUTATION: #4368: keeps a refund that owes nothing, with the later Stripe refund covering it and no re-send offered", async () => {
    const sent = deadOperation();
    mocks.listOperations.mockResolvedValue([
      {
        ...sent,
        payment: payment(sent, {
          refundedAmountCents: 15_000,
          status: "PARTIALLY_REFUNDED",
          refunds: [
            { stripeRefundId: "re_later", paymentTransactionId: "txn-1", amountCents: 15_000, status: "succeeded", createdAt: new Date("2026-06-20T01:00:00.000Z") },
          ],
        }),
      },
    ]);
    expect(await listDeadCardRefunds()).toEqual([
      expect.objectContaining({
        operationId: "op-1",
        owedCents: 0,
        xeroRefundNote: "none",
        laterStripeRefunds: [{ stripeRefundId: "re_later", amountCents: 15_000, madeAt: "2026-06-20T01:00:00.000Z" }],
        tryCardAgainRefusal: expect.stringContaining("Nothing is left owed"),
      }),
    ]);
  });
});

describe("a closed refund leaves both figures (owner, 7 Oct 2026)", () => {
  it("Net Collected and Refunds owed no longer count it, and the refunded total holds the money", () => {
    const before = payment();
    const closed = {
      ...deadOperation(),
      status: "SUCCEEDED",
      succeededAt: new Date("2026-06-25T00:00:00.000Z"),
      lastError: PAID_ANOTHER_WAY_MARKER,
    };
    const after = payment(closed, { refundedAmountCents: 15_000 });

    const owedBefore = getNetCollectedPaymentParts(before);
    const owedAfter = getNetCollectedPaymentParts(after);

    expect(openCardRefundOwedCents(before)).toBe(15_000);
    expect(owedBefore.cardRefundOwedCents).toBe(15_000);
    expect(openCardRefundOwedCents(after)).toBe(0);
    expect(owedAfter.cardRefundOwedCents).toBe(0);
    // Net Collected reads the same $50.00 before and after: the money moved from
    // "owed back" to "refunded".
    expect(owedBefore.heldCashCents).toBe(5_000);
    expect(owedAfter.heldCashCents).toBe(5_000);
  });
});

describe("#3924 round 4 (M7): a failure that may have reached Stripe is flagged", () => {
  it.each([
    "Request timed out",
    "connect ETIMEDOUT 3.18.12.1:443",
    "read ECONNRESET",
    "An error occurred with our connection to Stripe (StripeConnectionError)",
    "Network error: socket hang up",
    "Stripe API error (status 502)",
    "statusCode: 503 Service Unavailable",
    "Charge ch_123 has already been refunded.",
    "Refund amount ($150.00) is greater than unrefunded amount on charge ($0.00)",
    // #4101: Stripe's answer to a reused key with other parameters - the first
    // request under it reached Stripe - as the worker records it, and wrapped.
    "Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than 'guest_accept_refund_bk_mod_txn_4000' if you meant to execute a different request.",
    "Refund failed after $10.00 was refunded and recorded: Keys for idempotent requests can only be used with the same parameters they were first used with.",
    "idempotency_error",
  ])("%s", (lastError) => {
    expect(lastErrorSuggestsStripeMayHaveRefunded(lastError)).toBe(true);
  });

  it.each([
    null,
    "",
    "Stripe: card_declined",
    "Your card has insufficient funds.",
    // F5: an amount is not a server error.
    "Refund of $500.00 failed: card_declined",
    "Refund of 512 cents declined",
    // A different request error is not a sign the refund went through.
    "Invalid request: parameters missing",
  ])(
    "not %s",
    (lastError) => {
      expect(lastErrorSuggestsStripeMayHaveRefunded(lastError)).toBe(false);
    },
  );
});

describe("#3924 round 4 (M2): the close's record is told apart by kind and key, never by wording", () => {
  it("is a paid-another-way record, and a non-cancellation hand-back the cancellation readers leave out", async () => {
    const {
      cardRefundPaidAnotherWayOccurrenceKey,
      isCardRefundPaidAnotherWayTask,
      isNonCancellationHandBackTask,
      NOT_NON_CANCELLATION_HAND_BACK_WHERE,
      paidAnotherWayCloseXeroNote,
      paymentRecoveryOperationIdOfPaidAnotherWay,
    } = await import("@/lib/manual-refund-task-settlement-rules");
    const record = {
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote: "now" }),
    };
    const unnoted = {
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote: "none" }),
    };
    const afterReceipt = {
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote: "after-receipt" }),
    };

    expect(record.occurrenceKey).toBe("card-refund-paid-another-way:op-1");
    expect(unnoted.occurrenceKey).toBe("card-refund-paid-another-way:op-1:no-xero-note");
    expect(afterReceipt.occurrenceKey).toBe("card-refund-paid-another-way:op-1:note-after-receipt");
    // Rounds 5 and 6: the key records how the close's note is raised; all three name the operation.
    expect(paidAnotherWayCloseXeroNote(record)).toBe("now");
    expect(paidAnotherWayCloseXeroNote(unnoted)).toBe("none");
    expect(paidAnotherWayCloseXeroNote(afterReceipt)).toBe("after-receipt");
    expect(paymentRecoveryOperationIdOfPaidAnotherWay(unnoted)).toBe("op-1");
    expect(paymentRecoveryOperationIdOfPaidAnotherWay(afterReceipt)).toBe("op-1");
    expect(isCardRefundPaidAnotherWayTask(unnoted)).toBe(true);
    expect(isCardRefundPaidAnotherWayTask(afterReceipt)).toBe(true);
    expect(paidAnotherWayCloseXeroNote({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null })).toBeNull();
    // A key that is only a suffix names no operation.
    expect(
      paymentRecoveryOperationIdOfPaidAnotherWay({
        kind: "CANCELLED_BOOKING_HAND_BACK",
        occurrenceKey: "card-refund-paid-another-way::note-after-receipt",
      }),
    ).toBeNull();
    expect(isCardRefundPaidAnotherWayTask(record)).toBe(true);
    expect(isNonCancellationHandBackTask(record)).toBe(true);
    expect(paymentRecoveryOperationIdOfPaidAnotherWay(record)).toBe("op-1");
    expect(JSON.stringify(NOT_NON_CANCELLATION_HAND_BACK_WHERE)).toContain("card-refund-paid-another-way:");
    // A cancellation's own hand-back (no key) and another kind with the key are not.
    expect(isCardRefundPaidAnotherWayTask({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null })).toBe(false);
    expect(isCardRefundPaidAnotherWayTask({ kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: record.occurrenceKey })).toBe(false);
    expect(paymentRecoveryOperationIdOfPaidAnotherWay({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "edit-refund-hand-back:m" })).toBeNull();
  });

  it("#5267: an old whole-group close writes one record per joiner, each its own key naming the one row it closed", async () => {
    const {
      cardRefundPaidAnotherWayOccurrenceKey,
      paidAnotherWayCloseXeroNote,
      paymentRecoveryOperationIdOfPaidAnotherWay,
    } = await import("@/lib/manual-refund-task-settlement-rules");
    const child = (bookingId: string, xeroRefundNote: "now" | "none") => ({
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote, childBookingId: bookingId }),
    });
    const noted = child("child-a", "now");
    const unnoted = child("child-b", "none");

    expect(noted.occurrenceKey).toBe("card-refund-paid-another-way:op-1:child:child-a");
    expect(unnoted.occurrenceKey).toBe("card-refund-paid-another-way:op-1:child:child-b:no-xero-note");
    // Unique per joiner, and never the row's own whole-row key.
    expect(new Set([noted.occurrenceKey, child("child-b", "now").occurrenceKey, cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote: "now" })]).size).toBe(3);
    expect(paymentRecoveryOperationIdOfPaidAnotherWay(noted)).toBe("op-1");
    expect(paymentRecoveryOperationIdOfPaidAnotherWay(unnoted)).toBe("op-1");
    expect(paidAnotherWayCloseXeroNote(noted)).toBe("now");
    expect(paidAnotherWayCloseXeroNote(unnoted)).toBe("none");
    // A child segment naming no row names no operation.
    expect(paymentRecoveryOperationIdOfPaidAnotherWay({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way::child:child-a" })).toBeNull();
  });
});

// ALP-1347: which cents those refunds are then marked with is `card-refund-left-to-refunds.test.ts`.
describe("a part close that leaves out what a Stripe refund may have paid", () => {
  // $150.00 owed, $50.00 of which re_h may have paid.
  const spare = { cents: 5_000, centsByRefund: new Map([["re_h", 5_000]]), paidByAnAnswer: false };
  const leaves = (amountCents: number, { mayHavePaid = 5_000, rest = "club-keeps" as PaidBackRestChoice, paidByRefund = 5_000 } = {}) => {
    warned.spare.mockResolvedValue(spare);
    warned.leave.mockImplementationOnce(async (_tx, _journal, { locked: { operation: before }, readLocked }) => {
      const marked = deadOperation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000 - paidByRefund }, { paymentTransactionId: "txn-1", amountCents: paidByRefund, madeRefundId: "re_h" }] });
      mocks.findOperation.mockResolvedValue(marked);
      const made = { stripeRefundId: "re_h", paymentTransactionId: "txn-1", amountCents: paidByRefund, status: "succeeded", createdAt: CREATED, stripeCreatedAt: CREATED };
      mocks.findPayment.mockResolvedValue(payment(marked, { refunds: [made], refundedAmountCents: paidByRefund }));
      const locked = await readLocked();
      return { locked, owed: deadCardRefundStillOwed(locked.payment, locked.operation.id), markedCents: paidByRefund, planBefore: before.allocationPlan };
    });
    return closeCardRefundPaidAnotherWay({ operationId: "op-1", amountCents, paidBack: "partial", rest, expectedOwedCents: 15_000, expectedMayHavePaidCents: mayHavePaid, note: "Bank", actingMemberId: "treasurer-1" });
  };
  const recordOf = () => (mocks.createRecord.mock.calls[0]![0] as { data: { amountCents: number; raisedAmountCents: number; reason: string } }).data;
  afterEach(() => {
    warned.spare.mockResolvedValue(null);
    warned.leave.mockReset();
    warned.leave.mockResolvedValue(null);
  });

  it("MUTATION: closes in full what those refunds did not pay, and nothing is kept", async () => {
    expect(await leaves(10_000)).toMatchObject({ paidBack: "full", rest: null, owedCents: 10_000, amountCents: 10_000 });
    expect(warned.leave).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ spare, ownCents: 15_000, bankCents: 10_000 }));
    expect(recordOf()).toMatchObject({ amountCents: 10_000, raisedAmountCents: 10_000, reason: expect.stringContaining("paid back in full") });
    // The claim is on the row as it stands once marked, and its words no longer say that refund paid what was left out.
    expect(mocks.claim).toHaveBeenLastCalledWith({ where: expect.objectContaining({ allocationPlan: { equals: expect.arrayContaining([expect.objectContaining({ madeRefundId: "re_h" })]) } }), data: expect.objectContaining({ lastError: PAID_ANOTHER_WAY_MARKER }) });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ paidBack: "full", rest: null, paidByStripeRefundsCents: 5_000, noLongerOwedCents: 0 }) }), expect.anything());
  });

  it("MUTATION: what is left beyond that is kept by the club, as chosen", async () => {
    expect(await leaves(8_000)).toMatchObject({ paidBack: "partial", rest: "club-keeps", owedCents: 10_000 });
    expect(recordOf()).toMatchObject({ amountCents: 8_000, raisedAmountCents: 10_000, reason: expect.stringContaining("the club keeps the rest") });
  });

  it("MUTATION: still reverses the card note of a failed refund whose re-send the warned refund paid whole, which names it no longer once marked", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 10_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000, failedRefundIds: ["re_old"] }] }));
    mocks.noteCoverageCents.mockResolvedValueOnce(9_000);
    mocks.noteEligibleCashCents.mockResolvedValueOnce(4_000);
    expect((await leaves(10_000)).xeroQueued).toBe("stripe-reversal-and-bank-note");
    expect(mocks.enqueueReversal).toHaveBeenCalledWith(expect.objectContaining({ amountCents: 5_000 }));
  });

  it("MUTATION: not asked where the rest stays owed, or the app warned of nothing", async () => {
    await leaves(10_000, { rest: "still-owed" });
    expect(warned.leave).not.toHaveBeenCalled();
    warned.leave.mockReset();
    // The payment holds $90.00 of the $150.00, so what the refund may have paid is left out of that figure already.
    warned.spare.mockResolvedValue(spare);
    mocks.findPayment.mockResolvedValue(payment(deadOperation(), { amountCents: 9_000 }));
    await closeCardRefundPaidAnotherWay({ operationId: "op-1", amountCents: 8_000, paidBack: "partial", rest: "club-keeps", expectedOwedCents: 9_000, note: "Bank", actingMemberId: "treasurer-1" });
    expect(warned.leave).not.toHaveBeenCalled();
  });
});
