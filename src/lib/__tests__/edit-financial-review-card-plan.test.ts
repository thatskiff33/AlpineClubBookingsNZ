/**
 * ALP-1033 (`INV-PAY-118`, `INV-PAY-150`): the edit financial review's card
 * plan (`planEditReviewCardRefund`) leaves alone, charge by charge, the cash
 * open card refund rows still owe, and neither of its caps counts that cash
 * twice. The second cap (`assertCardRefundNotOverPromised`) already takes off
 * the cancellation's and reviews' unmade refunds, which the per-charge
 * hold-back holds too; so both caps read the refundable total net of the
 * superseded hold-back alone, and a plan still short once they pass is refused
 * after them.
 *
 * The planner, the hold-back read and the second cap all run for real, on one
 * in-memory payment. Against PostgreSQL the door is proven in
 * `door-card-refund-attribution-more.realdb.test.ts`.
 *
 * MUTATION PROOF. Base the caps on the planner's own total
 * (`planned.totalRefundableCents`, net of both hold-backs) and "counts the
 * cancellation's unmade refund once" fails: its $100.00 comes off twice. Plan
 * with the superseded hold-back alone and the same case plans onto the
 * duplicate's charge. Drop the refusal after the caps and both "short" cases
 * return a short plan.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ lockMemberCreditLedger: vi.fn(), superseded: new Map<string, number>() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/member-credit", () => ({ lockMemberCreditLedger: mocks.lockMemberCreditLedger }));
vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: vi.fn(async () => {
    let totalCents = 0;
    for (const cents of mocks.superseded.values()) totalCents += cents;
    return { byTransaction: new Map(mocks.superseded), totalCents };
  }),
}));

import { buildBookingCancellationRefundIdempotencyKey } from "@/lib/payment-recovery-keys";
import { planEditReviewCardRefund } from "@/lib/edit-financial-review-card-plan";
import { REVIEW_REFUND_EXCEEDS_CAPTURED_MESSAGE, reviewRefundOverPromisedMessage } from "@/lib/edit-financial-review-refund-refusals";
import { GlobalLockNotHeldError } from "@/lib/global-lock-held";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE } from "@/lib/manual-refund-task-settlement-refusal";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const BOOKING_ID = "booking-1";
const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));

function charge(id: string, amountCents: number, createdMinute: number) {
  return {
    id,
    paymentId: "payment-1",
    kind: "PRIMARY" as const,
    source: "STRIPE" as const,
    stripePaymentIntentId: `pi_${id}`,
    status: "SUCCEEDED" as const,
    amountCents,
    refundedAmountCents: 0,
    createdAt: at(createdMinute),
    insertionSeq: createdMinute + 1,
  };
}

type Operation = {
  id: string;
  type: string;
  status: string;
  idempotencyKey: string;
  amountCents: number;
  allocationPlan: Array<{ paymentTransactionId: string; amountCents: number }> | null;
  paymentTransactionId: string | null;
  createdAt: Date;
  succeededAt: Date | null;
  attempts: number;
  nextRetryAt: Date | null;
};

/** An open card refund row owing `cents` out of one charge by its stored plan, still being retried. */
function owing(id: string, idempotencyKey: string, transactionId: string, cents: number, overrides: Partial<Operation> = {}): Operation {
  return {
    id,
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    idempotencyKey,
    amountCents: cents,
    allocationPlan: [{ paymentTransactionId: transactionId, amountCents: cents }],
    paymentTransactionId: null,
    createdAt: at(30),
    succeededAt: null,
    attempts: 1,
    nextRetryAt: at(60),
    ...overrides,
  };
}

type KeyFilter = { idempotencyKey: string | { startsWith: string } };
type DebtWhere = {
  status: { in: string[] };
  NOT: { status: { in: string[] }; OR: [{ nextRetryAt: null }, { attempts: { gte: number } }] };
  OR: KeyFilter[];
};

/** The second cap's own filter (`unfinishedCardRefundDebts`), applied as the database would. */
function matchesDebt(operation: Operation, where: DebtWhere): boolean {
  const dead = where.NOT.status.in.includes(operation.status) && (operation.nextRetryAt === null || operation.attempts >= where.NOT.OR[1].attempts.gte);
  const keyed = where.OR.some(({ idempotencyKey }) =>
    typeof idempotencyKey === "string" ? operation.idempotencyKey === idempotencyKey : operation.idempotencyKey.startsWith(idempotencyKey.startsWith),
  );
  return where.status.in.includes(operation.status) && !dead && keyed;
}

/** One payment, its charges and its card refund rows, read as the planner, the hold-back and the second cap read them. */
function store(charges: ReturnType<typeof charge>[], operations: Operation[], lockHeld = true) {
  return {
    $queryRaw: vi.fn(async () => [{ held: lockHeld }]),
    $executeRaw: vi.fn(async () => 0),
    payment: {
      findUnique: vi.fn(async () => ({
        id: "payment-1",
        status: "SUCCEEDED",
        amountCents: charges.reduce((sum, row) => sum + row.amountCents, 0),
        refundedAmountCents: 0,
        stripePaymentIntentId: null,
        stripePaymentMethodId: null,
        additionalPaymentIntentId: null,
        additionalPaymentStatus: null,
        additionalAmountCents: 0,
        transactions: charges.map((row) => ({ ...row })),
        dashboardRefundAnswers: [],
        recoveryOperations: operations.map((row) => ({ ...row })),
        refunds: [],
      })),
    },
    paymentTransaction: { findMany: vi.fn(async () => charges.map((row) => ({ ...row }))) },
    // ALP-1054: no card refund is reserved and unrecorded on these charges.
    memberMoneyRefundReservation: { findMany: vi.fn(async () => []) },
    paymentRecoveryOperation: {
      aggregate: vi.fn(async ({ where }: { where: DebtWhere }) => ({
        _sum: { amountCents: operations.filter((operation) => matchesDebt(operation, where)).reduce((sum, operation) => sum + operation.amountCents, 0) || null },
      })),
    },
  };
}

function plan(db: ReturnType<typeof store>, refundCents: number, readOnlyPreview = false) {
  return planEditReviewCardRefund({
    paymentId: "payment-1",
    bookingId: BOOKING_ID,
    ownerMemberId: "member-1",
    refundCents,
    format: CLUB_FORMAT_TEST,
    store: db as never,
    readOnlyPreview,
  });
}

async function refusal(run: Promise<unknown>): Promise<ManualBookingPaymentError> {
  const error = await run.then(() => null, (err: unknown) => err);
  expect(error).toBeInstanceOf(ManualBookingPaymentError);
  return error as ManualBookingPaymentError;
}

// The booking's $400.00 charge, then a duplicate capture's $150.00 (the newest) whose refund is in flight.
const first = () => charge("txn-first", 40_000, 0);
const duplicate = () => charge("txn-dup", 15_000, 5);
const duplicateDoorRow = () => owing("op-dup", `duplicate_capture_${BOOKING_ID}_pi_txn-dup`, "txn-dup", 15_000, { status: "PROCESSING", attempts: 0, nextRetryAt: null });
/** The cancellation's own refund, $100.00 of the first charge, not yet made. */
const cancellationRow = (overrides: Partial<Operation> = {}) =>
  owing("op-cancel", buildBookingCancellationRefundIdempotencyKey(BOOKING_ID), "txn-first", 10_000, { createdAt: at(20), ...overrides });

describe("planEditReviewCardRefund leaves alone the cash open card refund rows owe (ALP-1033)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.superseded.clear();
  });

  it("plans around the duplicate capture's in-flight refund, onto the first charge", async () => {
    const db = store([first(), duplicate()], [duplicateDoorRow()]);
    // Newest first, the plan would otherwise take the duplicate the door's row is already sending back.
    expect(await plan(db, 15_000)).toEqual([{ paymentTransactionId: "txn-first", amountCents: 15_000 }]);
    // Under its locks: the owner's credit key, then the Payment row, then the hold-back's lock(1) check.
    expect(mocks.lockMemberCreditLedger).toHaveBeenCalledWith("member-1", db);
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it("counts the cancellation's unmade refund once: the second cap takes it off, the hold-back keeps the plan off it", async () => {
    // $550.00 captured. The cancellation still owes $100.00 of the first charge and the duplicate's $150.00 is in flight:
    // $300.00 is free, all of it on the first charge, and the second cap allows $550.00 - $100.00 = $450.00.
    const db = store([first(), duplicate()], [cancellationRow(), duplicateDoorRow()]);
    expect(await plan(db, 30_000)).toEqual([{ paymentTransactionId: "txn-first", amountCents: 30_000 }]);
  });

  it("short once both caps pass (another door's refund in flight): refused after them, naming the refunds not yet made", async () => {
    const db = store([first(), duplicate()], [cancellationRow(), duplicateDoorRow()]);
    // $350.00 is inside both caps ($550.00 captured, $450.00 not over-promised) but only $300.00 is free of an open row.
    const error = await refusal(plan(db, 35_000));
    expect(error.status).toBe(409);
    expect(error.message).toBe(reviewRefundOverPromisedMessage({ refundCents: 35_000, promisedCents: 25_000, availableCents: 30_000, format: CLUB_FORMAT_TEST }));
  });

  it("short on a dead row the second cap leaves to a person: refused the same way, never planned onto its cash", async () => {
    // The cancellation's refund has spent its retries: `unfinishedCardRefundDebts` no longer counts it, the hold-back does.
    const db = store([first()], [cancellationRow({ nextRetryAt: null, attempts: 5 })]);
    expect(await plan(db, 30_000)).toEqual([{ paymentTransactionId: "txn-first", amountCents: 30_000 }]);
    const error = await refusal(plan(db, 35_000));
    expect(error.status).toBe(409);
    expect(error.message).toBe(reviewRefundOverPromisedMessage({ refundCents: 35_000, promisedCents: 10_000, availableCents: 30_000, format: CLUB_FORMAT_TEST }));
  });

  it("the second cap still answers first, in its own figures, when the promised refunds alone refuse the review", async () => {
    const db = store([first(), duplicate()], [cancellationRow(), duplicateDoorRow()]);
    const error = await refusal(plan(db, 46_000));
    expect(error.status).toBe(409);
    expect(error.message).toBe(reviewRefundOverPromisedMessage({ refundCents: 46_000, promisedCents: 10_000, availableCents: 45_000, format: CLUB_FORMAT_TEST }));
  });

  it("the first cap keeps its two sentences: more than was captured, and only the superseded hold-back in the way", async () => {
    // $100.00 of the first charge is a live superseded capture's: $450.00 is refundable beside it, open rows or none.
    mocks.superseded.set("txn-first", 10_000);
    const db = store([first(), duplicate()], [duplicateDoorRow()]);
    const heldBack = await refusal(plan(db, 50_000));
    expect([heldBack.status, heldBack.message]).toEqual([409, SUPERSEDED_HOLD_BACK_REFUSAL_MESSAGE]);
    const over = await refusal(plan(db, 60_000));
    expect([over.status, over.message]).toEqual([400, REVIEW_REFUND_EXCEEDS_CAPTURED_MESSAGE]);
  });

  it("the read-only preview reads the same hold-back and takes no lock, so it never asks whether one is held", async () => {
    const db = store([first(), duplicate()], [duplicateDoorRow()], false);
    expect(await plan(db, 15_000, true)).toEqual([{ paymentTransactionId: "txn-first", amountCents: 15_000 }]);
    expect(mocks.lockMemberCreditLedger).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it("the completion refuses to plan without lock(1) (`INV-LOCK-001`)", async () => {
    const db = store([first(), duplicate()], [duplicateDoorRow()], false);
    await expect(plan(db, 15_000)).rejects.toBeInstanceOf(GlobalLockNotHeldError);
  });
});
