// #4104 (`INV-PAY-128`): a card refund Stripe accepted and failed later is owed
// again, by one row. These are the rules of `keepFailedLaterCardRefundOwed`
// against a fake transaction: whose refund it is, which row owes it, when a row
// is left alone, the retry's generation, the cutoff, and the alert after
// commit. The real-database proof is `card-refund-failed-later.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

const alertPaymentRecoveryOfficers = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<undefined>>(async () => undefined));
vi.mock("@/lib/payment-recovery-alert", () => ({ alertPaymentRecoveryOfficers }));
vi.mock("@/lib/club-format-server", async () => ({
  clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST,
}));

import { lastErrorSuggestsStripeMayHaveRefunded } from "@/lib/card-refund-paid-another-way";
import {
  FailedLaterRefundHeldError,
  keepFailedLaterCardRefundOwed,
  keepFailedLaterCardRefundsOwed,
  type FailedLaterKind,
  type FailedLaterRefundInput,
} from "@/lib/card-refund-failed-later";
import { alertFailedLaterCardRefunds } from "@/lib/card-refund-failed-later-alert";
import { failedLaterLastError, type FailedLaterCardRefundDebt } from "@/lib/card-refund-failed-later-copy";
import { escapeRegExp } from "@/lib/escape-regexp";
import { APP_REFUND_HOLD_REASON, heldOnAppRefund, refundsToCheckIn, refundsToCheckSentence } from "@/lib/card-refund-hold-refunds";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import {
  bookingModificationRefundReasonForKeyPrefix,
  cardRefundOperationRefundMetadata,
  refundSliceStripeIdempotencyKey,
  SUPERSEDED_PAYMENT_REFUND_METADATA_REASON,
} from "@/lib/payment-recovery-keys";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

const RAISED_AT = new Date("2026-06-20T00:00:00.000Z");
const REFUNDED_AT = new Date("2026-06-20T00:00:05.000Z");

type Row = {
  id: string;
  type: string;
  status: string;
  attempts: number;
  nextRetryAt: Date | null;
  idempotencyKey: string;
  stripeKeyPrefix: string | null;
  amountCents: number;
  allocationPlan: unknown;
  paymentTransactionId: string | null;
  bookingId: string;
  paymentId: string;
  paymentIntentId: string;
  createdAt: Date;
  succeededAt: Date | null;
  lastError?: string | null;
};

function row(over: Partial<Row> = {}): Row {
  return {
    id: "op-open",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    attempts: 1,
    nextRetryAt: new Date("2026-06-20T00:10:00.000Z"),
    idempotencyKey: "payment_recovery_modification_refund_mod-1",
    stripeKeyPrefix: null,
    amountCents: 4_000,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000 }],
    paymentTransactionId: null,
    bookingId: "booking-1",
    paymentId: "pay-1",
    paymentIntentId: "pi_open",
    createdAt: RAISED_AT,
    succeededAt: null,
    ...over,
  };
}

/** The payment as the figures read it (`DEAD_CARD_REFUND_PAYMENT_SELECT`). */
const figures = (recoveryOperations: Row[], refunds: object[]) => ({
  id: "pay-1", bookingId: "booking-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 0, additionalAmountCents: 0, additionalPaymentStatus: null,
  _count: { transactions: 1 }, transactions: [], recoveryOperations, refunds, dashboardRefundAnswers: [],
  booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
});

function fakeTx({
  rows = [] as Row[],
  inserted = 1,
  moved = 1,
  transactionIntent = "pi_txn" as string | null,
  cutoff = null as Date | null,
  recordedStatus = "failed",
  closes = 0,
  /** #4210 review: the rows a completed close is keyed on; when given, the count answers by the keys asked. */
  closedRowIds = null as string[] | null,
  /** #5535: whether no booking change holds `lock(1)` as the writer asks for it, without waiting. */
  globalFree = true,
} = {}) {
  return {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray): Promise<object[]> => {
      const sql = strings.join("?");
      if (sql.includes("pg_try_advisory_xact_lock(1)")) return [{ acquired: globalFree }];
      return sql.includes("to_regclass") ? [{ present: true }] : cutoff ? [{ finished_at: cutoff }] : [];
    }),
    payment: {
      findUnique: vi.fn(async () => ({ id: "pay-1", bookingId: "booking-1", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 0 })),
      findUniqueOrThrow: vi.fn(async () => figures(rows, [])),
    },
    paymentRefund: {
      findMany: vi.fn(async () => [
        { stripeRefundId: "re_1", paymentTransactionId: "txn-1", amountCents: 4_000, status: recordedStatus, createdAt: REFUNDED_AT, stripeCreatedAt: REFUNDED_AT },
      ]),
    },
    paymentTransaction: { findUnique: vi.fn(async () => ({ stripePaymentIntentId: transactionIntent })) },
    // #6010: the refund notes a failure trims a "none needed" answer on; none here (the realdb suite proves the trim).
    xeroObjectLink: { findMany: vi.fn(async () => []) },
    // #4210: the completed "Paid another way" close records keyed on the rows asked about.
    manualRefundTask: {
      findMany: vi.fn(async (): Promise<object[]> => []),
      count: vi.fn<(args: unknown) => Promise<number>>(async (args) => {
        if (!closedRowIds) return closes;
        const asked = (args as { where: { occurrenceKey?: { in: string[] } } }).where.occurrenceKey?.in;
        return closedRowIds.filter((id) => asked?.includes(`card-refund-paid-another-way:${id}`)).length;
      }),
    },
    auditLog: { create: vi.fn<(args: unknown) => Promise<object>>(async () => ({})) },
    // #5535: nothing on the booking was sized while the refund counted (`moneySizedSince`).
    bookingEvent: { findMany: vi.fn(async () => [] as object[]), findFirst: vi.fn(async () => null) },
    booking: { findUnique: vi.fn(async () => ({ status: "PAID" })) },
    bookingModification: { count: vi.fn(async () => 0) },
    memberCredit: { count: vi.fn(async () => 0) },
    paymentRecoveryOperation: {
      findMany: vi.fn(async () => rows),
      createMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: inserted })),
      updateMany: vi.fn<(args: unknown) => Promise<{ count: number }>>(async () => ({ count: moved })),
      findUniqueOrThrow: vi.fn(async () => ({ id: "op-new" })),
    },
  };
}

const REFUND: FailedLaterRefundInput = {
  id: "re_1",
  amount: 4_000,
  status: "failed",
  created: Math.floor(REFUNDED_AT.getTime() / 1000),
  metadata: { bookingId: "booking-1", reason: "cancellation" },
};

const keep = (
  tx: ReturnType<typeof fakeTx>,
  refund: FailedLaterRefundInput = REFUND,
  { kind = "transition" as FailedLaterKind, paymentIntentId = "pi_1" as string | null, cutoffSeconds = null as number | null } = {},
) => keepFailedLaterCardRefundOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", refund, kind, paymentIntentId, cutoffSeconds });

const inserted = (tx: ReturnType<typeof fakeTx>) =>
  (tx.paymentRecoveryOperation.createMany.mock.calls[0]?.[0] as { data: Array<Record<string, unknown>> } | undefined)?.data[0];
const replan = (tx: ReturnType<typeof fakeTx>) =>
  tx.paymentRecoveryOperation.updateMany.mock.calls[0]?.[0] as { where: Record<string, unknown>; data: Record<string, unknown> } | undefined;

beforeEach(() => alertPaymentRecoveryOfficers.mockClear());

describe("with no row that counted it, one new row owes it", () => {
  it.each([
    ["the cancellation's", { bookingId: "booking-1", reason: "cancellation" }],
    ["an edit's", { bookingId: "booking-1", reason: "date_change_price_decrease" }],
    ["an approved refund request's", { bookingId: "booking-1", reason: "refund_appeal_approved", refundRequestId: "rr-1" }],
    ["the runner's", { bookingId: "booking-1", reason: "booking_modification_refund_recovery" }],
  ])("%s refund, made for this booking, raises one row for exactly that refund", async (_door, metadata) => {
    const tx = fakeTx();
    expect((await keep(tx, { ...REFUND, metadata })).debt).toEqual({ outcome: "raised", operationId: "op-new", bookingId: "booking-1", paymentIntentId: "pi_1", amountCents: 4_000, stripeRefundId: "re_1" });
    expect(inserted(tx)).toMatchObject({
      type: "REFUND_BOOKING_MODIFICATION",
      status: "PENDING",
      bookingId: "booking-1",
      paymentId: "pay-1",
      paymentIntentId: "pi_1",
      amountCents: 4_000,
      idempotencyKey: "card_refund_failed_later_re_1",
      // Its own key is the Stripe prefix: a request Stripe has never seen.
      stripeKeyPrefix: "card_refund_failed_later_re_1",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000 }],
      attempts: 0,
    });
  });

  it("a closed row that counted it is never reopened: a new row owes it", async () => {
    const tx = fakeTx({ rows: [row({ status: "SUCCEEDED", succeededAt: new Date("2026-06-20T00:00:10.000Z") })] });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised" } });
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
  });

  it("an open dead row recorded as this dashboard refund's answer is re-planned from its mark, and the answer undone", async () => {
    const dead = row({
      status: "FAILED",
      attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
      nextRetryAt: null,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1" }],
    });
    const rows = [dead];
    const answers = [{ id: "ans-1", paymentId: "pay-1", stripeRefundId: "re_1", paymentRecoveryOperationId: "op-open", undoneAt: null as Date | null }];
    const updateMany = vi.fn<(args: { where: { status?: unknown }; data: Record<string, unknown> }) => Promise<{ count: number }>>(async () => ({ count: 1 }));
    const tx = {
      ...fakeTx({ rows }),
      paymentRecoveryOperation: {
        findMany: vi.fn(async () => rows),
        findUnique: vi.fn(async () => dead),
        createMany: vi.fn(async () => ({ count: 1 })),
        updateMany,
        findUniqueOrThrow: vi.fn(async () => ({ id: "op-new" })),
      },
      cardRefundDashboardAnswer: {
        findMany: vi.fn(async () => answers.filter((answer) => answer.undoneAt === null)),
        create: vi.fn(async () => ({})),
        updateMany: vi.fn(async (args: { data: { undoneAt?: Date } }) => {
          if (args.data.undoneAt) answers[0].undoneAt = args.data.undoneAt;
          return { count: 1 };
        }),
      },
    };
    expect(await keep(tx as never)).toMatchObject({ debt: { outcome: "re-planned-dead", operationId: "op-open", stripeRefundId: "re_1" } });
    expect(answers[0].undoneAt).toBeInstanceOf(Date);
    expect(updateMany).toHaveBeenCalledTimes(1);
    const plan = (updateMany.mock.calls[0]?.[0].data.allocationPlan as Array<Record<string, unknown>>) ?? [];
    expect(plan[0]).toMatchObject({ paymentTransactionId: "txn-1", amountCents: 4_000, failedRefundIds: ["re_1"] });
    expect(plan[0].madeRefundId).toBeUndefined();
  });

  it("a row closed with Paid another way is not reopened: the answer is undone and the failure is owed the failed-later way", async () => {
    const closed = row({
      status: "SUCCEEDED",
      attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
      succeededAt: new Date("2026-06-20T00:00:10.000Z"),
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1" }],
      lastError: "Paid another way by the treasurer.",
    });
    const rows = [closed];
    const answers = [{ id: "ans-1", paymentId: "pay-1", stripeRefundId: "re_1", paymentRecoveryOperationId: "op-open", undoneAt: null as Date | null }];
    const updateMany = vi.fn(async () => ({ count: 1 }));
    const tx = {
      ...fakeTx({ rows }),
      paymentRecoveryOperation: {
        findMany: vi.fn(async () => rows),
        findUnique: vi.fn(async () => closed),
        createMany: vi.fn(async () => ({ count: 1 })),
        updateMany,
        findUniqueOrThrow: vi.fn(async () => ({ id: "op-new" })),
      },
      cardRefundDashboardAnswer: {
        findMany: vi.fn(async () => answers.filter((answer) => answer.undoneAt === null)),
        create: vi.fn(async () => ({})),
        updateMany: vi.fn(async (args: { data: { undoneAt?: Date } }) => {
          if (args.data.undoneAt) answers[0].undoneAt = args.data.undoneAt;
          return { count: 1 };
        }),
      },
    };
    const decided = await keep(tx as never);
    expect(closed.status).toBe("SUCCEEDED");
    expect(updateMany).not.toHaveBeenCalled();
    expect(answers[0].undoneAt).toBeInstanceOf(Date);
    expect(decided.debt?.operationId).not.toBe("op-open");
  });

  it("takes the charge's own intent when the refund names none, and raises nothing for a charge with none", async () => {
    expect(await keep(fakeTx({ transactionIntent: "pi_txn" }), REFUND, { paymentIntentId: null })).toMatchObject({ debt: { paymentIntentId: "pi_txn" } });
    const none = fakeTx({ transactionIntent: null });
    expect(await keep(none, REFUND, { paymentIntentId: null })).toEqual({});
    expect(none.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
  });

  it("a second writer seeing the same refund writes nothing more", async () => {
    expect(await keep(fakeTx({ inserted: 0 }))).toEqual({});
  });
});

describe("never re-sent automatically", () => {
  it("a retry that fails later too is raised dead - attempts spent, never claimed - for Paid another way", async () => {
    const tx = fakeTx();
    const retry = { ...REFUND, id: "re_retry", metadata: { bookingId: "booking-1", reason: bookingModificationRefundReasonForKeyPrefix("card_refund_failed_later_re_1") } };
    expect(await keep(tx, retry)).toMatchObject({ debt: { outcome: "raised-dead" } });
    expect(inserted(tx)).toMatchObject({ idempotencyKey: "card_refund_failed_later_re_retry", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    // Stripe sent nothing: the dead row carries no "Stripe may have refunded" warning.
    expect(lastErrorSuggestsStripeMayHaveRefunded(String(inserted(tx)?.lastError))).toBe(false);
  });

  it("MUTATION (ops 8): a refund Stripe created before the cutoff is raised dead; one created at or after it, live", async () => {
    const created = REFUND.created as number;
    const before = fakeTx();
    expect(await keep(before, REFUND, { cutoffSeconds: created + 1 })).toMatchObject({ debt: { outcome: "raised-backlog" } });
    expect(inserted(before)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    expect(lastErrorSuggestsStripeMayHaveRefunded(String(inserted(before)?.lastError))).toBe(false);
    const at = fakeTx();
    expect(await keep(at, REFUND, { cutoffSeconds: created })).toMatchObject({ debt: { outcome: "raised" } });
    expect(inserted(at)).toMatchObject({ attempts: 0 });
    expect(await keep(fakeTx(), REFUND, { cutoffSeconds: null })).toMatchObject({ debt: { outcome: "raised" } });
  });

  it("MUTATION (ML3): with a migration history but no finished cutoff, every refund is raised dead, never re-sent", async () => {
    const tx = fakeTx({ cutoff: null });
    const decided = await keepFailedLaterCardRefundsOwed(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      seen: [{ refund: REFUND, kind: "transition" }],
    });
    expect(decided.debts.map((debt) => debt.outcome)).toEqual(["raised-backlog"]);
  });

  it("with no migration history at all (a `db push` database) nothing is backlog", async () => {
    const tx = fakeTx();
    tx.$queryRaw.mockImplementation(async () => [{ present: false }]);
    const decided = await keepFailedLaterCardRefundsOwed(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      seen: [{ refund: REFUND, kind: "transition" }],
    });
    expect(decided.debts.map((debt) => debt.outcome)).toEqual(["raised"]);
  });

  it("reads the cutoff from the marker migration's finish, once per write, in whole seconds", async () => {
    const tx = fakeTx({ cutoff: new Date(REFUNDED_AT.getTime() + 1_500) });
    const decided = await keepFailedLaterCardRefundsOwed(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      seen: [{ refund: REFUND, kind: "transition" }, { refund: { ...REFUND, id: "re_2" }, kind: "transition" }],
    });
    expect(decided.debts.map((debt) => debt.outcome)).toEqual(["raised-backlog", "raised-backlog"]);
    expect(String(tx.$queryRaw.mock.calls[1]?.[0]?.join("?"))).toContain("_prisma_migrations");
    expect(tx.$queryRaw.mock.calls[1]?.slice(1)).toEqual(["20261115010000_card_refund_failed_later_cutoff"]);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
  });
});

describe("not the club's refund for this booking: alerted, never re-sent", () => {
  it.each([
    ["names no booking (made by hand in the Stripe dashboard, or a legacy group refund)", null],
    ["names another booking", { bookingId: "booking-2", reason: "cancellation" }],
  ])("one that %s", async (_case, metadata) => {
    const tx = fakeTx();
    expect(await keep(tx, { ...REFUND, metadata })).toEqual({
      debt: { outcome: "not-resent", operationId: null, bookingId: "booking-1", paymentIntentId: "pi_1", amountCents: 4_000, stripeRefundId: "re_1" },
    });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    // #4104 review (CL3): the audit log keeps it, on the ledger writer's transaction.
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create.mock.calls[0]?.[0]).toMatchObject({
      data: { action: "booking-payment.card-refund.failed-later-not-resent", entityType: "PaymentRefund", entityId: "re_1", targetId: "booking-1", category: "payment" },
    });
    // Seen again by a replay, it is not alerted or recorded twice.
    const replay = fakeTx();
    expect(await keep(replay, { ...REFUND, metadata }, { kind: "replayed" })).toEqual({});
    expect(replay.auditLog.create).not.toHaveBeenCalled();
  });
});

describe("a dashboard refund an officer has said paid no debt (#5535)", () => {
  const answeredTx = (answer: { answered: boolean; source: string }) => {
    const live = [{ id: "ans-1", paymentId: "pay-1", stripeRefundId: "re_1", paymentRecoveryOperationId: null, ...answer }];
    return {
      ...fakeTx({ rows: [row({ status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null })] }),
      cardRefundDashboardAnswer: { findMany: vi.fn(async () => live), create: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
    };
  };

  it.each([
    ["one whose match was undone", { answered: false, source: "undo" }],
    ["one recorded as paying none", { answered: true, source: "officer" }],
  ])("MUTATION: %s owes nothing more by failing, though the debt it fits is open and it names the booking", async (_case, answer) => {
    const tx = answeredTx(answer);
    expect(await keep(tx, { ...REFUND, metadata: { bookingId: "booking-1" } })).toMatchObject({ debt: { outcome: "not-resent-answered", operationId: null } });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ summary: expect.stringContaining("an officer recorded that it paid none of this booking's card refunds") }),
    }));
  });

  it("CONTROL: with only the app's own open question it is owed again, as before", async () => {
    const tx = answeredTx({ answered: false, source: "automatic" });
    expect(await keep(tx, { ...REFUND, metadata: { bookingId: "booking-1" } })).toMatchObject({ debt: { outcome: "raised" } });
  });
});

describe("already owed: a second observer writes nothing (concurrency A)", () => {
  it("a row of its own", async () => {
    const tx = fakeTx({ rows: [row({ idempotencyKey: "card_refund_failed_later_re_1", status: "PENDING", attempts: 0 })] });
    expect(await keep(tx)).toEqual({});
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
  });

  it("MUTATION: an open row whose slice already records this failure", async () => {
    const plan = [{ paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] }];
    const tx = fakeTx({ rows: [row({ allocationPlan: plan })] });
    expect(await keep(tx)).toEqual({});
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
  });
});

describe("an open row that counted it as made owes it again (money 1)", () => {
  const marked = [
    { paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1" },
    { paymentTransactionId: "txn-2", amountCents: 1_000, stripeKeySuffix: "refused1" },
  ];

  it("a slice marked with it: moved to its next key, recording the failure, and no second row", async () => {
    const tx = fakeTx({ rows: [row({ allocationPlan: marked, amountCents: 5_000 })] });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "re-planned", operationId: "op-open", amountCents: 4_000 } });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    // #4104 review (CL2): fenced on everything the plan and the outcome were read from.
    expect(replan(tx)?.where).toEqual({
      id: "op-open",
      status: "FAILED",
      attempts: 1,
      nextRetryAt: new Date("2026-06-20T00:10:00.000Z"),
      allocationPlan: { equals: marked },
    });
    expect(replan(tx)?.data.allocationPlan).toEqual([
      { paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] },
      marked[1],
    ]);
  });

  // The metadata this row's runner sends (`cardRefundOperationRefundMetadata`).
  const RUNNERS = { ...REFUND, metadata: { bookingId: "booking-1", reason: "booking_modification_refund_recovery" } };

  it.each<Record<string, string>>([{}, { refundSliceKey: "payment_recovery_modification_refund_op-open_txn-1_4000" }])("MUTATION: an UNMARKED slice the owed figure fills with it, including keyed evidence %j", async (evidence) => {
    const tx = fakeTx({ rows: [row()] });
    expect(await keep(tx, { ...RUNNERS, metadata: { ...RUNNERS.metadata, ...evidence } })).toMatchObject({ debt: { outcome: "re-planned", operationId: "op-open" } });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(replan(tx)?.data.allocationPlan).toEqual([
      { paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] },
    ]);
  });

  it("an unmarked slice of another amount, or raised after the refund, is not its owner", async () => {
    expect(await keep(fakeTx({ rows: [row({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 3_999 }] })] }), RUNNERS)).toMatchObject({
      debt: { outcome: "raised" },
    });
    expect(await keep(fakeTx({ rows: [row({ createdAt: new Date("2026-06-21T00:00:00.000Z") })] }), RUNNERS)).toMatchObject({ debt: { outcome: "raised" } });
  });

  it("MUTATION (CM): an unmarked slice is not its owner when the refund is not what that row's runner sends", async () => {
    // A cancellation's refund matched by amount to an edit row's unsent slice:
    // the runner sends that slice anyway, so the cancellation's refund needs a row of its own.
    const tx = fakeTx({ rows: [row()] });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised", operationId: "op-new" } });
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["FAILED, its attempts spent", { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null }],
    ["PENDING, its attempts spent (raised dead)", { status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS }],
  ])("MUTATION (CL4): on a dead row (%s) it is moved, and said to be not asked for again (money 6)", async (_case, over) => {
    const tx = fakeTx({ rows: [row(over)] });
    expect(await keep(tx, RUNNERS)).toMatchObject({ debt: { outcome: "re-planned-dead" } });
    expect(String(replan(tx)?.data.lastError)).toMatch(/retries are already spent, so it is not asked for again automatically: pay the member another way and close it under "Card refunds Stripe gave up on"/);
  });

  it("on a row the runner will claim again it is moved, and said to be asked for again", async () => {
    const tx = fakeTx({ rows: [row({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS - 1 })] });
    expect(await keep(tx, RUNNERS)).toMatchObject({ debt: { outcome: "re-planned" } });
    expect(String(replan(tx)?.data.lastError)).toMatch(/is asked for again as a new request/);
  });

  it("a plan that moved since it was read is not overwritten", async () => {
    await expect(keep(fakeTx({ rows: [row()], moved: 0 }), RUNNERS)).rejects.toBeInstanceOf(FailedLaterRefundHeldError);
  });

  it.each([
    ["a worker holds (PROCESSING)", { status: "PROCESSING" }],
    ["no worker has claimed yet (PENDING, no attempt)", { status: "PENDING", attempts: 0 }],
  ])("never touches a row %s: its own failure write fails and is retried; a replay is handed back as refused", async (_case, over) => {
    const transition = fakeTx({ rows: [row(over)] });
    await expect(keep(transition, RUNNERS)).rejects.toBeInstanceOf(FailedLaterRefundHeldError);
    expect(transition.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect(transition.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    const replayed = fakeTx({ rows: [row(over)] });
    expect(await keep(replayed, RUNNERS, { kind: "replayed" })).toEqual({ readAsRefused: true });
    expect(replayed.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    expect(replayed.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
  });

  describe("an open row with no plan (a superseded intent's)", () => {
    const superseded = () =>
      fakeTx({
        rows: [row({ type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-1", idempotencyKey: "payment_recovery_refund_x" })],
      });
    const ITS_OWN = { ...REFUND, metadata: { bookingId: "booking-1", reason: SUPERSEDED_PAYMENT_REFUND_METADATA_REASON } };

    it("re-derives its own refund by itself: nothing is written", async () => {
      const tx = superseded();
      expect(await keep(tx, ITS_OWN)).toEqual({});
      expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    });

    it("MUTATION (ML2): its own replay of the key is told the refund failed, so it asks again rather than closing", async () => {
      expect(await keep(superseded(), ITS_OWN, { kind: "replayed" })).toEqual({ readAsRefused: true });
    });

    it("another door's refund it would re-derive is owed by a row of its own", async () => {
      expect(await keep(superseded())).toMatchObject({ debt: { outcome: "raised" } });
    });
  });
});

describe("each refund the ledger writer saw fail later", () => {
  it("is decided in turn, on the intent the refund names or else the writer's, with the replays handed back", async () => {
    const tx = fakeTx({ rows: [row({ id: "op-held", status: "PROCESSING", allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_3" }] })] });
    const decided = await keepFailedLaterCardRefundsOwed(tx as never, {
      paymentId: "pay-1",
      paymentTransactionId: "txn-1",
      seen: [
        { refund: { ...REFUND, id: "re_a", payment_intent: "pi_named" }, kind: "transition" },
        { refund: { ...REFUND, id: "re_b", payment_intent: null }, kind: "transition" },
        { refund: { ...REFUND, id: "re_3" }, kind: "replayed" },
      ],
      fallbackPaymentIntentId: "pi_fallback",
    });
    expect(decided.debts.map((debt) => [debt.stripeRefundId, debt.paymentIntentId])).toEqual([
      ["re_a", "pi_named"],
      ["re_b", "pi_fallback"],
    ]);
    expect(decided.readAsRefused).toEqual(["re_3"]);
  });

  it("reads nothing when nothing was seen", async () => {
    const tx = fakeTx();
    expect(await keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: [] })).toEqual({ debts: [], readAsRefused: [] });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
});

/**
 * How the words for a refund held on its own row must end: a row that still owes something is refused by procedure B
 * (`docs/MAINTENANCE.md`), so an officer who finds the member has had it all is not sent there for it. Nor is one who paid it
 * by bank and has not recorded that told to leave the row as it is: it would read as owed to the next officer, who pays again.
 */
const endsAsHeld = (reference = "") =>
  new RegExp(
    `${escapeRegExp('If a bank transfer has already been made for this card refund and no card refund records that money yet, do not pay it again: record it with Paid another way. If one transfer paid more than one card refund, record on each only its own share. If it was for only part and they are still short, write it in Comments on the member\'s record now, pay the rest, then record both together. If it was for only part and they are not still short, record that part and choose that the club keeps the rest. Where Stuck States does not offer Paid another way, write it in Comments. Otherwise, if they have already had it all, including by money another card refund records, never use Paid another way: close it with Nothing left owed where Stuck States offers that, and otherwise leave it there while the app shows an amount owed on it. What follows is only for one the app shows as owing nothing. If nothing is left owed, there is nothing to close there: ask a developer to follow procedure B of "Repair a card refund Stuck States cannot settle" in docs/MAINTENANCE.md')}${escapeRegExp(reference)}\\.$`,
  );

describe("the officers' alert", () => {
  const debt = { operationId: "op-1", bookingId: "booking-1", paymentIntentId: "pi_1", amountCents: 4_000, stripeRefundId: "re_1" };
  const messageOf = () => (alertPaymentRecoveryOfficers.mock.calls[0] as unknown as [{ errorMessage: string }])[0].errorMessage;

  it.each([
    ["raised", /\$40\.00 .*will be asked for again automatically/],
    ["re-planned", /will be asked for again automatically/],
    // #4368 (#4361 decision 7): each says to settle it with Paid another way, never a new dashboard refund.
    ["re-planned-dead", /retries are already spent: pay the member another way and close it under "Card refunds Stripe gave up on" in Stuck States: settle it with "Paid another way", never with a new refund in the Stripe dashboard\.$/],
    ["raised-dead", /will not be asked for again automatically: pay the member another way and close it under "Card refunds Stripe gave up on" in Stuck States: settle it with "Paid another way", never with a new refund in the Stripe dashboard\.$/],
    ["raised-backlog", /before this release .* check whether the member has already been paid back, and close it under "Card refunds Stripe gave up on" in Stuck States: settle it with "Paid another way", never with a new refund in the Stripe dashboard\.$/],
    // #4210 (#4361 decision 7): settle it with Paid another way, never a new dashboard refund.
    ["raised-after-paid-another-way", /\$40\.00 failed after the card refund that made it, or one raised for the same debt, was closed "Paid another way"\. .*not asked for again automatically\. Check whether the member is still owed anything: after a part close the figure can include what that close recorded as no longer owed, so check its record before paying\. .*settle it with "Paid another way", never with a new refund in the Stripe dashboard\. /],
    // #5535: a debt it may have been sent for is owed on another row already.
    ["raised-debt-may-have-moved", /\$40\.00 failed\. More than one card refund on this booking could have made it, .*not asked for again automatically\. Check this booking's other card refunds and the bank before paying\. .*settle it with "Paid another way", never with a new refund in the Stripe dashboard\./],
    // #5535: another refund may have paid the same debt.
    ["raised-may-be-paid", /\$40\.00 failed\. Another refund on this booking may already have paid the member what it was for, .*not asked for again automatically\. Add up what the member has had back, by card and by bank transfer, and what this booking's other card refunds are still to send, and compare it with what they were due back before paying\. If they are still short, .*settle it with "Paid another way", never with a new refund in the Stripe dashboard\./],
    ["re-planned-may-be-paid", /\$40\.00 failed\. Another refund on this booking may already have paid the member what it was for, .*what this booking's other card refunds are still to send, .*settle it with "Paid another way"/],
    // ALP-1203: made by hand, and an officer had recorded what it repaid.
    ["raised-officer-answered", /Stripe reported card refund re_1 failed, so \$40\.00 of what this booking was refunded did not go back\. An officer had recorded it as repaying a card refund on this booking, so the app left that amount out of what it sends for that one\. It is owed again, and the app does not send it\. .*settle it with "Paid another way", never with a new refund in the Stripe dashboard\./],
    // ALP-1286: a card refund was closed without its amount.
    ["raised-counted-at-close", /^Stripe refund re_1 failed, so \$40\.00 did not go back\. A card refund on this booking was closed without that amount, because the app had counted this refund as paying it\. The app does not send it\. 1\. Check whether the member has already had it\. 2\. If not, pay it by bank transfer\. 3\. Record it as Paid another way in Stuck States\. If a bank transfer already paid it, go to step 3\. If a card refund did, do not use Paid another way: tell whoever looks after the site\. Never make a new refund in Stripe\.$/],
    // #4104 review (D2): which refund, and what to do about it.
    ["not-resent", /card refund re_1 of \$40\.00 .*did not make it for this booking .* not asked for again .*pay them another way and record it; never make a new refund in the Stripe dashboard\. Raise no refund note for it in Xero: the card refund credit note raised while Stripe counted it, if there is one, already records it/],
    // #5535: a debt it was once matched to is owed on its own, so this message never asks for it again.
    ["not-resent-answered", /card refund re_1 of \$40\.00 .*paid none of this booking's card refunds, or had undone its match to one, or it was matched to one that is paid without it, .*settle that one under "Card refunds Stripe gave up on" in Stuck States if it is listed there \(if not, the app is still trying it, or it is settled\), and do not pay it a second time because of this message\. The one exception: if a card refund here was closed as paid back in part, with the club keeping the rest because this refund had paid it, the member is owed that rest now\. .*pay them another way and record it; never make a new refund in the Stripe dashboard\. Raise no refund note for it in Xero/],
    // #5535: nobody else says the other card refund is owed, and it may still be one the app is trying.
    ["owed-where-counted", /card refund re_1 and later reported it failed, so no money went back\. The app had counted it on a card refund on this booking, which owes \$40\.00 again\. If that one is listed under "Card refunds Stripe gave up on" in Stuck States, do not pay it while the app is still trying another card refund on this booking, which may send the same money: wait until each of those has finished or is listed there too\. Then open its row before you pay\. If it offers Paid another way, pay the member another way and close it with that, never with a new refund in the Stripe dashboard\. If it does not, do what the row says first\. If it is not listed, the app is still trying it: do not pay it as well\./],
    // #5535: told to wait on this refund, and it has failed; an officer may have paid already.
    ["owed-on-held-row", /card refund re_1 and later reported it failed, so no money went back\. Another card refund on this booking, which the app has stopped trying, still reads as owing \$40\.00: in Stuck States it says to check re_1\. If you were told to leave it there while re_1 counted, that no longer holds\. Add up what the member has had back, .*before paying\. .*do what the row says first\. .*do not pay it as well\. /],
    // #5535: the member may be owed this money on a row already, so paying from this message alone could pay it twice.
    ["not-resent-may-be-held", /card refund re_1 of \$40\.00 .*did not make it for this booking .*not asked for again\. It may be the same money as another card refund on this booking, which still owes \$40\.00, so do not pay for both\. If that one is listed under "Card refunds Stripe gave up on" .*do not pay it as well\. Only if re_1 was made for something else the member is still owed, pay them that another way too and record it; never make a new refund in the Stripe dashboard\. Raise no refund note for it in Xero/],
    ["owed-elsewhere", /card refund re_1 and later reported it failed\. .*nothing is owed on that one\. .*a different card refund on this booking, which is still owed \$40\.00\. If that one is listed under "Card refunds Stripe gave up on" in Stuck States, do not pay it while the app is still trying another card refund on this booking, which may send the same money: wait until each of those has finished or is listed there too\. Then open its row before you pay\. If it offers Paid another way, pay the member another way and close it with that, never with a new refund in the Stripe dashboard\. If it does not, do what the row says first\. If it is not listed, the app is still trying it: do not pay it as well\./],
  ] as const)("says what a %s decision means, once", async (outcome, words) => {
    await alertFailedLaterCardRefunds([{ ...debt, outcome } as FailedLaterCardRefundDebt]);
    expect(alertPaymentRecoveryOfficers).toHaveBeenCalledTimes(1);
    expect(messageOf()).toMatch(words);
  });

  const HELD = ["raised-after-paid-another-way", "raised-debt-may-have-moved", "raised-may-be-paid", "re-planned-may-be-paid", "owed-on-held-row"] as const;
  it.each(HELD)("MUTATION: %s sends nobody to a repair that refuses a row still owing, to the end of the message", async (outcome) => {
    await alertFailedLaterCardRefunds([{ ...debt, outcome }]);
    expect(messageOf()).toMatch(endsAsHeld());
  });

  it.each(HELD.slice(0, 4).map((outcome) => [outcome, outcome === "raised-after-paid-another-way" ? " (#4210)" : " (#5535)"] as const))("MUTATION: nor does the row itself say so (%s)", (outcome, reference) => {
    expect(failedLaterLastError("re_1", outcome)).toMatch(endsAsHeld(reference));
    expect(lastErrorSuggestsStripeMayHaveRefunded(failedLaterLastError("re_1", outcome))).toBe(false);
  });

  it("MUTATION (ALP-1286): the row a bank close's part is owed on says the same, and does not read as a refund Stripe may have made", () => {
    const words = failedLaterLastError("re_1", "raised-counted-at-close");
    expect(words).toMatch(/^Stripe refund re_1 failed, so the amount owed here did not go back\. A card refund on this booking was closed without that amount.*3\. Record it as Paid another way in Stuck States\. .*Never make a new refund in Stripe\. \(ALP-1286\)\.$/);
    expect([lastErrorSuggestsStripeMayHaveRefunded(words), refundsToCheckIn(words)]).toEqual([false, []]);
  });

  it("names every refund the same delivery reported failed for one held row", async () => {
    await alertFailedLaterCardRefunds([{ ...debt, outcome: "owed-on-held-row", otherRefundIds: ["re_2"] }]);
    expect(messageOf()).toMatch(/card refund re_1 and re_2 and later reported both failed, .*it says to check re_1 and re_2\. If you were told to leave it there while re_1 and re_2 counted, that no longer holds\./);
    alertPaymentRecoveryOfficers.mockClear();
    await alertFailedLaterCardRefunds([{ ...debt, outcome: "owed-on-held-row", otherRefundIds: ["re_2", "re_3"] }]);
    expect(messageOf()).toContain("card refund re_1 and re_2 and re_3 and later reported all of them failed, ");
  });

  it("MUTATION: says what the row it names still owes, where that is not what the failed refund was for", async () => {
    await alertFailedLaterCardRefunds([{ ...debt, outcome: "not-resent-may-be-held", rowOwesCents: 5_500 }]);
    expect(messageOf()).toMatch(/card refund re_1 of \$40\.00 .*another card refund on this booking, which still owes \$55\.00, so do not pay for both\./);
  });

  it("names no operation for a refund nothing owes", async () => {
    await alertFailedLaterCardRefunds([{ ...debt, operationId: null, paymentIntentId: null, outcome: "not-resent" }]);
    expect(alertPaymentRecoveryOfficers.mock.calls[0]?.[0]).toMatchObject({ operationId: undefined, paymentIntentId: "" });
  });

  it("sends nothing for nothing, and never throws", async () => {
    await alertFailedLaterCardRefunds([]);
    expect(alertPaymentRecoveryOfficers).not.toHaveBeenCalled();
    alertPaymentRecoveryOfficers.mockRejectedValueOnce(new Error("mail down"));
    await expect(alertFailedLaterCardRefunds([{ ...debt, outcome: "raised" }])).resolves.toBeUndefined();
  });
});

// #4166 (F1): the row raised to owe a refund records which row made it - by the
// metadata that row's runner sends, never by amount alone - so the booking page
// tells a cancel's failed refund from another door's of the same amount.
describe("#4166: the new row records which row made the refund, by what was sent", () => {
  const CLOSED_AT = new Date("2026-06-20T00:00:10.000Z");
  const cancelRow = row({
    id: "op-cancel",
    status: "SUCCEEDED",
    nextRetryAt: null,
    idempotencyKey: "booking_cancel_refund_recovery_booking-1",
    succeededAt: CLOSED_AT,
  });
  const APPEAL = { bookingId: "booking-1", reason: "refund_appeal_approved", refundRequestId: "rr-1" };
  const recorded = (stripeRefundId: string, status: string, at: Date) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: 4_000, status, createdAt: at, stripeCreatedAt: at });
  /** R, an approved appeal's refund made inline (no row), recorded first; X, the cancel's - both $40.00 on txn-1, inside the cancel row's window. */
  function bothRecorded(failing: "re_appeal" | "re_1") {
    const tx = fakeTx({ rows: [cancelRow] });
    tx.paymentRefund.findMany = vi.fn(async () => [
      recorded("re_appeal", failing === "re_appeal" ? "failed" : "succeeded", new Date("2026-06-20T00:00:02.000Z")),
      recorded("re_1", failing === "re_1" ? "failed" : "succeeded", REFUNDED_AT),
    ]);
    return tx;
  }
  const madeBy = (tx: ReturnType<typeof fakeTx>) => (inserted(tx)?.allocationPlan as Array<{ madeByOperationId?: string | null }>)[0]?.madeByOperationId;

  it("the cancel's own refund: the cancel row", async () => {
    const tx = fakeTx({ rows: [cancelRow] });
    await keep(tx);
    expect(inserted(tx)?.allocationPlan).toEqual([{ paymentTransactionId: "txn-1", amountCents: 4_000, madeByOperationId: "op-cancel" }]);
  });

  it("MUTATION: X (the cancel's) fails while R of the same amount holds the cancel slice by amount: still the cancel row", async () => {
    const tx = bothRecorded("re_1");
    await keep(tx);
    expect(madeBy(tx)).toBe("op-cancel");
  });

  it("MUTATION: R (the appeal's) fails, filling the cancel slice by amount: no row of this payment sent it, so none", async () => {
    const tx = bothRecorded("re_appeal");
    await keep(tx, { ...REFUND, id: "re_appeal", metadata: APPEAL });
    expect(inserted(tx)?.idempotencyKey).toBe("card_refund_failed_later_re_appeal");
    expect(madeBy(tx)).toBeNull();
  });

  it("several rows that send the same metadata (failed-later retries): the one whose slice it fills", async () => {
    const retry = (id: string, at: Date) =>
      row({ id, status: "SUCCEEDED", nextRetryAt: null, idempotencyKey: `card_refund_failed_later_re_${id}`, stripeKeyPrefix: `card_refund_failed_later_re_${id}`, createdAt: at, succeededAt: new Date(at.getTime() + 10_000) });
    const tx = fakeTx({ rows: [retry("a", new Date("2026-06-10T00:00:00.000Z")), retry("b", RAISED_AT)] });
    await keep(tx, { ...REFUND, metadata: { bookingId: "booking-1", reason: "card_refund_failed_later" } });
    expect(madeBy(tx)).toBe("b");
  });
});

// #4166 round 3: re-planning an open failed-later row - its retry failed later
// too while the row was still open - keeps the maker its slice records.
describe("#4166: a re-planned failed-later row keeps its recorded maker", () => {
  const openFailedLater = (madeByOperationId: string | null) =>
    row({
      id: "op-fl",
      idempotencyKey: "card_refund_failed_later_re_0",
      stripeKeyPrefix: "card_refund_failed_later_re_0",
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeByOperationId }],
    });

  it.each([
    ["a row it names", "op-cancel"],
    ["none (null)", null],
  ] as const)("MUTATION: the maker recorded as %s survives the re-plan", async (_label, maker) => {
    const tx = fakeTx({ rows: [openFailedLater(maker)] });
    const decided = await keep(tx, { ...REFUND, metadata: { bookingId: "booking-1", reason: "card_refund_failed_later" } });
    expect(decided.debt).toMatchObject({ outcome: "re-planned", operationId: "op-fl" });
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(replan(tx)?.data.allocationPlan).toEqual([
      { paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"], madeByOperationId: maker },
    ]);
  });
});

// #5535: the debt an Undo raised, its recorded refund failing later: still that debt, held on the payment's other
// charges (`owedBesideSetAsideRefundsByTransaction`) and counted from when it was first raised.
describe("#5535: a re-planned row an Undo raised keeps what it is owed for and since when", () => {
  it("MUTATION: the undone refund and the time survive the re-plan", async () => {
    const undone = { undoneRefundId: "re_dash", owedSince: "2026-06-01T00:00:00.000Z" };
    const tx = fakeTx({ rows: [row({ id: "op-again", idempotencyKey: "card_refund_still_owed_answer-ans1", stripeKeyPrefix: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1", ...undone }] })] });
    const answers = { findMany: vi.fn(async ({ where }: { where: { id?: unknown } }) => (where.id ? [{ id: "ans1", paymentRecoveryOperationId: "op-closed" }] : [])), updateMany: vi.fn(async () => ({ count: 1 })) };
    expect(await keep({ ...tx, cardRefundDashboardAnswer: answers } as never)).toMatchObject({ debt: { operationId: "op-again" } });
    expect(replan(tx)?.data.allocationPlan).toEqual([{ paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"], ...undone }]);
  });

  it("so does which debt a part close left owed (`INV-PAY-190`)", async () => {
    const carried = { carriedDebt: "card_refund_failed_later_re_0_txn-1_4000" };
    const tx = fakeTx({ rows: [row({ id: "op-rest", idempotencyKey: "card_refund_still_owed_close-1", stripeKeyPrefix: null, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1", ...carried }] })] });
    expect(await keep(tx)).toMatchObject({ debt: { operationId: "op-rest" } });
    expect(replan(tx)?.data.allocationPlan).toEqual([{ paymentTransactionId: "txn-1", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"], ...carried }]);
  });
});

// #5535: C sent its own 40.00 and closed on a dashboard refund; an Undo then owed that 40.00 on E. C's refund fails later.
describe("#5535: a refund whose debt an Undo has moved", () => {
  const CLOSED_AT = new Date("2026-06-20T00:00:10.000Z");
  const sent = cardRefundOperationRefundMetadata(row());
  const slice = (over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents: 4_000, ...over });
  const c = row({ id: "op-c", status: "SUCCEEDED", nextRetryAt: null, succeededAt: CLOSED_AT, allocationPlan: [slice({ owedAgain: true })] });
  const e = (over: Partial<Row> = {}) =>
    row({ id: "op-e", status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, idempotencyKey: "card_refund_still_owed_answer-ans1", createdAt: CLOSED_AT, allocationPlan: [slice({ undoneRefundId: "re_dash" })], ...over });
  /** Another debt of 40.00 on the same charge, which no Undo moved. */
  const d = (over: Partial<Row> = {}) => row({ id: "op-d", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [slice()], ...over });
  const refundRow = (stripeRefundId: string, createdAt = REFUNDED_AT, status = "succeeded") => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: 4_000, status, createdAt, stripeCreatedAt: createdAt });
  const movedTx = (rows: Row[], { closedRowIds = [] as string[], refunds = [refundRow("re_1", REFUNDED_AT, "failed")], answers = [] as object[] } = {}) => ({
    ...fakeTx({ rows, closedRowIds }),
    paymentRefund: { findMany: vi.fn(async () => refunds) },
    cardRefundDashboardAnswer: {
      findMany: vi.fn(async ({ where }: { where: { id?: unknown } }) => (where.id ? [{ id: "ans1", paymentRecoveryOperationId: "op-c" }] : answers)),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  });
  const whys = (tx: { auditLog: { create: { mock: { calls: unknown[][] } } } }) => tx.auditLog.create.mock.calls.map(([args]) => (args as { data: { summary: string } }).data.summary);
  const nothingRaised = (tx: ReturnType<typeof movedTx>) => {
    expect(tx.paymentRecoveryOperation.createMany).not.toHaveBeenCalled();
    expect(tx.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
  };

  it("MUTATION: E owes the 40.00 while it is open, so no row owes it a second time, nobody is alerted, and the audit log says why", async () => {
    const tx = movedTx([c, e()]);
    expect((await keep(tx, { ...REFUND, metadata: sent })).debt).toBeUndefined();
    nothingRaised(tx);
    expect(whys(tx)).toEqual([expect.stringContaining("had moved to another card refund on this booking, which owes it or has settled it, so no new one is raised.")]);
    const replay = movedTx([c, e()]);
    expect(await keep(replay, { ...REFUND, metadata: sent }, { kind: "replayed" })).toEqual({});
    expect(replay.auditLog.create).not.toHaveBeenCalled();
  });

  it("MUTATION: a debt that had counted it by amount owes its 40.00 again by itself, and the officers are told once, in that amount", async () => {
    const tx = movedTx([c, d({ idempotencyKey: "booking_cancel_refund_recovery_booking-1", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null }), e()], { closedRowIds: [] });
    const metadata = { ...sent, refundSliceKey: "payment_recovery_modification_refund_op-c_txn-1_4000" };
    expect((await keep(tx, { ...REFUND, metadata })).debt).toEqual({ outcome: "owed-where-counted", operationId: "op-d", bookingId: "booking-1", paymentIntentId: "pi_1", amountCents: 4_000, stripeRefundId: "re_1" });
    nothingRaised(tx);
    expect(whys(tx)).toEqual([expect.stringContaining("the one that had counted it owes that amount again")]);
  });

  it("MUTATION: once E was paid by bank the 40.00 is held for an officer, never sent on top of that payment", async () => {
    const tx = movedTx([c, e({ status: "SUCCEEDED", succeededAt: new Date("2026-06-20T00:01:00.000Z") })], { closedRowIds: ["op-e"] });
    expect(await keep(tx, { ...REFUND, metadata: sent })).toMatchObject({ debt: { outcome: "raised-after-paid-another-way", amountCents: 4_000 } });
    expect(inserted(tx)).toMatchObject({ amountCents: 4_000, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  });

  it("MUTATION: with a debt that never moved able to have sent it too, the 40.00 is held for a person to look", async () => {
    const twin = d({ status: "SUCCEEDED", nextRetryAt: null, succeededAt: CLOSED_AT });
    const tx = movedTx([c, twin, e()]);
    expect(await keep(tx, { ...REFUND, metadata: sent })).toMatchObject({ debt: { outcome: "raised-debt-may-have-moved", amountCents: 4_000 } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  });

  // E is marked with the dashboard refund that pays it; the app's own late refund for C stands beside it in `ownRefundIds`.
  it("MUTATION: when the refund that paid E fails, the app's own that had paid the debt still pays it: E owes nothing", async () => {
    const paid = e({ allocationPlan: [slice({ undoneRefundId: "re_dash", madeRefundId: "re_1", ownRefundIds: ["re_own"] })] });
    const db = { refunds: [refundRow("re_own"), refundRow("re_1", REFUNDED_AT, "failed")] };
    const tx = movedTx([c, paid], db);
    const withPayment = {
      ...tx,
      paymentRecoveryOperation: { ...tx.paymentRecoveryOperation, findUnique: vi.fn(async () => c) },
      payment: {
        ...tx.payment,
        findUniqueOrThrow: vi.fn(async () => ({
          id: "pay-1", bookingId: "booking-1", source: "STRIPE", status: "PARTIALLY_REFUNDED", amountCents: 20_000, refundedAmountCents: 4_000, additionalAmountCents: 0, additionalPaymentStatus: null,
          _count: { transactions: 1 }, transactions: [], recoveryOperations: [c, paid], refunds: db.refunds, dashboardRefundAnswers: [],
          booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
        })),
      },
      manualRefundTask: { ...tx.manualRefundTask, findMany: vi.fn(async () => []) },
    };
    expect(await keep(withPayment as never)).toEqual({});
    expect(replan(tx)?.data.allocationPlan).toEqual([expect.objectContaining({ amountCents: 4_000, undoneRefundId: "re_dash", madeRefundId: "re_own", failedRefundIds: ["re_1"] })]);
    expect(whys(tx)).toEqual([expect.stringContaining("refund re_own had already paid the card refund it was recorded against")]);
  });
});

// #5535: the app's own 40.00 (re_1), its reply lost, and a dashboard 40.00 (re_dash) for one debt, then failures.
describe("#5535: a debt refunded twice", () => {
  const at = (second: number) => new Date(RAISED_AT.getTime() + second * 1_000);
  const slice = (over: object = {}) => ({ paymentTransactionId: "txn-1", amountCents: 4_000, ...over });
  const closed = (made: string, over: Partial<Row> = {}) => row({ id: "op-c", status: "SUCCEEDED", nextRetryAt: null, succeededAt: at(10), allocationPlan: [slice({ madeRefundId: made })], ...over });
  const refundRow = (stripeRefundId: string, status = "succeeded", second = 5) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: 4_000, status, createdAt: at(second), stripeCreatedAt: at(second) });
  const OWN: FailedLaterRefundInput = { ...REFUND, metadata: cardRefundOperationRefundMetadata(row()) };
  const DASHBOARD: FailedLaterRefundInput = { ...REFUND, id: "re_dash", metadata: {} };
  const twiceTx = (rows: Row[], refunds: object[], options: Parameters<typeof fakeTx>[0] = {}) => ({
    ...fakeTx({ rows, ...options }),
    payment: { ...fakeTx().payment, findUniqueOrThrow: vi.fn(async () => figures(rows, refunds)) },
    paymentRefund: { findMany: vi.fn(async () => refunds as never) },
    cardRefundDashboardAnswer: { findMany: vi.fn(async () => []), updateMany: vi.fn(async () => ({ count: 0 })) },
  });
  const ownFailed = [refundRow("re_1", "failed"), refundRow("re_dash")];

  it("MUTATION: only the app's own fails, and the dashboard one paid the debt: nothing is owed, and the audit log says why", async () => {
    const tx = twiceTx([closed("re_dash")], ownFailed);
    expect((await keep(tx, OWN)).debt).toBeUndefined();
    expect(inserted(tx)).toBeUndefined();
    // Each refund can have a credit note in Xero, and only one of them now counts: the line says where that is listed.
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ summary: expect.stringMatching(/; what it was made for was paid by another refund, so nothing more is owed\. If the credit notes raised in Xero for this booking's card refunds now come to more than was refunded, the Xero reconciliation report lists it under "Stripe refund coverage above the refunded total", to correct in Xero\.$/) }) }));
  });

  it("MUTATION: with a cancellation worked out while both counted, the 40.00 is held for an officer", async () => {
    const tx = twiceTx([closed("re_dash")], ownFailed);
    tx.bookingEvent.findMany = vi.fn(async () => [{ occurredAt: at(20) }]);
    expect(await keep(tx, OWN)).toMatchObject({ debt: { outcome: "raised-may-be-paid", amountCents: 4_000 } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: expect.stringContaining("may already have paid the member") });
  });

  it("MUTATION: with a booking change part way through under lock(1), the 40.00 is held: what it sized cannot be read", async () => {
    const tx = twiceTx([closed("re_dash")], ownFailed, { globalFree: false });
    expect(await keep(tx, OWN)).toMatchObject({ debt: { outcome: "raised-may-be-paid", amountCents: 4_000 } });
    // Asked for only where the debt would be called paid: one nothing else pays is owed without it.
    const owed = twiceTx([closed("re_1")], [refundRow("re_1", "failed")], { globalFree: false });
    expect(await keep(owed, OWN)).toMatchObject({ debt: { outcome: "raised" } });
    expect(owed.$queryRaw).not.toHaveBeenCalled();
  });

  it("MUTATION: with the debt's row closed Paid another way, it is held as that close's, not dropped", async () => {
    const tx = twiceTx([closed("re_dash")], ownFailed, { closedRowIds: ["op-c"] });
    expect(await keep(tx, OWN)).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
  });

  it("MUTATION: closed on the app's own with an unmatched dashboard one beside it, the 40.00 is held, not sent again", async () => {
    const tx = twiceTx([closed("re_1")], ownFailed);
    expect(await keep(tx, OWN)).toMatchObject({ debt: { outcome: "raised-may-be-paid" } });
    // The other way round the runner finds the app's own refund before it sends, and names it.
    const other = twiceTx([closed("re_dash")], [refundRow("re_1"), refundRow("re_dash", "failed")]);
    expect(await keep(other, DASHBOARD)).toMatchObject({ debt: { outcome: "raised" } });
    // On a row its amount alone ties to the refund, the same.
    const unmarked = twiceTx([closed("re_1", { allocationPlan: [slice()] })], [refundRow("re_1", "failed", 4), refundRow("re_dash", "succeeded", 11)]);
    expect(await keep(unmarked, OWN)).toMatchObject({ debt: { outcome: "raised-may-be-paid" } });
  });

  it("MUTATION: the dashboard one fails after the app's own already had a row raised for the debt: held, not a second one sent", async () => {
    const raised = row({ id: "op-f", status: "PENDING", idempotencyKey: "card_refund_failed_later_re_1", createdAt: at(20), allocationPlan: [slice({ madeByOperationId: "op-c" })] });
    const tx = twiceTx([closed("re_dash"), raised], [refundRow("re_1", "failed"), refundRow("re_dash", "failed")]);
    expect(await keep(tx, DASHBOARD)).toMatchObject({ debt: { outcome: "raised-may-be-paid" } });
  });

  describe("the dashboard one marked on the row while it is open", () => {
    const marked = () => row({ allocationPlan: [slice({ madeRefundId: "re_dash" })] });
    const dashFailed = [refundRow("re_1"), refundRow("re_dash", "failed", 6)];

    it("moves the slice on when nothing was worked out since the app's own was recorded: that one pays it", async () => {
      const tx = twiceTx([marked()], dashFailed);
      expect(await keep(tx, DASHBOARD)).toMatchObject({ debt: { outcome: "re-planned", operationId: "op-open" } });
      expect(inserted(tx)).toBeUndefined();
    });

    it("MUTATION: after a cancellation worked out while both counted, the 40.00 is held on a row of its own", async () => {
      const tx = twiceTx([marked()], dashFailed);
      tx.bookingEvent.findMany = vi.fn(async () => [{ occurredAt: at(20) }]);
      expect(await keep(tx, DASHBOARD)).toMatchObject({ debt: { outcome: "raised-may-be-paid", amountCents: 4_000 } });
      expect(replan(tx)).toBeUndefined();
      expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: [expect.objectContaining({ madeByOperationId: "op-open" })] });
    });

    it("MUTATION: counted by its amount alone, the open slice is marked with it, so two rows never owe the 40.00", async () => {
      const refunds = [refundRow("re_1", "succeeded", 7), refundRow("re_dash", "failed", 6)];
      const answered = () => {
        const tx = twiceTx([row({ allocationPlan: [slice()] })], refunds);
        tx.bookingEvent.findMany = vi.fn(async () => [{ occurredAt: at(20) }]);
        return tx;
      };
      const tx = answered();
      expect(await keep(tx, { ...DASHBOARD, metadata: OWN.metadata })).toMatchObject({ debt: { outcome: "raised-may-be-paid" } });
      expect(replan(tx)?.data).toEqual({ allocationPlan: [expect.objectContaining({ amountCents: 4_000, madeRefundId: "re_dash" })] });
      // The row moved since it was read: Stripe makes the delivery again.
      const lost = answered();
      lost.paymentRecoveryOperation.updateMany.mockResolvedValue({ count: 0 });
      await expect(keep(lost, { ...DASHBOARD, metadata: OWN.metadata })).rejects.toThrow(FailedLaterRefundHeldError);
      expect(inserted(lost)).toBeUndefined();
    });

    it("MUTATION: with the row's tries spent, the officers are told to look for the refund that pays it now, not to pay the 40.00", async () => {
      const spent = { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null };
      const tx = twiceTx([{ ...marked(), ...spent }], dashFailed);
      expect(await keep(tx, DASHBOARD)).toMatchObject({ debt: { outcome: "re-planned-may-be-paid", operationId: "op-open" } });
      expect(replan(tx)?.data).toMatchObject({ lastError: expect.stringContaining("may already have paid the member") });
      const owed = twiceTx([{ ...marked(), ...spent }], [refundRow("re_dash", "failed", 6)]);
      expect(await keep(owed, DASHBOARD)).toMatchObject({ debt: { outcome: "re-planned-dead" } });
    });

    it("MUTATION: with the row held on refunds an officer was told to wait for, they stay named, with why, whether or not another pays it now", async () => {
      const lastError = `${refundsToCheckSentence(["re_own"])} ${APP_REFUND_HOLD_REASON} Leave it there while it counts.`;
      const spent = { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, lastError };
      const paid = twiceTx([{ ...marked(), ...spent }], dashFailed);
      expect(await keep(paid, DASHBOARD)).toMatchObject({ debt: { outcome: "re-planned-may-be-paid" } });
      const text = String(replan(paid)?.data.lastError);
      // And the one that may have paid it since is named with them.
      expect(refundsToCheckIn(text)).toEqual(["re_own", "re_1"]);
      expect(heldOnAppRefund(text)).toBe(true);
      expect(text).toContain("may already have paid the member");
      // Owed again: the slice moves here, over the words it read, and `tellOfHeldRows` says that the refund has failed.
      const owed = twiceTx([{ ...marked(), ...spent }], [refundRow("re_dash", "failed", 6)]);
      expect(await keep(owed, DASHBOARD)).toMatchObject({ debt: { outcome: "owed-on-held-row", operationId: "op-open", amountCents: 4_000 }, owedOn: ["op-open"] });
      expect(replan(owed)).toMatchObject({ where: { lastError }, data: { lastError } });
    });
  });

  describe("on the newer of two equal debts, both rows open, which other refunds then pay by their amount", () => {
    const newer = (over: Partial<Row> = {}) => row({ createdAt: at(1), stripeKeyPrefix: "newer", allocationPlan: [slice()], ...over });
    const keyed = { ...OWN, metadata: { ...OWN.metadata, [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey("newer", slice()) } };
    const older = row({ id: "op-d", idempotencyKey: "payment_recovery_modification_refund_mod-2", allocationPlan: [slice()] });
    const others = (count: number) => [refundRow("re_1", "failed"), ...[refundRow("re_a", "succeeded", 6), refundRow("re_b", "succeeded", 7)].slice(0, count)];

    const spent = { attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null };

    it("MUTATION: with its tries spent, says the refund counted on the other debt may have paid it, and names both", async () => {
      const tx = twiceTx([newer(spent), older], others(1));
      expect(await keep(tx, keyed)).toMatchObject({ debt: { outcome: "re-planned-may-be-paid", operationId: "op-open" }, alsoOwing: { outcome: "owed-where-counted", operationId: "op-d", amountCents: 4_000 }, owedOn: ["op-d"] });
      expect(replan(tx)?.data).toMatchObject({ lastError: expect.stringContaining("may already have paid the member") });
      // Marked with the failed refund, too: by the marks alone nobody would say that the other one owes.
      const marked = twiceTx([newer({ ...spent, allocationPlan: [slice({ madeRefundId: "re_1" })] }), older], others(1));
      expect(await keep(marked, keyed)).toMatchObject({ debt: { outcome: "re-planned-may-be-paid", operationId: "op-open" }, alsoOwing: { outcome: "owed-where-counted", operationId: "op-d" } });
    });

    it("MUTATION: with the other's tries spent as well, names only the row that now owes", async () => {
      const tx = twiceTx([closed("re_c"), newer(spent), { ...older, ...spent }], [refundRow("re_c", "succeeded", 4), ...others(1)]);
      expect(await keep(tx, keyed)).toMatchObject({ debt: { outcome: "owed-where-counted", operationId: "op-d", amountCents: 4_000 }, owedOn: ["op-d"] });
      expect(replan(tx)?.data).toMatchObject({ lastError: expect.stringContaining("may already have paid the member") });
    });

    it.each([["is tried as well", older], ["is held", { ...older, ...spent }]])("MUTATION: with tries left it is asked for again, and the row that owes is named beside it, where that one %s", async (_which, other) => {
      const tx = twiceTx([newer(), other], others(1));
      expect(await keep(tx, keyed)).toMatchObject({ debt: { outcome: "re-planned", operationId: "op-open" }, alsoOwing: { outcome: "owed-where-counted", operationId: "op-d" }, owedOn: ["op-d"] });
    });

    it("MUTATION: a row raised for the same debt may have paid it, so the 40.00 is held on a row of its own", async () => {
      const raised = row({ id: "op-e", status: "SUCCEEDED", nextRetryAt: null, succeededAt: at(20), idempotencyKey: "card_refund_failed_later_re_x", createdAt: at(15), allocationPlan: [slice({ madeByOperationId: "op-open", madeRefundId: "re_e" })] });
      const tx = twiceTx([newer(spent), older, raised], [...others(1), refundRow("re_x", "failed", 8), refundRow("re_e", "succeeded", 16)]);
      expect(await keep(tx, keyed)).toMatchObject({ debt: { outcome: "raised-may-be-paid", amountCents: 4_000 } });
    });

    it("MUTATION: is told even where neither then owes, as the refund that takes it had paid the other debt", async () => {
      const tx = twiceTx([newer(), older], others(2));
      expect(await keep(tx, keyed)).toMatchObject({ debt: { outcome: "re-planned", operationId: "op-open" }, alsoOwing: undefined });
      expect(replan(tx)?.data).toMatchObject({ allocationPlan: [expect.objectContaining({ failedRefundIds: ["re_1"] })] });
    });
  });

  it("MUTATION: once the row raised for the dashboard one is held, the app's own failing tells the officers of it, or rolls back", async () => {
    const spent = row({ id: "op-f", status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, idempotencyKey: "card_refund_failed_later_re_dash", createdAt: at(20), allocationPlan: [slice({ madeByOperationId: "op-c" })], lastError: "Stripe refund to check: re_1. Held." });
    const both = [closed("re_dash"), spent];
    const refunds = [refundRow("re_1", "failed"), refundRow("re_dash", "failed", 6)];
    const heldTx = (moved: number, rows: Row[] = both) => twiceTx(rows, refunds, { moved });
    const fails = (tx: ReturnType<typeof heldTx>, kind: FailedLaterKind = "transition") =>
      keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: [{ refund: OWN, kind }], fallbackPaymentIntentId: "pi_1" });
    const tx = heldTx(1);
    expect((await fails(tx)).debts).toEqual([expect.objectContaining({ outcome: "owed-on-held-row", operationId: "op-f", stripeRefundId: "re_1", amountCents: 4_000 })]);
    expect(inserted(tx)).toBeUndefined();
    expect(tx.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ summary: expect.stringContaining("is on card refund op-f, so no new one is raised.") }) }));
    await expect(fails(heldTx(0))).rejects.toThrow(FailedLaterRefundHeldError);
    // The same delivery again: nobody is told twice.
    const replay = heldTx(1);
    expect((await fails(replay, "replayed")).debts).toEqual([]);
    expect(replay.paymentRecoveryOperation.updateMany).not.toHaveBeenCalled();
    // Nor is what it paid before read back: no row owes more by it.
    expect(replay.payment.findUniqueOrThrow).not.toHaveBeenCalled();
    // One first seen as a replay still moves the held row's own slice, so that row is told of once.
    const own = heldTx(1, [row({ status: "FAILED", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, allocationPlan: [slice({ madeRefundId: "re_1" })], lastError: "Stripe refund to check: re_dash. Held." })]);
    expect((await fails(own, "replayed")).debts).toEqual([expect.objectContaining({ outcome: "owed-on-held-row", operationId: "op-open", stripeRefundId: "re_1", amountCents: 4_000 })]);
    expect(own.paymentRecoveryOperation.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({ data: { lastError: expect.stringContaining("Stripe has since reported") } }));
  });

  it("MUTATION: both fail in one delivery, the unmarked first in Stripe's list or last: one row owes the 40.00", async () => {
    const both = [refundRow("re_1", "failed"), refundRow("re_dash", "failed", 6)];
    for (const refunds of [[OWN, DASHBOARD], [DASHBOARD, OWN]]) {
      const tx = twiceTx([closed("re_dash")], both, { cutoff: at(-60) });
      const { debts } = await keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: refunds.map((refund) => ({ refund, kind: "transition" as const })), fallbackPaymentIntentId: "pi_1" });
      expect(debts).toEqual([expect.objectContaining({ outcome: "raised", stripeRefundId: "re_dash", amountCents: 4_000 })]);
      expect(tx.auditLog.create.mock.calls.map(([args]) => (args as { data: { entityId: string } }).data.entityId)).toEqual(["re_1"]);
    }
  });

  // ALP-1203: a bank payment of 10.00 closed the row counting the app's own 40.00, and an officer named the row for the dashboard 40.00.
  it("MUTATION: both fail in one delivery on a row a bank payment closed, one of them named for it by an officer: whichever comes first, the 40.00 is owed once", async () => {
    const answers = [{ stripeRefundId: "re_dash", answered: true, source: "officer", paymentRecoveryOperationId: "op-c", sliceIndex: null }];
    const close = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-c", createdAt: at(10), amountCents: 1_000, raisedAmountCents: 1_000 };
    for (const refunds of [[OWN, DASHBOARD], [DASHBOARD, OWN]]) {
      const rows = [closed("re_1", { amountCents: 5_000, allocationPlan: [slice({ countedAtClose: "re_1" }), slice({ amountCents: 1_000 })] })];
      const tx = twiceTx(rows, [refundRow("re_1", "failed"), refundRow("re_dash", "failed", 6)], { closedRowIds: ["op-c"] });
      Object.assign(tx.cardRefundDashboardAnswer, { create: vi.fn(), findMany: vi.fn(async ({ where }: { where: { stripeRefundId?: { in: string[] } } }) => answers.filter((each) => where.stripeRefundId?.in.includes(each.stripeRefundId) ?? true)) });
      Object.assign(tx.paymentRecoveryOperation, { findUnique: vi.fn(async () => rows[0]) });
      tx.manualRefundTask = { ...tx.manualRefundTask, findMany: vi.fn(async () => [close]) } as never;
      tx.paymentRecoveryOperation.createMany = vi.fn(async (args: unknown) => {
        rows.push(row({ id: "op-new", ...(args as { data: Array<Partial<Row>> }).data[0], createdAt: at(30) }));
        return { count: 1 };
      });
      const { debts } = await keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: refunds.map((refund) => ({ refund, kind: "transition" as const })), fallbackPaymentIntentId: "pi_1" });
      expect(debts).toHaveLength(2);
      expect(debts).toContainEqual(expect.objectContaining({ outcome: "raised-after-paid-another-way", stripeRefundId: "re_1", amountCents: 4_000 }));
      expect(debts).toContainEqual(expect.objectContaining({ outcome: "not-resent-answered", stripeRefundId: "re_dash", operationId: null }));
      expect(tx.paymentRecoveryOperation.createMany).toHaveBeenCalledTimes(1);
    }
  });

  // ALP-1286: a bank payment of 10.00 closed the row counting the dashboard 40.00, of which nobody has said anything. The app's own 40.00 landed since.
  it("MUTATION: one a bank close counted on fails, alone or with the app's own that landed late: the 40.00 is owed once, whichever Stripe lists first", async () => {
    const close = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-c", createdAt: at(10), amountCents: 1_000, raisedAmountCents: 1_000 };
    const fails = async (refunds: FailedLaterRefundInput[], isOwnRecorded = true, raisedBefore: Row[] = []) => {
      const rows = [closed("re_1", { amountCents: 5_000, allocationPlan: [slice({ countedAtClose: "re_dash", ...(isOwnRecorded ? { madeRefundId: "re_1" } : {}) }), slice({ amountCents: 1_000 })] }), ...raisedBefore];
      const failing = (id: string) => (raisedBefore.length > 0 || refunds.some((each) => each.id === id) ? "failed" : "succeeded");
      const recorded = [refundRow("re_dash", failing("re_dash")), ...(isOwnRecorded ? [refundRow("re_1", failing("re_1"), 20)] : [])];
      const tx = twiceTx(rows, recorded, { closedRowIds: ["op-c"], cutoff: at(-60) });
      tx.manualRefundTask = { ...tx.manualRefundTask, findMany: vi.fn(async () => [close]) } as never;
      tx.paymentRecoveryOperation.createMany = vi.fn(async (args: unknown) => {
        rows.push(row({ id: "op-new", ...(args as { data: Array<Partial<Row>> }).data[0], createdAt: at(30) }));
        return { count: 1 };
      });
      const { debts } = await keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: refunds.map((refund) => ({ refund, kind: "transition" as const })), fallbackPaymentIntentId: "pi_1" });
      return { raised: rows.slice(1), outcomes: debts.map(({ outcome, stripeRefundId }) => [stripeRefundId, outcome]) };
    };
    const alone = await fails([DASHBOARD], false);
    expect(alone.outcomes).toEqual([["re_dash", "raised-counted-at-close"]]);
    expect(alone.raised).toMatchObject([{ idempotencyKey: "card_refund_failed_later_re_dash", amountCents: 4_000, status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, lastError: failedLaterLastError("re_dash", "raised-counted-at-close") }]);
    // While the late one stands, it pays that part.
    expect(await fails([DASHBOARD])).toMatchObject({ raised: [], outcomes: [["re_dash", "not-resent"]] });
    // The dashboard one failed first, and the late one landed after that: the row raised then owes it still.
    const later = await fails([OWN], true, [row({ id: "op-new", status: "PENDING", attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, nextRetryAt: null, idempotencyKey: "card_refund_failed_later_re_dash", createdAt: at(15), allocationPlan: [slice({ madeByOperationId: "op-c" })] })]);
    expect(later).toMatchObject({ raised: [{ id: "op-new" }], outcomes: [["re_1", "owed-on-held-row"]] });
    for (const refunds of [[OWN, DASHBOARD], [DASHBOARD, OWN]]) {
      expect((await fails(refunds)).raised).toMatchObject([{ idempotencyKey: "card_refund_failed_later_re_1", amountCents: 4_000 }]);
    }
  });

  // The refunds the close counted on both debts have failed and lapsed since; an officer named the row for two more, which now fail together.
  it("MUTATION: two an officer named for one such row fail in one delivery: each names the debt it was told as paying, whichever comes first", async () => {
    const close = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "card-refund-paid-another-way:op-c", createdAt: at(10), amountCents: 1_000, raisedAmountCents: 1_000 };
    const cases = [
      { debts: [3_000, 5_000], ofY: 4_000, ofZ: 3_000, owed: { re_y: [[4_000, 5_000]], re_z: [[3_000, 3_000]] } },
      { debts: [3_000, 7_000], ofY: 3_000, ofZ: 4_000, owed: { re_y: [[3_000, 3_000]], re_z: [[4_000, 7_000]] } },
    ];
    for (const { debts, ofY, ofZ, owed } of cases) for (const plan of [debts, [...debts].reverse()]) for (const order of [["re_y", "re_z"], ["re_z", "re_y"]]) {
      const cents: Record<string, number> = { re_y: ofY, re_z: ofZ };
      const rows = [closed("re_1", { amountCents: debts[0]! + debts[1]! + 1_000, allocationPlan: [...plan.map((amountCents) => slice({ amountCents, countedAtClose: `re_${amountCents}` })), slice({ amountCents: 1_000 })] })];
      const answers = Object.keys(cents).map((stripeRefundId) => ({ stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: "op-c", sliceIndex: null }));
      const recorded = [...plan.map((amountCents) => ({ ...refundRow(`re_${amountCents}`, "failed"), amountCents })), ...Object.entries(cents).map(([id, amountCents], index) => ({ ...refundRow(id, "failed", 20 + index), amountCents }))];
      const tx = twiceTx(rows, recorded, { closedRowIds: ["op-c"] });
      const payment = vi.fn(async () => ({ ...figures(rows, recorded), dashboardRefundAnswers: answers }) as never);
      Object.assign(tx.payment, { findUniqueOrThrow: payment, findUnique: payment });
      Object.assign(tx.cardRefundDashboardAnswer, { create: vi.fn(), findMany: vi.fn(async ({ where }: { where: { stripeRefundId?: { in: string[] } } }) => answers.filter((each) => where.stripeRefundId?.in.includes(each.stripeRefundId) ?? true)) });
      Object.assign(tx.paymentRecoveryOperation, { findUnique: vi.fn(async () => rows[0]) });
      tx.manualRefundTask = { ...tx.manualRefundTask, findMany: vi.fn(async () => [close]) } as never;
      tx.paymentRecoveryOperation.createMany = vi.fn(async (args: unknown) => {
        rows.push(row({ id: `op-new-${rows.length}`, ...(args as { data: Array<Partial<Row>> }).data[0], createdAt: at(30 + rows.length) }));
        return { count: 1 };
      });
      await keepFailedLaterCardRefundsOwed(tx as never, { paymentId: "pay-1", paymentTransactionId: "txn-1", seen: order.map((id) => ({ refund: { ...DASHBOARD, id, amount: cents[id]! }, kind: "transition" as const })), fallbackPaymentIntentId: "pi_1" });
      const debtOf = (amountCents: number) => raisedDebtKey(rows[0]!.idempotencyKey, slice({ amountCents }) as never);
      const raised = rows.slice(1).map((each) => [each.idempotencyKey, (each.allocationPlan as Array<{ amountCents: number; carriedDebt?: string }>).map(({ amountCents, carriedDebt }) => [amountCents, carriedDebt])]);
      expect(Object.fromEntries(raised)).toEqual(Object.fromEntries(Object.entries(owed).map(([id, of]) => [`card_refund_failed_later_${id}`, of.map(([amountCents, debt]) => [amountCents, debtOf(debt!)])])));
    }
  });
});

// #4210 (`INV-PAY-142`; owner, #4361 decision 4): a refund whose row a "Paid
// another way" close settled is never re-sent automatically: it is raised held
// (attempts spent) for an officer, and alerted. The real-database proof is
// `card-refund-failed-later-after-paid-another-way.realdb.test.ts`.
describe("ALP-1203: a refund that paid a raised row's debts in one sum fails", () => {
  const closedRow = (...marks: Array<string | undefined>) => row({
    id: "op-owed", status: "SUCCEEDED", attempts: 5, nextRetryAt: null, idempotencyKey: "card_refund_still_owed_rec-1", amountCents: 4_000, succeededAt: new Date("2026-06-20T00:00:10.000Z"),
    allocationPlan: [1_000, 3_000].map((amountCents, index) => ({ paymentTransactionId: "txn-1", amountCents, ...(marks[index] ? { madeRefundId: marks[index] } : {}) })),
  });
  const byHand = { ...REFUND, metadata: null };

  it("MUTATION: each debt is owed again on a slice of its own, held for an officer and never sent", async () => {
    const tx = fakeTx({ rows: [closedRow("re_1", "re_1")] });
    expect((await keep(tx, byHand)).debt).toMatchObject({ outcome: "raised-officer-answered", amountCents: 4_000 });
    expect(inserted(tx)).toMatchObject({ amountCents: 4_000, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    expect(inserted(tx)?.allocationPlan).toEqual([
      { paymentTransactionId: "txn-1", amountCents: 1_000, madeByOperationId: "op-owed" },
      { paymentTransactionId: "txn-1", amountCents: 3_000, madeByOperationId: "op-owed" },
    ]);
  });

  it("one that paid a single debt is raised and sent as before", async () => {
    const tx = fakeTx({ rows: [{ ...closedRow(), allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1" }] }] });
    expect((await keep(tx, byHand)).debt).toMatchObject({ outcome: "raised" });
    expect(inserted(tx)).toMatchObject({ attempts: 0, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeByOperationId: "op-owed" }] });
  });
});

describe("#4210: held for an officer when the row that made it was closed Paid another way", () => {
  const CLOSED_AT = new Date("2026-06-20T00:00:10.000Z");
  const closedRow = (over: Partial<Row> = {}) =>
    row({ id: "op-cancel", status: "SUCCEEDED", attempts: 5, nextRetryAt: null, idempotencyKey: "booking_cancel_refund_recovery_booking-1", succeededAt: CLOSED_AT, ...over });
  const closeQuery = (tx: ReturnType<typeof fakeTx>) => tx.manualRefundTask.count.mock.calls[0]?.[0] as { where: Record<string, unknown> } | undefined;

  it("MUTATION: the cancel row that sent it, closed: raised with its attempts spent, never claimed", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 1 });
    expect((await keep(tx)).debt).toEqual({ outcome: "raised-after-paid-another-way", operationId: "op-new", bookingId: "booking-1", paymentIntentId: "pi_1", amountCents: 4_000, stripeRefundId: "re_1" });
    expect(inserted(tx)).toMatchObject({ status: "PENDING", idempotencyKey: "card_refund_failed_later_re_1", amountCents: 4_000, attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
    expect(String(inserted(tx)?.lastError)).toMatch(/closed "Paid another way".*settle it with "Paid another way", never with a new refund in the Stripe dashboard\. /);
    expect(String(inserted(tx)?.lastError)).toMatch(endsAsHeld(" (#4210)"));
    // Stripe sent nothing for it: the held row carries no "Stripe may have refunded" warning.
    expect(lastErrorSuggestsStripeMayHaveRefunded(String(inserted(tx)?.lastError))).toBe(false);
  });

  it("MUTATION: asks for a COMPLETED close record keyed on that row, by every key a close of it can carry", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 1 });
    await keep(tx);
    expect(closeQuery(tx)).toEqual({
      where: {
        kind: "CANCELLED_BOOKING_HAND_BACK",
        status: "COMPLETED",
        occurrenceKey: {
          in: ["card-refund-paid-another-way:op-cancel", "card-refund-paid-another-way:op-cancel:note-after-receipt", "card-refund-paid-another-way:op-cancel:no-xero-note"],
        },
      },
    });
  });

  it("with no close on it, unchanged: re-sent automatically", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 0 });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised" } });
    expect(inserted(tx)).toMatchObject({ attempts: 0 });
  });

  it("MUTATION: a refund no row's runner sent is weighed by the row whose slice it fills", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 1 });
    const appeal = { ...REFUND, metadata: { bookingId: "booking-1", reason: "refund_appeal_approved", refundRequestId: "rr-1" } };
    expect(await keep(tx, appeal)).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
    expect(closeQuery(tx)?.where.occurrenceKey).toEqual({ in: expect.arrayContaining(["card-refund-paid-another-way:op-cancel"]) });
  });

  it("a retry that fails too, or one made before the cutoff, is held the same way, said as the close's", async () => {
    const retry = { ...REFUND, metadata: { bookingId: "booking-1", reason: bookingModificationRefundReasonForKeyPrefix("card_refund_failed_later_re_0") } };
    const tx = fakeTx({ rows: [closedRow({ idempotencyKey: "card_refund_failed_later_re_0", stripeKeyPrefix: "card_refund_failed_later_re_0" })], closes: 1 });
    expect(await keep(tx, retry, { cutoffSeconds: Number.POSITIVE_INFINITY })).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  });

  it("an open row that counted it is re-planned as before: no close can be on it, and none is read", async () => {
    const tx = fakeTx({ rows: [row({ allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeRefundId: "re_1" }] })], closes: 1 });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "re-planned" } });
    expect(tx.manualRefundTask.count).not.toHaveBeenCalled();
  });

  it("a refund that names no booking is not resent, as before, and reads no close", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 1 });
    expect(await keep(tx, { ...REFUND, metadata: {} })).toMatchObject({ debt: { outcome: "not-resent" } });
    expect(tx.manualRefundTask.count).not.toHaveBeenCalled();
  });

  // #4210 review (F1): two edits of one reason send the same metadata, and an edit door raises its row only
  // after its inline attempt throws - so neither row can fill a slice with a refund made before it.
  it("MUTATION (F1): two rows send what it carries and it fills neither: the closed one still holds it", async () => {
    const AFTER = new Date("2026-06-20T00:00:20.000Z");
    const edit = (id: string, key: string, over: Partial<Row> = {}) => row({ id, idempotencyKey: key, createdAt: AFTER, ...over });
    const r1 = edit("op-r1", "payment_recovery_modification_refund_mod-1", { status: "SUCCEEDED", attempts: 5, nextRetryAt: null, succeededAt: new Date("2026-06-20T00:00:30.000Z") });
    const r2 = edit("op-r2", "payment_recovery_modification_refund_mod-2", { status: "SUCCEEDED", attempts: 1, nextRetryAt: null, succeededAt: new Date("2026-06-20T00:00:40.000Z") });
    const metadata = cardRefundOperationRefundMetadata(r1);
    expect(cardRefundOperationRefundMetadata(r2)).toEqual(metadata);
    const tx = fakeTx({ rows: [r1, r2], closedRowIds: ["op-r1"] });
    expect(await keep(tx, { ...REFUND, metadata })).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS, allocationPlan: [expect.objectContaining({ madeByOperationId: null })] });
    // With no close on either, unchanged: live.
    const open = fakeTx({ rows: [r1, r2], closedRowIds: [] });
    expect(await keep(open, { ...REFUND, metadata })).toMatchObject({ debt: { outcome: "raised" } });
  });

  // #5535: the app's own refund (re_1) lost its reply, a dashboard refund closed the row and failed, and that
  // failure's row was paid by bank. Then re_1 fails too.
  const raisedRow = (id: string, madeByOperationId: string, over: Partial<Row> = {}) =>
    row({ id, idempotencyKey: `card_refund_failed_later_re_${id}`, status: "SUCCEEDED", nextRetryAt: null, succeededAt: CLOSED_AT, createdAt: CLOSED_AT,
      allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 4_000, madeByOperationId }], ...over });

  it.each([
    ["the row raised for the first failure", [raisedRow("op-F", "op-cancel")], ["op-F"]],
    ["a row raised for that row's own failure", [raisedRow("op-G", "op-F"), raisedRow("op-F", "op-cancel")], ["op-G"]],
  ])("holds a second failure of one debt when %s was closed Paid another way", async (_what, raised, closedRowIds) => {
    const tx = fakeTx({ rows: [closedRow(), ...raised], closedRowIds });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  });

  it.each([
    ["no close", raisedRow("op-F", "op-cancel"), []],
    ["the close of a row raised for another debt", raisedRow("op-F", "op-other"), ["op-F"]],
  ])("sends it as before with %s", async (_what, raised, closedRowIds) => {
    const tx = fakeTx({ rows: [closedRow(), raised], closedRowIds });
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised" } });
  });

  it("MUTATION (C2): recorded after the close, it fills no slice: held through the row that sent it", async () => {
    const tx = fakeTx({ rows: [closedRow()], closedRowIds: ["op-cancel"] });
    const LATER = new Date("2026-06-20T00:01:00.000Z");
    tx.paymentRefund.findMany = vi.fn(async () => [
      { stripeRefundId: "re_1", paymentTransactionId: "txn-1", amountCents: 4_000, status: "failed", createdAt: LATER, stripeCreatedAt: LATER },
    ]);
    expect(await keep(tx)).toMatchObject({ debt: { outcome: "raised-after-paid-another-way" } });
    expect(inserted(tx)).toMatchObject({ attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS });
  });

  it("a second observer of the same refund writes nothing, so nothing is alerted twice", async () => {
    const tx = fakeTx({ rows: [closedRow()], closes: 1, inserted: 0 });
    expect(await keep(tx)).toEqual({});
  });
});

// #4284 (`INV-PAY-121`): which row made a failed refund is decided by the
// owed figure's attribution, so a `createdAt` tie must not let the order the
// rows or refunds were read in pick a different row. The real-database proof
// of the tie order is `card-refund-owed-tie-order.realdb.test.ts`.
describe("#4284: a createdAt tie names the same maker whatever order findOwner reads in", () => {
  const CLOSED_AT = new Date("2026-06-20T00:00:10.000Z");
  const retry = (id: string, at: Date) =>
    row({ id, status: "SUCCEEDED", nextRetryAt: null, idempotencyKey: `card_refund_failed_later_re_${id}`, stripeKeyPrefix: `card_refund_failed_later_re_${id}`, createdAt: at, succeededAt: CLOSED_AT });
  const FAILED_LATER_RETRY = { ...REFUND, metadata: { bookingId: "booking-1", reason: "card_refund_failed_later" } };
  const recorded = (stripeRefundId: string, status: string) => ({ stripeRefundId, paymentTransactionId: "txn-1", amountCents: 4_000, status, createdAt: REFUNDED_AT, stripeCreatedAt: REFUNDED_AT });
  const madeBy = (tx: ReturnType<typeof fakeTx>) => (inserted(tx)?.allocationPlan as Array<{ madeByOperationId?: string | null }>)[0]?.madeByOperationId;

  it("two rows raised at the same instant: the later id takes the refund, in either read order", async () => {
    const rows = [retry("a", RAISED_AT), retry("b", RAISED_AT)];
    for (const read of [rows, [...rows].reverse()]) {
      const tx = fakeTx({ rows: read });
      await keep(tx, FAILED_LATER_RETRY);
      expect(madeBy(tx)).toBe("b");
    }
  });

  it("two refunds recorded at the same instant: each fills the same row, in either read order", async () => {
    // re_0 comes first by `stripeRefundId`, so it fills the newest row (b) and
    // the failing re_1 the older one (a).
    const rows = [retry("a", new Date(RAISED_AT.getTime() - 1_000)), retry("b", RAISED_AT)];
    const refunds = [recorded("re_0", "succeeded"), recorded("re_1", "failed")];
    for (const read of [refunds, [...refunds].reverse()]) {
      const tx = fakeTx({ rows });
      tx.paymentRefund.findMany = vi.fn(async () => read);
      await keep(tx, FAILED_LATER_RETRY);
      expect(madeBy(tx)).toBe("a");
    }
  });

  it("both reads ask PostgreSQL for the owed figure's one order", async () => {
    const tx = fakeTx({ rows: [retry("a", RAISED_AT)] });
    await keep(tx, FAILED_LATER_RETRY);
    const orderOf = (mock: { mock: { calls: unknown[][] } }) => (mock.mock.calls[0]?.[0] as { orderBy?: unknown }).orderBy;
    expect(orderOf(tx.paymentRecoveryOperation.findMany)).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(orderOf(tx.paymentRefund.findMany)).toEqual([{ createdAt: "asc" }, { stripeRefundId: "asc" }]);
  });
});
