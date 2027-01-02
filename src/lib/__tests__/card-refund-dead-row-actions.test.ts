// #4368 (owner decision, 25 Oct 2026: "build as shown in the mock-up"): the
// two settlements of a card refund Stripe gave up on that record no money -
// "Nothing left owed" and "Try the card again". The order of the writes is the
// safety property, so the transaction client records every call in one list.
// The real-PostgreSQL races are `card-refund-dead-row-actions.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

const mocks = vi.hoisted(() => ({
  findOperation: vi.fn(),
  claim: vi.fn(),
  findPayment: vi.fn(),
  findBooking: vi.fn(),
  createAuditLog: vi.fn(),
  // #4368 review B: the re-arm's unlocked read of the row's charges, and Stripe's refunds on them.
  preReadOperation: vi.fn(),
  preReadCharges: vi.fn(),
  listRefunds: vi.fn<(intent: string, options?: unknown) => Promise<unknown[]>>(),
  // #4368 review S1: a superseded intent's charge, read under the Payment row.
  findCharge: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/stripe", () => ({
  listRefundsForPaymentIntent: (intent: string, options?: unknown) => {
    calls.push("stripe-list");
    return mocks.listRefunds(intent, options);
  },
}));
vi.mock("@/lib/payment-transactions", () => ({
  lockPaymentForRefundedTotal: () => {
    calls.push("lock-payment-row");
    return Promise.resolve();
  },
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
    },
    payment: {
      findUnique: (...args: unknown[]) => {
        calls.push("read-payment");
        return mocks.findPayment(...args);
      },
    },
    booking: { findUnique: (...args: unknown[]) => mocks.findBooking(...args) },
    paymentTransaction: {
      findUnique: (...args: unknown[]) => {
        calls.push("read-charge");
        return mocks.findCharge(...args);
      },
      findMany: () => [],
    },
  };
  return {
    prisma: {
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      // Unlocked, before the transaction: the re-arm's read of the charges it would refund (review B).
      paymentRecoveryOperation: { findUnique: (...args: unknown[]) => mocks.preReadOperation(...args) },
      paymentTransaction: { findMany: (...args: unknown[]) => mocks.preReadCharges(...args) },
    },
  };
});

import {
  closeCardRefundNothingLeftOwed,
  DeadCardRefundActionError,
  NOTHING_LEFT_OWED_MARKER,
  releasedByAnswerAbout,
  tryDeadCardRefundAgain,
} from "@/lib/card-refund-dead-row-actions";
import { SUPERSEDED_CHARGE_GAP_HINT, SUPERSEDED_PAYMENT_SHORT_HINT } from "@/lib/card-refund-repair-copy";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { deadCardRefundStillOwed, deadCardRefundOperationWhere, failedLaterRefusal, paidAnotherWayRefusal, laterStripeRefundsCovering, supersededCloseFillsItsCharge, tryCardAgainRefusal } from "@/lib/card-refund-dead-row";
import { buildCardRefundStillOwedRecoveryKey, cardRefundOperationRefundMetadata } from "@/lib/payment-recovery-keys";
import { alsoHeldOn, APP_REFUND_HOLD_REASON, handMadeRefundsToCheckIn, heldAgainAfterUndo, heldAgainWords, madeOutsideAppSentence, OFFICER_MAY_HAVE_PAID, TOLD_TO_PAY_BY_BANK, toldToPayByBank, REFUNDS_BEYOND_DEBTS_HOLD_REASON, refundsToCheckIn, refundsToCheckSentence, releasedByAnswersAbout, STRIPE_MAY_HAVE_REFUNDED_BEFORE, STILL_SENT_AFTER_ASKING, stoppedOnlyToAsk, UNEXPLAINED_REFUND_HOLD_REASON, unexplainedRefundsIn } from "@/lib/card-refund-hold-refunds";
import { isOwnUnstampedCardRefund } from "@/lib/open-card-refund-owed";
import { rearmedPaymentRecoveryOperationData } from "@/lib/payment-recovery-constants";

const CREATED = new Date("2026-06-20T00:00:00.000Z");
const PLAN = [{ paymentTransactionId: "txn-1", amountCents: 15_000 }];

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
    allocationPlan: PLAN,
    amountCents: 15_000,
    createdAt: CREATED,
    succeededAt: null as Date | null,
    lastError: "Stripe: card_declined",
    ...overrides,
  };
}

/** A cancelled $200.00 card booking whose $150.00 refund Stripe gave up on. */
function payment(operations: unknown[] = [deadOperation()], overrides: Record<string, unknown> = {}) {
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
    recoveryOperations: operations,
    refunds: [],
    booking: {
      deletedAt: null,
      status: "CANCELLED",
      creditsApplied: [],
      creditsFromCancellation: [],
      manualRefundTasks: [],
      organiserSettled: false,
      parentBookingId: null,
    },
    ...overrides,
  };
}

/** The same payment once a later Stripe refund of the whole $150.00 has been recorded on its charge. */
const LATER_REFUND = {
  stripeRefundId: "re_later_1",
  paymentTransactionId: "txn-1",
  amountCents: 15_000,
  status: "succeeded",
  createdAt: new Date("2026-06-25T00:00:00.000Z"),
  stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z"),
};
const coveredPayment = (refunds: unknown[] = [LATER_REFUND]) =>
  payment([deadOperation()], { refundedAmountCents: 15_000, status: "PARTIALLY_REFUNDED", refunds });

const nothingLeftOwed = (expectedStripeRefundIds: string[] = ["re_later_1"]) =>
  closeCardRefundNothingLeftOwed({ operationId: "op-1", expectedStripeRefundIds, actingMemberId: "treasurer-1" });
const tryAgain = (expectedOwedCents = 15_000) =>
  tryDeadCardRefundAgain({ operationId: "op-1", expectedOwedCents, actingMemberId: "treasurer-1" });

async function refusal(promise: Promise<unknown>): Promise<DeadCardRefundActionError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(DeadCardRefundActionError);
  return error as DeadCardRefundActionError;
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  mocks.findOperation.mockResolvedValue(deadOperation());
  mocks.findPayment.mockResolvedValue(payment());
  mocks.findBooking.mockResolvedValue({ id: "b-1", memberId: "member-1" });
  mocks.claim.mockResolvedValue({ count: 1 });
  mocks.createAuditLog.mockResolvedValue(undefined);
  mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: null, allocationPlan: PLAN });
  mocks.preReadCharges.mockResolvedValue([{ stripePaymentIntentId: "pi_1" }]);
  mocks.listRefunds.mockResolvedValue([]);
});

describe("the locks both actions take (INV-LOCK-001/002)", () => {
  it.each([
    ["Nothing left owed", () => nothingLeftOwed(), coveredPayment()],
    ["Try the card again", () => tryAgain(), payment()],
  ] as const)("MUTATION: %s takes lock(1), re-reads the row, locks the Payment row BEFORE reading it, then claims and audits", async (_label, act, read) => {
    mocks.findPayment.mockResolvedValue(read);
    await act();
    expect(calls.filter((call) => call !== "stripe-list")).toEqual(["lock(1)", "read-operation", "lock-payment-row", "read-payment", "claim", "audit"]);
  });

  it("MUTATION (review B): the re-arm reads Stripe's refunds on the row's charges before it takes any lock - never under them", async () => {
    await tryAgain();
    expect(calls).toEqual(["stripe-list", "lock(1)", "read-operation", "lock-payment-row", "read-payment", "claim", "audit"]);
    expect(mocks.listRefunds).toHaveBeenCalledWith("pi_1", { timeoutMs: 10_000, singlePage: true });
  });
});

describe("Nothing left owed", () => {
  beforeEach(() => mocks.findPayment.mockResolvedValue(coveredPayment()));

  it("MUTATION: claims only a dead row on the plan read, to SUCCEEDED with its marker and no retry - and moves no money", async () => {
    const result = await nothingLeftOwed();
    expect(mocks.claim).toHaveBeenCalledWith({
      where: { id: "op-1", ...deadCardRefundOperationWhere, allocationPlan: { equals: PLAN } },
      data: {
        status: "SUCCEEDED",
        succeededAt: expect.any(Date),
        nextRetryAt: null,
        processingStartedAt: null,
        lastError: NOTHING_LEFT_OWED_MARKER,
        // #5535 (INV-PAY-147): the mark that says this debt used that refund.
        allocationPlan: [{ ...PLAN[0], madeRefundId: "re_later_1" }],
      },
    });
    expect(result.coveredBy).toEqual([{ stripeRefundId: "re_later_1", amountCents: 15_000, madeAt: "2026-06-25T00:00:00.000Z" }]);
    // No allocation, no record, no ledger line, no journal, no Xero: the transaction client has nothing else.
    expect(calls).not.toContain("allocate");
  });

  describe("the marks the close writes (#5535, INV-PAY-147)", () => {
    const LATER_REFUND_2 = { ...LATER_REFUND, stripeRefundId: "re_later_2", createdAt: new Date("2026-06-26T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-26T00:00:00.000Z") };
    /** Closes a row on this plan and these refunds, and returns the plan the claim wrote, or undefined when it left the plan alone. */
    async function planWritten(slices: Array<Record<string, unknown>>, refunds: unknown[], others: unknown[] = []) {
      const plan = slices.map((slice) => ({ ...PLAN[0], ...slice }));
      const operation = deadOperation({ allocationPlan: plan, amountCents: 15_000 * slices.length });
      mocks.findOperation.mockResolvedValue(operation);
      mocks.findPayment.mockResolvedValue(payment([operation, ...others], { amountCents: 60_000, refundedAmountCents: 15_000 * refunds.length, status: "PARTIALLY_REFUNDED", refunds }));
      await nothingLeftOwed(refunds.filter((refund) => !others.length || refund !== LATER_REFUND_2).map((refund) => (refund as typeof LATER_REFUND).stripeRefundId));
      return (mocks.claim.mock.calls[0]![0] as { data: { allocationPlan?: unknown } }).data.allocationPlan;
    }

    it("each of two equal slices with its own refund", async () => {
      expect(await planWritten([{}, {}], [LATER_REFUND, LATER_REFUND_2])).toEqual([
        { ...PLAN[0], madeRefundId: "re_later_1" },
        { ...PLAN[0], madeRefundId: "re_later_2" },
      ]);
    });
    it("MUTATION: each debt of a row raised for a person with the one refund that paid them in one sum (ALP-1203)", async () => {
      const plan = [{ ...PLAN[0], amountCents: 9_000 }, { ...PLAN[0], amountCents: 6_000 }];
      const operation = deadOperation({ idempotencyKey: buildCardRefundStillOwedRecoveryKey("rec-1"), allocationPlan: plan });
      mocks.findOperation.mockResolvedValue(operation);
      mocks.findPayment.mockResolvedValue(payment([operation], { refundedAmountCents: 15_000, status: "PARTIALLY_REFUNDED", refunds: [LATER_REFUND] }));
      const { coveredBy } = await nothingLeftOwed();
      expect(coveredBy).toEqual([{ stripeRefundId: "re_later_1", amountCents: 15_000, madeAt: "2026-06-25T00:00:00.000Z" }]);
      expect((mocks.claim.mock.calls[0]![0] as { data: { allocationPlan?: unknown } }).data.allocationPlan).toEqual(plan.map((slice) => ({ ...slice, madeRefundId: "re_later_1" })));
    });
    it("never with a refund that fills another row", async () => {
      const other = deadOperation({ id: "op-2", idempotencyKey: "booking_cancel_refund_recovery_b-2", allocationPlan: [{ ...PLAN[0], madeRefundId: "re_later_2" }] });
      expect(await planWritten([{}], [LATER_REFUND, LATER_REFUND_2], [other])).toEqual([{ ...PLAN[0], madeRefundId: "re_later_1" }]);
    });
    it("leaves the plan alone when its slice is already marked", async () => {
      expect(await planWritten([{ madeRefundId: "re_later_1" }], [LATER_REFUND])).toBeUndefined();
    });
    it("MUTATION (#4312): never a slice sent again for a refund Stripe failed - its failure's note would cover this refund", async () => {
      expect(await planWritten([{ failedRefundIds: ["re_failed"] }], [LATER_REFUND])).toBeUndefined();
    });
  });

  it("MUTATION: audits the close under payment, naming the refund that covers it", async () => {
    await nothingLeftOwed();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.card-refund.nothing-left-owed",
        category: "payment",
        severity: "important",
        actorMemberId: "treasurer-1",
        subjectMemberId: "member-1",
        entityType: "PaymentRecoveryOperation",
        entityId: "op-1",
        summary: expect.stringContaining("re_later_1"),
        metadata: expect.objectContaining({ owedCents: 0, coveredBy: [expect.objectContaining({ stripeRefundId: "re_later_1" })] }),
      }),
      expect.anything(),
    );
  });

  it("MUTATION: refused while anything is owed, under the locks, before any claim", async () => {
    mocks.findPayment.mockResolvedValue(payment());
    const error = await refusal(nothingLeftOwed());
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/Something is owed on this card refund again/);
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("MUTATION (review C): a $0 off the payment's cap alone - its own slice unsent - names nothing and is refused, for a developer", async () => {
    // The payment holds nothing more, so the row owes $0 - but the only refund was made the day before it was raised.
    mocks.findPayment.mockResolvedValue(
      payment([deadOperation()], {
        refundedAmountCents: 20_000,
        status: "REFUNDED",
        refunds: [{ ...LATER_REFUND, amountCents: 20_000, stripeCreatedAt: new Date("2026-06-19T00:00:00.000Z"), createdAt: new Date("2026-06-19T00:00:00.000Z") }],
      }),
    );
    const error = await refusal(nothingLeftOwed());
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/No Stripe refund on this payment is matched to this card refund/);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION (review C): a row part paid by its matched refund, the rest unsent but capped to $0, names nothing and is refused", async () => {
    // Two slices: the first filled by a refund matched to it, the second still unsent - and the payment holds nothing more.
    const twoSlices = deadOperation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_500 }, { paymentTransactionId: "txn-2", amountCents: 7_500 }] });
    mocks.findOperation.mockResolvedValue(twoSlices);
    const read = payment([twoSlices], {
      refundedAmountCents: 20_000,
      status: "REFUNDED",
      refunds: [{ ...LATER_REFUND, amountCents: 7_500 }],
    });
    expect(laterStripeRefundsCovering(read as never, "op-1")).toEqual([]);
    mocks.findPayment.mockResolvedValue(read);
    await expect(nothingLeftOwed(["re_later_1"])).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/No Stripe refund on this payment is matched/) });
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION (review C): names only the refunds the attribution gives this row, never another later refund on the payment", async () => {
    // A second later refund, of another amount, fills no slice of this row: it is not named.
    const other = { ...LATER_REFUND, stripeRefundId: "re_other_door", amountCents: 1_000 };
    const read = coveredPayment([LATER_REFUND, other]);
    expect(laterStripeRefundsCovering(read as never, "op-1").map((refund) => refund.stripeRefundId)).toEqual(["re_later_1"]);
    mocks.findPayment.mockResolvedValue(read);
    await expect(nothingLeftOwed(["re_later_1", "re_other_door"])).rejects.toMatchObject({ status: 409 });
    expect((await nothingLeftOwed(["re_later_1"])).coveredBy.map((refund) => refund.stripeRefundId)).toEqual(["re_later_1"]);
  });

  it("MUTATION: refused when a refund that no longer counts is the only cover", async () => {
    mocks.findPayment.mockResolvedValue(
      payment([deadOperation()], { refundedAmountCents: 20_000, status: "REFUNDED", refunds: [{ ...LATER_REFUND, status: "failed" }] }),
    );
    const error = await refusal(nothingLeftOwed());
    expect(error.message).toMatch(/No Stripe refund on this payment is matched/);
  });

  it("MUTATION: refused when the refunds it names are not the ones under the locks", async () => {
    const error = await refusal(nothingLeftOwed(["re_someone_else"]));
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/Stripe refunds on this payment changed/);
    const more = await refusal(nothingLeftOwed(["re_later_1", "re_later_2"]));
    expect(more.message).toMatch(/Stripe refunds on this payment changed/);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("refuses naming no refund, or one twice, before any lock", async () => {
    expect((await refusal(nothingLeftOwed([]))).status).toBe(400);
    expect((await refusal(nothingLeftOwed(["re_later_1", "re_later_1"]))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("MUTATION: a lost claim writes nothing and says the row changed", async () => {
    mocks.claim.mockResolvedValue({ count: 0 });
    const error = await refusal(nothingLeftOwed());
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/changed while you were settling it/);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });
});

describe("Try the card again (decision 5)", () => {
  it("MUTATION: re-arms with the shared re-arm data, claimed only on a dead row on the plan read", async () => {
    const result = await tryAgain();
    expect(mocks.claim).toHaveBeenCalledWith({
      where: { id: "op-1", ...deadCardRefundOperationWhere, allocationPlan: { equals: PLAN } },
      data: rearmedPaymentRecoveryOperationData(expect.any(Date) as unknown as Date),
    });
    expect(mocks.claim.mock.calls[0]?.[0]).toMatchObject({ data: { status: "PENDING", attempts: 0, lastError: null, processingStartedAt: null, succeededAt: null } });
    expect(result).toEqual({ operationId: "op-1", bookingId: "b-1", paymentId: "p-1", owedCents: 15_000, sendAt: new Date() });
  });

  it("MUTATION: asks for the rest of a refund an answer cut no sooner than 30 minutes after the row last changed (ALP-1203)", async () => {
    const updatedAt = new Date(Date.now() - 10 * 60_000);
    const due = new Date(updatedAt.getTime() + 30 * 60_000);
    const cut = PLAN.map((slice) => ({ ...slice, cutFrom: [{ paymentTransactionId: slice.paymentTransactionId, amountCents: 20_000, stripeKey: ["whole", "20000"].join("_") }] }));
    mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: null, allocationPlan: cut });
    mocks.findOperation.mockResolvedValue(deadOperation({ allocationPlan: cut, updatedAt }));
    mocks.findPayment.mockResolvedValue(payment([deadOperation({ allocationPlan: cut, updatedAt })]));
    expect(await tryAgain()).toMatchObject({ sendAt: due });
    expect(mocks.claim).toHaveBeenCalledWith(expect.objectContaining({ data: rearmedPaymentRecoveryOperationData(due) }));
  });

  it("MUTATION: audits it under payment, keeping what the row said before", async () => {
    await tryAgain();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "booking-payment.card-refund.try-card-again",
        category: "payment",
        severity: "important",
        actorMemberId: "treasurer-1",
        entityId: "op-1",
        metadata: expect.objectContaining({ owedCents: 15_000, previousAttempts: 5, previousStatus: "FAILED", previousLastError: "Stripe: card_declined" }),
      }),
      expect.anything(),
    );
  });

  // ALP-1203 (`INV-PAY-190`): the Undo of an answer finds what it let go by this entry, tried since or not.
  it("MUTATION: finds the rows an answer put back by their last such entry, and no other row", async () => {
    const entry = (entityId: string, ...ids: string[]) => ({ entityId, metadata: ids.length > 0 ? { releasedByStripeRefundIds: ids } : { owedCents: 1 } });
    const findMany = vi.fn(async () => [entry("op-1", "re_x", "re_y"), entry("op-2", "re_x"), entry("op-3", "re_z"), entry("op-2"), { entityId: "op-4", metadata: null }]);
    expect(await releasedByAnswerAbout({ auditLog: { findMany } } as never, ["op-1", "op-2", "op-3", "op-4", "op-5"], "re_x")).toEqual(new Map([["op-1", { onlyAsked: false }]]));
    // The entry says too where the app had stopped it only to ask, which outlives a try (ALP-1242).
    findMany.mockResolvedValue([{ entityId: "op-1", metadata: { releasedByStripeRefundIds: ["re_x"], stoppedOnlyToAsk: true } }] as never);
    expect(await releasedByAnswerAbout({ auditLog: { findMany } } as never, ["op-1"], "re_x")).toEqual(new Map([["op-1", { onlyAsked: true }]]));
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { action: "booking-payment.card-refund.try-card-again", entityType: "PaymentRecoveryOperation", entityId: { in: ["op-1", "op-2", "op-3", "op-4", "op-5"] } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }));
  });

  it("MUTATION: a closed row is never re-armed - and neither is one already being tried", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ status: "SUCCEEDED" }));
    const closed = await refusal(tryAgain());
    expect(closed.status).toBe(409);
    expect(closed.message).toBe("This card refund has already been closed.");
    mocks.findOperation.mockResolvedValue(deadOperation({ status: "PENDING", attempts: 0 }));
    expect((await refusal(tryAgain())).message).toMatch(/being tried again/);
    expect(calls).not.toContain("lock-payment-row");
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION: never an organiser child's refund or a group settlement's - their executors skip the Stripe check", async () => {
    mocks.findOperation.mockResolvedValue(deadOperation({ idempotencyKey: "organiser_child_refund_mod_m1" }));
    expect((await refusal(tryAgain())).status).toBe(409);
    mocks.findOperation.mockResolvedValue(deadOperation({ idempotencyKey: "group_settlement_refund_recovery_s1" }));
    expect((await refusal(tryAgain())).status).toBe(409);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION: refused when the owed figure moved since the dialog opened", async () => {
    const error = await refusal(tryAgain(14_000));
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/changed since you opened it/);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("refuses an owed figure of nothing before any lock", async () => {
    expect((await refusal(tryAgain(0))).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("MUTATION: a lost claim writes nothing", async () => {
    mocks.claim.mockResolvedValue({ count: 0 });
    expect((await refusal(tryAgain())).status).toBe(409);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("MUTATION: #4492: refused while a refund Stripe failed later is open on the same payment, under the locks", async () => {
    const failedLater = deadOperation({ id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status: "PENDING", attempts: 0, nextRetryAt: CREATED });
    mocks.findPayment.mockResolvedValue(payment([deadOperation(), failedLater], { amountCents: 40_000 }));
    const error = await refusal(tryAgain());
    expect(error.status).toBe(409);
    expect(error.message).toMatch(/failed later is on this payment/);
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  describe("review B: a refund this row's own request made that Stripe holds and nothing here accounts for", () => {
    /** A refund on the row's charge, as Stripe lists it: this row's door metadata unless a case says otherwise. */
    const listed = (overrides: Record<string, unknown> = {}) => ({
      id: "re_lost_answer",
      object: "refund",
      amount: 15_000,
      status: "succeeded",
      payment_intent: "pi_1",
      metadata: cardRefundOperationRefundMetadata(deadOperation()),
      ...overrides,
    });

    it("MUTATION: one with no slice key, counted, adopted by no slice and attributed to none, refuses the re-arm", async () => {
      mocks.listRefunds.mockResolvedValue([listed()]);
      const error = await refusal(tryAgain());
      expect(error.status).toBe(409);
      expect(error.message).toMatch(/Stripe holds a refund made by this booking's same kind of refund \(re_lost_answer\)/);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it.each([
      ["it carries a slice key (the runner adopts it)", { metadata: { ...cardRefundOperationRefundMetadata(deadOperation()), refundSliceKey: "k" } }],
      ["another door made it (other metadata)", { metadata: { bookingId: "b-1", reason: "something_else" } }],
      ["it failed (no money went back)", { status: "failed" }],
      ["it is on another intent", { payment_intent: "pi_other" }],
    ])("MUTATION: allowed when %s", async (_label, overrides) => {
      mocks.listRefunds.mockResolvedValue([listed(overrides)]);
      await expect(tryAgain()).resolves.toMatchObject({ operationId: "op-1" });
    });

    it("MUTATION (review F1): refused even when the owed figure's attribution matches it to a row - the runner sends by marks", async () => {
      // Recorded, and matched to this row's slice by the attribution, but never marked on it.
      mocks.listRefunds.mockResolvedValue([listed({ id: "re_later_1" })]);
      const twoSlices = deadOperation({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000 }, { paymentTransactionId: "txn-1", amountCents: 15_000 }], amountCents: 30_000 });
      mocks.findOperation.mockResolvedValue(twoSlices);
      mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: null, allocationPlan: twoSlices.allocationPlan });
      mocks.findPayment.mockResolvedValue(payment([twoSlices], { amountCents: 40_000, refundedAmountCents: 15_000, refunds: [LATER_REFUND] }));
      await expect(tryAgain()).rejects.toMatchObject({ status: 409 });
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION (review F1): refused when a sibling row of the same kind holds the attribution - only a mark clears it", async () => {
      // A later cancellation row of the same booking (same metadata), closed, whose slice the recorded refund matched -
      // never marked. This row's own figure and what its runner would send agree, so only the Stripe evidence refuses.
      const sibling = deadOperation({ id: "op-sibling", idempotencyKey: "booking_cancel_refund_recovery_b-1_second", status: "SUCCEEDED", attempts: 1, createdAt: new Date("2026-06-22T00:00:00.000Z") });
      mocks.findPayment.mockResolvedValue(payment([deadOperation(), sibling], { amountCents: 40_000, refundedAmountCents: 15_000, refunds: [LATER_REFUND] }));
      mocks.listRefunds.mockResolvedValue([listed({ id: "re_later_1" })]);
      const error = await refusal(tryAgain());
      expect(error.status).toBe(409);
      expect(error.message).toMatch(/this booking's same kind of refund \(re_later_1\)/);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION (review F4): refused when the plan Stripe was read for is not the one under the locks", async () => {
      mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: null, allocationPlan: [{ paymentTransactionId: "txn-9", amountCents: 15_000 }] });
      const error = await refusal(tryAgain());
      expect(error.status).toBe(409);
      expect(error.message).toMatch(/changed while you were settling it/);
      expect(mocks.claim).not.toHaveBeenCalled();
    });

    it("MUTATION: allowed when a slice of a row is marked with it", async () => {
      mocks.listRefunds.mockResolvedValue([listed()]);
      const marked = deadOperation({ id: "op-done", status: "SUCCEEDED", attempts: 1, idempotencyKey: "booking_modification_refund_m9", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000, madeRefundId: "re_lost_answer" }] });
      mocks.findPayment.mockResolvedValue(payment([deadOperation(), marked], { amountCents: 40_000 }));
      await expect(tryAgain()).resolves.toMatchObject({ operationId: "op-1" });
    });

    it("MUTATION: a Stripe list it cannot read in full refuses the re-arm before any lock", async () => {
      mocks.listRefunds.mockRejectedValue(new Error("Stripe refund preflight is incomplete"));
      const error = await refusal(tryAgain());
      expect(error.status).toBe(409);
      expect(error.message).toMatch(/could not be read just now/);
      expect(calls).toEqual(["stripe-list"]);
    });

    it("reads every charge of a legacy row with no plan", async () => {
      mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: null, allocationPlan: null });
      mocks.preReadCharges.mockResolvedValue([{ stripePaymentIntentId: "pi_1" }, { stripePaymentIntentId: "pi_2" }]);
      mocks.findOperation.mockResolvedValue(deadOperation({ allocationPlan: null }));
      await tryAgain().catch(() => undefined);
      expect(mocks.preReadCharges).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ paymentId: "p-1", source: "STRIPE" }) }));
      expect(mocks.listRefunds.mock.calls.map(([intent]) => intent)).toEqual(["pi_1", "pi_2"]);
    });
  });
});

describe("the words a card refund held on a hand-made refund keeps when they are written again (ALP-1242)", () => {
  const asks = `${refundsToCheckSentence(["re_2"])} ${UNEXPLAINED_REFUND_HOLD_REASON}`;
  const only = (lastError: string) => stoppedOnlyToAsk({ status: "FAILED", lastError });

  it("MUTATION: held again by an answer, it keeps the app's own refund, the debts taken together, that an officer may have paid it, and that Stripe may have made it: the app was not about to send it", () => {
    const again = (before: string) => heldAgainWords(asks, before, ["re_2"]);
    expect([again(asks), only(again(asks))]).toEqual([asks, true]);
    for (const kept of [APP_REFUND_HOLD_REASON, REFUNDS_BEYOND_DEBTS_HOLD_REASON, OFFICER_MAY_HAVE_PAID, STRIPE_MAY_HAVE_REFUNDED_BEFORE]) {
      const once = again(`${refundsToCheckSentence(["re_own", "re_2"])} ${kept}`);
      for (const text of [once, again(once)]) {
        expect(text.split(kept)).toHaveLength(2);
        expect(unexplainedRefundsIn(text)).toEqual(["re_2"]);
      }
    }
    expect([APP_REFUND_HOLD_REASON, REFUNDS_BEYOND_DEBTS_HOLD_REASON, OFFICER_MAY_HAVE_PAID].map((kept) => only(again(kept)))).toEqual([false, false, false]);
  });

  it("MUTATION: undone while it waits to be sent, it is held to ask again only where the app had stopped it only to ask", () => {
    for (const before of [releasedByAnswersAbout(["re_2"]), "Stripe: rate limited"]) {
      expect(only(heldAgainAfterUndo(before, "re_2", true))).toBe(true);
      expect(only(heldAgainAfterUndo(before, "re_2", false))).toBe(false);
    }
    // A try whose reply was lost: nothing sends it again, so its words do not say the app still will.
    const lost = heldAgainAfterUndo("Stripe: socket hang up", "re_2", true);
    expect([lost.includes(STRIPE_MAY_HAVE_REFUNDED_BEFORE), only(lost)]).toEqual([true, false]);
    const sibling = { id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status: "SUCCEEDED" };
    const row = { id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", idempotencyKey: "booking_modification_refund_m1", allocationPlan: null, paymentTransactionId: null, paymentIntentId: null };
    const refusal = (lastError: string) => failedLaterRefusal({ recoveryOperations: [sibling] } as never, { ...row, lastError } as never, { unsent: [], ownCents: 8_000, owedCents: 8_000 } as never, []);
    expect(refusal(heldAgainAfterUndo(null, "re_2", true))).toBe(STILL_SENT_AFTER_ASKING);
    expect(refusal(lost)).toContain("Work out what the member is still short");
  });

  it("MUTATION: beside a failed refund, Paid another way closes one the payment holds too little to send, once that refund has gone back", () => {
    const row = { id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", idempotencyKey: "booking_modification_refund_m1", allocationPlan: null, paymentTransactionId: null, paymentIntentId: null, lastError: asks };
    const refusal = (status: string, owedCents: number) =>
      failedLaterRefusal({ recoveryOperations: [{ id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status }] } as never, row as never, { unsent: [], ownCents: 8_000, owedCents } as never, []);
    expect([refusal("SUCCEEDED", 6_000), refusal("SUCCEEDED", 8_000), refusal("PENDING", 8_000)]).toEqual([null, STILL_SENT_AFTER_ASKING, STILL_SENT_AFTER_ASKING]);
    for (const status of ["PENDING", "FAILED", "PROCESSING"]) expect(refusal(status, 6_000)).toContain("Settle that one first. Then close this row with Paid another way");
  });

  it("MUTATION: nobody is sent to pay a replaced payment's refund by bank for less than the whole of it, which that close refuses: it names the procedure for what is short", () => {
    const row = { id: "op-1", type: "REFUND_SUPERSEDED_PAYMENT", status: "FAILED", paymentId: "p-1", idempotencyKey: "refund_superseded_payment_pi_old", allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 55_000 }], paymentTransactionId: "txn-old", paymentIntentId: null };
    for (const status of ["PENDING", "SUCCEEDED"]) {
      const refusal = (chargeHolds: number, owedCents: number, lastError = asks) => failedLaterRefusal(
        { recoveryOperations: [{ id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status }] } as never,
        { ...row, lastError, paymentTransaction: { paymentId: "p-1", amountCents: 60_000, refundedAmountCents: 60_000 - chargeHolds } } as never,
        { unsent: [], ownCents: 55_000, owedCents } as never, []);
      const noBank = "it closes only whole, so do not pay it by bank.";
      // $350.00 in the payment, under both the refund's $550.00 and what its charge holds: lowering the refund to the charge would not settle it.
      for (const short of [refusal(55_000, 35_000), refusal(40_000, 35_000), refusal(40_000, 39_999)]) {
        expect(short).toContain(`${noBank} ${SUPERSEDED_PAYMENT_SHORT_HINT}`);
      }
      // The charge is short, by $200.00 or more, and the payment holds no less than it: lowering the refund to the charge settles both.
      for (const short of [refusal(35_000, 35_000), refusal(30_000, 35_000), refusal(35_000, 55_000, `${asks} ${TOLD_TO_PAY_BY_BANK}`)]) {
        expect(short).toContain(`${noBank} ${SUPERSEDED_CHARGE_GAP_HINT}`);
      }
      expect(refusal(55_000, 55_000)).toBe(STILL_SENT_AFTER_ASKING);
    }
  });

  it("MUTATION: once an officer was told to pay one by bank, that is how it closes, and the card is never tried again, however much room comes back", () => {
    const row = { id: "op-1", type: "REFUND_BOOKING_MODIFICATION", status: "FAILED", paymentId: "p-1", amountCents: 8_000, idempotencyKey: "booking_modification_refund_m1", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], paymentTransactionId: null, paymentIntentId: null };
    const said = `${asks} ${TOLD_TO_PAY_BY_BANK}`;
    const owed = { unsent: [], ownCents: 8_000, owedCents: 8_000 } as never;
    const beside = (...others: object[]) => ({ recoveryOperations: others, refunds: [], dashboardRefundAnswers: [] }) as never;
    const back = { id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status: "SUCCEEDED" };
    expect(tryCardAgainRefusal(beside(), { ...row, lastError: asks }, owed)).toBeNull();
    expect(tryCardAgainRefusal(beside(), { ...row, lastError: said }, owed)).toBe("An officer was told to pay this another way, so the card cannot be tried again. Settle it with Paid another way.");
    expect(failedLaterRefusal(beside(back), { ...row, lastError: said } as never, owed, [])).toBeNull();
    expect(failedLaterRefusal(beside({ ...back, status: "PENDING" }), { ...row, lastError: said } as never, owed, [])).toContain("Settle that one first");
    // Another hold on top of it says more, and keeps that it was said.
    const again = heldAgainWords(`${asks} Another reason.`, said, ["re_2"]);
    expect([again.split(TOLD_TO_PAY_BY_BANK).length, toldToPayByBank({ status: "FAILED", lastError: again }), only(again)]).toEqual([2, true, false]);
    const held = `${said} ${APP_REFUND_HOLD_REASON}`;
    expect(toldToPayByBank({ status: "FAILED", lastError: held })).toBe(false);
    expect(tryCardAgainRefusal(beside(), { ...row, lastError: held }, owed)).toContain("An officer was told to pay this another way");
  });

  it("MUTATION: a replaced payment's refund held on one nobody can explain owes what its charge has left, unless that charge paid another debt; no other hold changes the figure", () => {
    const S = { id: "op-s", type: "REFUND_SUPERSEDED_PAYMENT", status: "FAILED", attempts: 5, idempotencyKey: "refund_superseded_payment_pi_old", stripeKeyPrefix: null, bookingId: "b-1", paymentId: "p-1", paymentIntentId: "pi_old",
      paymentTransactionId: "txn-old", amountCents: 60_000, allocationPlan: null, createdAt: new Date(9_000), succeededAt: null, lastError: asks, paymentTransaction: { paymentId: "p-1", amountCents: 60_000, refundedAmountCents: 10_000 } };
    const early = { stripeRefundId: "re_early", paymentTransactionId: "txn-old", amountCents: 10_000, status: "succeeded", createdAt: new Date(0), stripeCreatedAt: new Date(0) };
    const paidByIt = { ...S, id: "op-a", type: "REFUND_BOOKING_MODIFICATION", status: "SUCCEEDED", idempotencyKey: "booking_modification_refund_m2", paymentTransactionId: null, paymentTransaction: null, amountCents: 10_000, lastError: null,
      createdAt: new Date(0), succeededAt: new Date(1_000), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 10_000, madeRefundId: "re_early" }] };
    const owes = (over: object = {}, others: object[] = [], refunds: object[] = [early]) => {
      const { ownCents, owedCents, unsent } = deadCardRefundStillOwed({
        id: "p-1", bookingId: "b-1", xeroInvoiceId: null, source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 120_000, refundedAmountCents: 15_000, additionalAmountCents: 0, additionalPaymentStatus: null, _count: { transactions: 2 }, transactions: [],
        recoveryOperations: [{ ...S, ...over }, ...others], refunds, dashboardRefundAnswers: [],
        booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
      } as never, "op-s");
      return [ownCents, owedCents, unsent[0]!.amountCents];
    };
    expect(owes()).toEqual([50_000, 50_000, 50_000]);
    expect(owes({}, [paidByIt])).toEqual([60_000, 60_000, 60_000]);
    // Counted toward another row by its amount, though no slice is marked with it; or gone back another way than by card, as a bank close records.
    const byAmount = { ...paidByIt, idempotencyKey: "booking_modification_refund_m3", createdAt: new Date(-1_000), succeededAt: new Date(1_000), allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 10_000 }] };
    expect(owes({}, [byAmount])).toEqual([60_000, 60_000, 60_000]);
    expect(owes({}, [], [])).toEqual([60_000, 60_000, 60_000]);
    expect(owes({ lastError: "Stripe: card_declined" })).toEqual([60_000, 60_000, 60_000]);
    expect(owes({ paymentTransaction: { ...S.paymentTransaction, paymentId: "another" } })).toEqual([60_000, 60_000, 60_000]);
  });

  it("MUTATION: a refund whose answer is undone is asked about again beside any other hold, and the others it asks about stay", () => {
    const covered = `${refundsToCheckSentence(["re_own", "re_2"])} ${REFUNDS_BEYOND_DEBTS_HOLD_REASON}`;
    for (const [before, asked] of [[`${covered}${madeOutsideAppSentence(["re_2"])}`, ["re_2", "re_3"]], [covered, ["re_3"]], [asks, ["re_2", "re_3"]]] as const) {
      const text = alsoHeldOn(before, "re_3");
      expect(handMadeRefundsToCheckIn(text)).toEqual(asked);
      expect(refundsToCheckIn(text)).toEqual([...refundsToCheckIn(before), "re_3"]);
      expect(alsoHeldOn(text, "re_3")).toBe(text);
    }
  });
});

describe("tryCardAgainRefusal: when a re-arm could pay the member more than is owed", () => {
  const owed = { ownCents: 15_000, owedCents: 15_000 };
  const own = {
    id: "op-1",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    paymentId: "p-1",
    amountCents: 15_000,
    idempotencyKey: "booking_cancel_refund_recovery_b-1",
    lastError: "Stripe: card_declined",
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 15_000 }] as unknown,
  };
  const others = (...rows: Array<{ id: string; idempotencyKey: string; status: string; allocationPlan?: unknown }>) => ({
    dashboardRefundAnswers: [],
    refunds: [],
    recoveryOperations: rows.map((row) => ({ type: "REFUND_BOOKING_MODIFICATION", ...row })),
  });

  it("allows an ordinary dead row on its own", () => {
    expect(tryCardAgainRefusal(others({ ...own, status: "FAILED" }), own, owed)).toBeNull();
  });

  it("MUTATION: refuses with nothing owed", () => {
    expect(tryCardAgainRefusal(others(), own, { ownCents: 0, owedCents: 0 })).toMatch(/Nothing is left owed/);
  });

  it("MUTATION: refuses where the payment holds less than the row would send", () => {
    expect(tryCardAgainRefusal(others(), own, { ownCents: 15_000, owedCents: 10_000 })).toMatch(/holds less than this refund would send/);
  });

  it("MUTATION: refuses a row the app raised dead for a person: a failed-later row, a part close's still-owed rest, or a closed match undone", () => {
    expect(tryCardAgainRefusal(others(), { ...own, id: "op-y", idempotencyKey: "card_refund_failed_later_re_x" }, owed)).toMatch(/for a person to settle/);
    expect(tryCardAgainRefusal(others(), { ...own, id: "op-r", idempotencyKey: "card_refund_still_owed_task-1" }, owed)).toMatch(/for a person to settle/);
    expect(tryCardAgainRefusal(others(), { ...own, id: "op-u", idempotencyKey: "card_refund_still_owed_answer-ans-1" }, owed)).toMatch(/for a person to settle/);
  });

  it("MUTATION (review F1): refuses unless what the runner would send - every unmarked slice - is exactly the row's own unsent figure", () => {
    // $50 + $50: the first made by a refund nobody marked (filled by it in the owed figure), the second dead.
    const unmarked = { ...own, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000 }, { paymentTransactionId: "txn-1", amountCents: 5_000 }] };
    expect(tryCardAgainRefusal(others(), unmarked, { ownCents: 5_000, owedCents: 5_000 })).toMatch(/already refunded without being marked/);
    // Marked: the runner sends only the second, which is what is confirmed.
    const marked = { ...own, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5_000, madeRefundId: "re_made" }, { paymentTransactionId: "txn-1", amountCents: 5_000 }] };
    expect(tryCardAgainRefusal(others(), marked, { ownCents: 5_000, owedCents: 5_000 })).toBeNull();
    // No stored plan: what it would send cannot be checked.
    expect(tryCardAgainRefusal(others(), { ...own, allocationPlan: null }, owed)).toMatch(/keeps no record of exactly what it would send/);
  });

  describe("review S1: a superseded intent's refund with no plan is sized on its charge's ledger", () => {
    const superseded = (charge: { amountCents: number; refundedAmountCents: number; paymentId?: string } | null) => ({
      ...own,
      id: "op-s",
      type: "REFUND_SUPERSEDED_PAYMENT",
      idempotencyKey: "refund_superseded_payment_pi_old",
      allocationPlan: null,
      paymentTransaction: charge ? { paymentId: "p-1", ...charge } : null,
    });

    it("MUTATION: allowed when its charge holds what it owes - its runner sends that, and no more", () => {
      expect(tryCardAgainRefusal(others(), superseded({ amountCents: 15_000, refundedAmountCents: 0 }), owed)).toBeNull();
    });

    it("MUTATION: allowed when its charge was part refunded before - the runner sends only what the charge still holds", () => {
      expect(tryCardAgainRefusal(others(), superseded({ amountCents: 15_000, refundedAmountCents: 4_000 }), owed)).toBeNull();
    });

    it("MUTATION: refused beside a hand-made refund nobody has explained, while it still owes more than its charge holds: nobody can tell whose the rest was (ALP-1242)", () => {
      const row = { ...superseded({ amountCents: 15_000, refundedAmountCents: 4_000 }), lastError: `${refundsToCheckSentence(["re_2"])} ${UNEXPLAINED_REFUND_HOLD_REASON}` };
      expect(tryCardAgainRefusal(others(), row, owed)).toMatch(/holds less than what is still owed on it.*ask a developer/);
      expect(tryCardAgainRefusal(others(), row, { ownCents: 11_000, owedCents: 11_000 })).toBeNull();
    });

    it("MUTATION: refused when a refund made on its charge paid another card refund - what the charge has left is not what is owed", () => {
      const row = { ...superseded({ amountCents: 15_000, refundedAmountCents: 4_000 }), paymentTransactionId: "txn-old" };
      const refund = { stripeRefundId: "re_x", paymentTransactionId: "txn-old", amountCents: 4_000, status: "succeeded", createdAt: new Date(0), stripeCreatedAt: new Date(0) };
      const other = { id: "op-e", idempotencyKey: "booking_modification_refund_m2", status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_x" }] };
      const on = (over: Partial<typeof refund>, row2 = other) => ({ ...others(row2), refunds: [{ ...refund, ...over }] }) as never;
      expect(tryCardAgainRefusal(on({}), row, owed)).toMatch(/holds less than what is still owed on it.*ask a developer/);
      expect(tryCardAgainRefusal(on({ paymentTransactionId: "txn-1" }), row, owed)).toBeNull();
      expect(tryCardAgainRefusal(on({ status: "failed" }), row, owed)).toBeNull();
      expect(tryCardAgainRefusal(on({}, { ...other, allocationPlan: [] }), row, owed)).toBeNull();
    });

    it("MUTATION: refused when it keeps a plan its charge can no longer cover, and allowed when it can", () => {
      const rest = (refundedAmountCents: number) => ({ ...superseded({ amountCents: 15_000, refundedAmountCents }), allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 5_000 }] });
      const left = { ownCents: 5_000, owedCents: 5_000 };
      expect(tryCardAgainRefusal(others(), rest(10_000), left)).toBeNull();
      expect(tryCardAgainRefusal(others(), rest(10_001), left)).toMatch(/holds less than what is still owed on it/);
      expect(tryCardAgainRefusal(others(), rest(15_000), left)).toMatch(/holds less than what is still owed on it/);
    });

    it("MUTATION: refused when its charge holds nothing more, or is not known - and, as Paid another way cannot close it, points to a developer", () => {
      expect(tryCardAgainRefusal(others(), superseded({ amountCents: 15_000, refundedAmountCents: 15_000 }), owed)).toMatch(
        /holds nothing more to refund.*ask a developer/,
      );
      expect(tryCardAgainRefusal(others(), superseded(null), owed)).toMatch(/keeps no record of exactly what it would send.*ask a developer/);
    });

    it("MUTATION: a legacy booking modification's refund with no plan is still refused, pointing to Paid another way", () => {
      expect(tryCardAgainRefusal(others(), { ...own, allocationPlan: null }, owed)).toMatch(/keeps no record.*Settle it with Paid another way/);
    });

    it("MUTATION: an unpaid failed-later refund on its charge is not settled with Paid another way, even while the charge still holds the full amount", () => {
      const row = { ...superseded({ amountCents: 15_000, refundedAmountCents: 0 }), paymentTransactionId: "txn-1", paymentIntentId: "pi_old" };
      const unpaid = {
        id: "op-y",
        type: "REFUND_BOOKING_MODIFICATION",
        status: "PENDING",
        lastError: "stripe failed",
        idempotencyKey: "card_refund_failed_later_re_x",
        paymentTransactionId: null,
        paymentIntentId: "pi_old",
        allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2_000 }],
      };
      const stillOwed = { ownCents: 15_000, owedCents: 15_000, unsentTransactionIds: ["txn-1"], unsent: [{ paymentTransactionId: "txn-1", amountCents: 15_000 }] };
      const refusal = paidAnotherWayRefusal({ dashboardRefundAnswers: [], refunds: [], recoveryOperations: [unpaid] } as never, row as never, stillOwed, [
        { id: "txn-1", amountCents: 15_000, refundedAmountCents: 0 },
      ]);
      expect(refusal).toMatch(/has not gone back to the card/);
      const hint = tryCardAgainRefusal({ refunds: [], recoveryOperations: [unpaid] }, row, owed, refusal);
      expect(hint).toMatch(/Paid another way cannot close it either/);
      expect(hint).not.toMatch(/Settle it with|ask a developer/);
      // Once that refund has gone back to the card, a charge that no longer holds exactly what the row owes still asks a developer.
      const paid = { ...unpaid, status: "SUCCEEDED", lastError: null };
      const part = superseded({ amountCents: 15_000, refundedAmountCents: 4_000 });
      expect(
        paidAnotherWayRefusal({ dashboardRefundAnswers: [], refunds: [], recoveryOperations: [paid] } as never, { ...part, paymentTransactionId: "txn-1", paymentIntentId: "pi_old" } as never, stillOwed, [
          { id: "txn-1", amountCents: 15_000, refundedAmountCents: 4_000 },
        ]),
      ).toBeNull();
      expect(tryCardAgainRefusal({ refunds: [], recoveryOperations: [paid] }, part, owed)).toMatch(/ask a developer/);
    });

    it("MUTATION (review R2): another payment's charge is never the row's - for its size or for Paid another way", () => {
      expect(tryCardAgainRefusal(others(), superseded({ amountCents: 15_000, refundedAmountCents: 0, paymentId: "p-other" }), owed)).toMatch(
        /keeps no record.*ask a developer/,
      );
    });

    it("MUTATION (review R1): refused while the owed figure gives it a refund its own request did not make", async () => {
      const row = deadOperation({ id: "op-1", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_old", paymentTransactionId: "txn-1", allocationPlan: null, amountCents: 20_000 });
      mocks.findOperation.mockResolvedValue(row);
      mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: "txn-1", allocationPlan: null });
      // Another door refunded 5,000 of the charge after the row was raised: the owed figure gives it to this row.
      const other = { ...LATER_REFUND, stripeRefundId: "re_other_door", amountCents: 5_000 };
      mocks.findPayment.mockResolvedValue(payment([row], { refundedAmountCents: 5_000, status: "PARTIALLY_REFUNDED", refunds: [other] }));
      mocks.findCharge.mockResolvedValue({ paymentId: "p-1", amountCents: 20_000, refundedAmountCents: 5_000 });
      const otherDoor = { id: "re_other_door", object: "refund", amount: 5_000, status: "succeeded", payment_intent: "pi_1", metadata: { bookingId: "b-1", reason: "booking_modification" } };
      mocks.listRefunds.mockResolvedValue([otherDoor]);
      const re = () => tryDeadCardRefundAgain({ operationId: "op-1", expectedOwedCents: 15_000, actingMemberId: "treasurer-1" });
      await expect(re()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/part refunded by another refund \(re_other_door\)/) });
      // Unlisted by Stripe: not shown to be its own, so refused too.
      mocks.listRefunds.mockResolvedValue([]);
      await expect(re()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/re_other_door/) });
      expect(mocks.claim).not.toHaveBeenCalled();
      // Its own request's refund (this row's metadata) passes this rule - and, carrying no slice key and no mark, is
      // still refused by the unmatched-own-refund rule (review B), never by this one.
      mocks.listRefunds.mockResolvedValue([{ ...otherDoor, metadata: cardRefundOperationRefundMetadata(row) }]);
      const own = await refusal(re());
      expect(own.message).not.toMatch(/part refunded by another refund/);
      expect(own.message).toMatch(/this booking's same kind of refund/);
    });

    it("MUTATION: the re-arm reads the charge under the locks and goes ahead", async () => {
      const row = deadOperation({ id: "op-1", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_old", paymentTransactionId: "txn-1", allocationPlan: null });
      mocks.findOperation.mockResolvedValue(row);
      mocks.preReadOperation.mockResolvedValue({ paymentId: "p-1", paymentTransactionId: "txn-1", allocationPlan: null });
      mocks.findPayment.mockResolvedValue(payment([row]));
      mocks.findCharge.mockResolvedValue({ paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 0 });
      await expect(tryDeadCardRefundAgain({ operationId: "op-1", expectedOwedCents: 15_000, actingMemberId: "treasurer-1" })).resolves.toMatchObject({ operationId: "op-1" });
      expect(calls).toContain("read-charge");
      expect(calls.indexOf("read-charge")).toBeGreaterThan(calls.indexOf("lock-payment-row"));
      // Another payment's charge is never read as this row's: refused.
      mocks.claim.mockClear();
      mocks.findCharge.mockResolvedValue({ paymentId: "p-other", amountCents: 15_000, refundedAmountCents: 0 });
      await expect(tryDeadCardRefundAgain({ operationId: "op-1", expectedOwedCents: 15_000, actingMemberId: "treasurer-1" })).rejects.toMatchObject({ status: 409 });
      expect(mocks.claim).not.toHaveBeenCalled();
    });
  });

  it("MUTATION (review B): refuses where its last failure says Stripe may have refunded after all", () => {
    expect(tryCardAgainRefusal(others(), { ...own, lastError: "StripeConnectionError: socket hang up" }, owed)).toMatch(/Stripe may have made this refund after all/);
  });

  it("MUTATION: #4492 (review A): refuses beside any failed-later row on the payment - live, dead or paid - but not beside another plain row", () => {
    const failedLater = { id: "op-y", idempotencyKey: "card_refund_failed_later_re_x" };
    expect(tryCardAgainRefusal(others({ ...failedLater, status: "PENDING" }), own, owed)).toMatch(/failed later is on this payment/);
    expect(tryCardAgainRefusal(others({ ...failedLater, status: "FAILED" }), own, owed)).toMatch(/failed later is on this payment/);
    // Review A: re-sent and paid, the row reads owed again - re-sending it would pay twice.
    expect(tryCardAgainRefusal(others({ ...failedLater, status: "SUCCEEDED" }), own, owed)).toMatch(/failed later is on this payment/);
    expect(tryCardAgainRefusal(others({ id: "op-2", idempotencyKey: "booking_modification_refund_m2", status: "FAILED" }), own, owed)).toBeNull();
  });

  // ALP-1286: a bank payment closed F without the $70.00 it had counted a hand-made refund as paying, and that failed.
  it("MUTATION: but not beside one whose every slice names a debt of another card refund, closed and short of it, before or after it is paid", () => {
    const f = { id: "op-f", idempotencyKey: "booking_modification_refund_m2", status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_000, countedAtClose: "re_x" }] };
    const says = { paymentTransactionId: "txn-1", amountCents: 7_000, madeByOperationId: "op-f", carriedDebt: "first" };
    const both = (slices: object[], status: string, maker: object = f) => {
      const payment = others(maker as typeof f, { id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status, allocationPlan: slices });
      return [tryCardAgainRefusal(payment, own, owed), failedLaterRefusal(payment as never, own as never, { ...owed, unsent: [] } as never, [])];
    };
    const refused = [expect.stringMatching(/failed later is on this payment/), expect.stringMatching(/failed later is on this payment/)];
    for (const status of ["PENDING", "SUCCEEDED"]) {
      expect(both([says], status)).toEqual([null, null]);
      expect(both([says, { ...says, carriedDebt: undefined }], status)).toEqual(refused); // one slice does not say so
      expect(both([{ ...says, madeByOperationId: own.id }], status)).toEqual(refused); // it is this one's
      expect(both([{ ...says, madeByOperationId: null }], status)).toEqual(refused);
      expect(both([], status)).toEqual(refused);
      // ALP-1347: however that one closed. While it is open it owes the money itself.
      expect(both([says], status, { ...f, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_000 }] })).toEqual([null, null]);
      expect(both([says], status, { ...f, status: "FAILED" })).toEqual(refused);
      // Or unless the failed refund is marked on that very debt of it, which the raised row then owes instead.
      const marked = (over: object = {}) => ({ ...f, status: "FAILED", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 7_000, madeRefundId: "re_x", ...over }] });
      const ofF = { ...says, carriedDebt: raisedDebtKey(f.idempotencyKey, { paymentTransactionId: "txn-1", amountCents: 7_000 }) };
      expect(both([ofF], status, marked())).toEqual([null, null]);
      expect(both([ofF], status, marked({ madeRefundId: "re_other" }))).toEqual(refused);
      expect(both([says], status, marked())).toEqual(refused);
      // Asked of that card refund itself, it may be.
      expect(both([{ ...ofF, madeByOperationId: own.id }], status, { ...marked(), id: own.id })).toEqual(refused);
    }
  });

  it("MUTATION: allows one the runner stopped only to ask what a hand-made refund was for, raised for a failed refund or beside one: it was about to send it (ALP-1242)", () => {
    const failedLater = { id: "op-y", idempotencyKey: "card_refund_failed_later_re_x", status: "SUCCEEDED" };
    const asks = { ...own, lastError: `${refundsToCheckSentence(["re_hand"])} ${UNEXPLAINED_REFUND_HOLD_REASON}` };
    const raised = { ...asks, id: "op-z", idempotencyKey: "card_refund_failed_later_re_z" };
    for (const row of [asks, raised]) {
      expect(tryCardAgainRefusal(others(failedLater), row, owed)).toBeNull();
      // Held for the app's own refund too, or never the runner's: it was not about to send it.
      expect(tryCardAgainRefusal(others(failedLater), { ...row, lastError: `${row.lastError} ${APP_REFUND_HOLD_REASON}` }, owed)).not.toBeNull();
      expect(tryCardAgainRefusal(others(failedLater), { ...row, status: "PENDING" }, owed)).not.toBeNull();
      // Its words have since sent an officer to pay it another way.
      expect(tryCardAgainRefusal(others(failedLater), { ...row, lastError: `${row.lastError} ${OFFICER_MAY_HAVE_PAID}` }, owed)).not.toBeNull();
      // What would pay the member twice, or a different amount, is refused all the same.
      expect(tryCardAgainRefusal(others(failedLater), { ...row, lastError: `${row.lastError} ${STRIPE_MAY_HAVE_REFUNDED_BEFORE}` }, owed)).not.toBeNull();
      expect(tryCardAgainRefusal(others(failedLater), row, { ownCents: 15_000, owedCents: 10_000 })).toMatch(/holds less than this refund would send/);
    }
  });
});

describe("isOwnUnstampedCardRefund (#4368 review F3, S2): this row's door, no slice key", () => {
  const row = deadOperation();
  const door = cardRefundOperationRefundMetadata(row);

  it("MUTATION: true for exactly the row's door metadata with no slice key", () => {
    expect(isOwnUnstampedCardRefund(row, door)).toBe(true);
  });

  it("MUTATION: false once the refund carries a slice key - the runner adopts it by that key", () => {
    expect(isOwnUnstampedCardRefund(row, { ...door, refundSliceKey: "k" })).toBe(false);
  });

  it("MUTATION: false for another door's metadata, an extra key, or none at all", () => {
    expect(isOwnUnstampedCardRefund(row, { ...door, reason: "something_else" })).toBe(false);
    expect(isOwnUnstampedCardRefund(row, { ...door, extra: "x" })).toBe(false);
    expect(isOwnUnstampedCardRefund(row, null)).toBe(false);
  });
});

describe("supersededCloseFillsItsCharge (#4368 review R2): when Paid another way can close a superseded intent's refund", () => {
  const owed = { ownCents: 15_000, owedCents: 15_000 };
  const charge = { paymentId: "p-1", amountCents: 15_000, refundedAmountCents: 0 };

  it("MUTATION: true only while its charge, on its own payment, holds exactly what it owes - all of it, more than nothing", () => {
    expect(supersededCloseFillsItsCharge(charge, "p-1", owed)).toBe(true);
    expect(supersededCloseFillsItsCharge({ ...charge, refundedAmountCents: 1 }, "p-1", owed)).toBe(false);
    expect(supersededCloseFillsItsCharge(charge, "p-other", owed)).toBe(false);
    expect(supersededCloseFillsItsCharge(null, "p-1", owed)).toBe(false);
    expect(supersededCloseFillsItsCharge(charge, "p-1", { ownCents: 15_000, owedCents: 10_000 })).toBe(false);
    expect(supersededCloseFillsItsCharge({ ...charge, refundedAmountCents: 15_000 }, "p-1", { ownCents: 0, owedCents: 0 })).toBe(false);
  });
});


describe("#4492: Paid another way must not pay overlapping card refunds twice", () => {
  const own = deadOperation();
  const owed = { ownCents: 15_000, owedCents: 15_000, unsentTransactionIds: ["txn-1"], unsent: [{ paymentTransactionId: "txn-1", amountCents: 15_000 }] };
  const charge = { id: "txn-1", amountCents: 15_000, refundedAmountCents: 15_000 };
  const later = (overrides = {}) => deadOperation({ id: "later", idempotencyKey: "card_refund_failed_later_re_x", lastError: null, ...overrides });
  const refuse = (operation = own, siblings = [later()], charges = [charge]) =>
    paidAnotherWayRefusal({ dashboardRefundAnswers: [], recoveryOperations: siblings, refunds: [] } as never, operation as never, owed, charges);

  it.each(["PENDING", "FAILED", "SUCCEEDED"])("refuses a given-up row beside a %s failed-later sibling, even after card success", (status) => {
    expect(refuse(own, [later({ status })])).toMatch(/may be the same money/);
  });
  it("allows an ordinary row alone, and never lifts its refusal after a sibling's bank close", () => {
    expect(refuse(own, [])).toBeNull();
    expect(refuse(own, [later({ status: "SUCCEEDED", lastError: "Closed as paid another way (#3372)." })])).not.toBeNull();
  });
  // ALP-1203: re_hand was made by hand and answered; re_own, which the app made, holds the row as well.
  it("MUTATION: beside a recorded answer, says to undo it only where no question is left that could finish it", () => {
    const refused = (ids: string[], byHand: string[], answers: object[]) => paidAnotherWayRefusal(
      { dashboardRefundAnswers: answers, recoveryOperations: [], refunds: [] } as never,
      { ...own, lastError: `Stripe refunds to check: ${ids.join(", ")}. ${APP_REFUND_HOLD_REASON}${madeOutsideAppSentence(byHand)}` } as never, owed, [charge]);
    const answered = { stripeRefundId: "re_hand", answered: true, source: "officer", paymentRecoveryOperationId: own.id, sliceIndex: null };
    expect(refused(["re_hand", "re_own"], ["re_hand"], [answered])).toMatch(/no answer can finish it\. Undo the recorded answer/);
    expect(refused(["re_hand", "re_two", "re_own"], ["re_hand", "re_two"], [answered])).toMatch(/Finish answering/);
    expect(refused(["re_hand", "re_own"], ["re_hand"], [answered, { ...answered, stripeRefundId: "re_two", answered: false, paymentRecoveryOperationId: null }])).toMatch(/Finish answering/);
    expect(refused(["re_hand"], ["re_hand"], [answered])).toBeNull(); // nothing to answer or undo, and no answer read here pays it
    expect(refused(["re_hand", "re_own"], ["re_hand"], [])).toBeNull();
  });
  // ALP-1203: re_hand is matched to `named` and comes to more than it needs; `own` is another card refund it can fall on.
  describe("a refund matched to another card refund, with cents to spare", () => {
    const answered = { stripeRefundId: "re_hand", answered: true, source: "officer", paymentRecoveryOperationId: "named", sliceIndex: null };
    const asks = (ids: string[], byHand = ids) => `Stripe refunds to check: ${ids.join(", ")}. ${APP_REFUND_HOLD_REASON}${madeOutsideAppSentence(byHand)}`;
    const named = (over = {}) => deadOperation({ id: "named", idempotencyKey: "card_refund_named", amountCents: 8_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000 }], lastError: asks(["re_hand", "re_two"]), ...over });
    const refused = (operation: object, siblings: object[], { cents = 10_000, status = "succeeded", answers = [answered] as object[], failed = [] as string[], paidByAnAnswer = true } = {}) => paidAnotherWayRefusal(
      { dashboardRefundAnswers: answers, recoveryOperations: [operation, ...siblings], refunds: [["re_hand", status], ...failed.map((id) => [id, "failed"])].map(([stripeRefundId, is]) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: cents, status: is, createdAt: new Date(), stripeCreatedAt: new Date() })) } as never,
      operation as never, owed, [charge], { cents: 2_000, centsByRefund: new Map(), paidByAnAnswer });
    const waiting = { ...own, lastError: asks(["re_hand", "re_two"]) };

    it("MUTATION: refuses a bank payment while a question is open, and only for what is over", () => {
      expect(refused(waiting, [named()])).toMatch(/came to more than that one, and what is left may pay part of this debt\. Finish answering/);
      expect(refused(waiting, [named({ status: "SUCCEEDED" })], { cents: 500 })).toMatch(/Finish answering/); // it needs nothing any more
      expect(refused(waiting, [named()], { cents: 8_000 })).toBeNull();
      expect(refused(waiting, [named()], { status: "failed" })).toBeNull();
      expect(refused(own, [named()])).toBeNull(); // held on nothing: no answer is wanted, and the list says how much may be paid
      expect(refused({ ...own, status: "SUCCEEDED" }, [named()])).toBeNull();
    });
    it("MUTATION: every question answered, and still held: says to settle it by the answer given, and refuses nothing where no answer pays it", () => {
      const both = [answered, { ...answered, stripeRefundId: "re_two", paymentRecoveryOperationId: null }];
      const settle = /came to more than that one.*Use Record the Stripe refund on it, then Settle it by that answer\.$/;
      expect(refused(waiting, [named()], { answers: both })).toMatch(settle);
      expect(refused(waiting, [named()], { answers: both, paidByAnAnswer: false })).toBeNull();
      expect(refused(waiting, [named()], { answers: both, cents: 8_000 })).toBeNull();
      expect(refused({ ...own, lastError: asks(["re_two"]) }, [named()], { answers: [answered, both[1]!] })).toMatch(settle); // recorded after its hold was worded
    });
    it("MUTATION: a refund that has failed is no question left to answer, and holds nothing", () => {
      const settle = /then Settle it by that answer/;
      expect(refused(waiting, [named()], { failed: ["re_two"] })).toMatch(settle);
      expect(refused(waiting, [named()], { failed: ["re_two"], answers: [answered, { ...answered, stripeRefundId: "re_two", answered: false, paymentRecoveryOperationId: null }] })).toMatch(settle);
      const beside = { ...own, lastError: asks(["re_hand", "re_own"], ["re_hand"]) };
      expect(refused(beside, [named({ lastError: beside.lastError })], { failed: ["re_own"] })).toMatch(settle);
      // One that failed after it was matched to this row pays nothing of it.
      expect(refused(waiting, [], { status: "failed", failed: ["re_two"], answers: [{ ...answered, paymentRecoveryOperationId: own.id }] })).toBeNull();
    });
    it("MUTATION: held on a refund of the app's own: says to undo a match that waits, never one the app has acted on", () => {
      const stuck = { ...own, lastError: asks(["re_hand", "re_own"], ["re_hand"]) };
      expect(refused(stuck, [named({ lastError: stuck.lastError })])).toMatch(/no answer can finish it\. Undo the recorded answer/);
      expect(refused(stuck, [named({ status: "SUCCEEDED", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 8_000, madeRefundId: "re_hand" }] })])).toBeNull();
    });
    it("MUTATION: refuses one raised for a person while a card refund beside it still waits", () => {
      const raised = deadOperation({ id: "raised", idempotencyKey: "card_refund_still_owed_rec-1", lastError: null });
      expect(refused(raised, [named()])).toMatch(/Finish answering/);
      expect(refused(raised, [named()], { failed: ["re_two"] })).toMatch(/on the card refund still on hold here, then Settle it by that answer/);
      expect(refused(raised, [named({ lastError: null })])).toBeNull();
    });
  });
  it("allows a failed-later row alone, or beside a superseded bank close", () => {
    expect(refuse(later(), [])).toBeNull();
    expect(refuse(later(), [deadOperation({ type: "REFUND_SUPERSEDED_PAYMENT", status: "SUCCEEDED", lastError: "Closed as paid another way (#3372).", paymentTransactionId: "txn-1" })])).toBeNull();
  });
  it("refuses a runner-dead failed-later row when a superseded card send filled its charge, including an unreadable charge", () => {
    const sent = deadOperation({ type: "REFUND_SUPERSEDED_PAYMENT", status: "SUCCEEDED", lastError: null, paymentTransactionId: "txn-1" });
    expect(refuse(later(), [sent])).toMatch(/already sent back to the card/);
    expect(refuse(later(), [sent], [])).toMatch(/already sent back to the card/);
    expect(refuse(later(), [sent], [{ ...charge, refundedAmountCents: 0 }])).toBeNull();
    expect(refuse(later({ status: "PENDING" }), [sent])).toBeNull(); // raised dead, never sent
  });
  it.each(["PENDING", "FAILED", "SUCCEEDED"])("holds a plan-less superseded bank close beside an unpaid %s failed-later row on its charge", (status) => {
    const superseded = deadOperation({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1" });
    expect(refuse(superseded, [later({ status, lastError: "held" })])).toMatch(/has not gone back to the card/);
    expect(refuse(superseded, [later({ status: "SUCCEEDED", lastError: null })])).toBeNull();
    expect(refuse(superseded, [later({ status: "SUCCEEDED", lastError: "Closed by the treasurer: paid another way (#3372)" })])).toMatch(/has not gone back to the card/);
    expect(refuse(superseded, [later({ status: "SUCCEEDED", lastError: "Closed by the treasurer: nothing left owed, a later Stripe refund covers it (#4368)" })])).toMatch(/has not gone back to the card/);
    expect(refuse(superseded, [later({ allocationPlan: [{ paymentTransactionId: "different", amountCents: 15_000 }], paymentIntentId: "different" })])).toBeNull();
    expect(refuse(superseded, [later({ allocationPlan: null, paymentIntentId: superseded.paymentIntentId })])).not.toBeNull();
  });
  it.each(["PENDING", "FAILED", "SUCCEEDED"])("MUTATION: #5535: a row held on the app's own refund beside a %s failed-later sibling is told what to do instead of waiting", (status) => {
    const held = deadOperation({ lastError: `Stripe refund to check: re_own. ${APP_REFUND_HOLD_REASON} The app sent nothing.` });
    expect(refuse(held, [later({ status })])).toBe(
      "A refund Stripe failed later is on this payment, and it may be the same money. Paid another way is not offered here, and waiting will not bring it back. Work out what the member is still short, counting Stripe refunds and bank transfers already paid, including a transfer made for another row on this list. If a transfer already made is not in Comments on the member's record, write it there and do not pay it again. Pay only what is short, write that there too, and tell whoever looks after the site.",
    );
    expect(refuse(held, [])).toBeNull();
  });
  it.each([
    ["Stripe's own refusal", "Stripe: card_declined"],
    ["no failure recorded", null],
    ["a hold for a dashboard refund", "Stripe refund to check: re_dash. A refund made outside the app may already have paid this debt (INV-PAY-145)."],
  ])("MUTATION: #5535: every other row keeps its text: %s", (_which, lastError) => {
    expect(refuse(deadOperation({ lastError }))).toBe(
      "A refund Stripe failed later is on this payment, and it may be the same money. The card is asked for it again, so this row cannot be closed as paid another way. If you have already paid the member, do not pay it a second time because it is still listed: tell whoever looks after the site.",
    );
  });
  it("the try-again hint cannot recommend a refused bank close", () => {
    const refusal = refuse();
    const hint = tryCardAgainRefusal({ dashboardRefundAnswers: [], recoveryOperations: [later()] } as never, own as never, owed, refusal);
    expect(hint).toContain("Paid another way cannot close it either.");
    expect(hint).not.toMatch(/Settle it with|ask a developer/);
  });
});
