// #5268 (`INV-PAY-169`): the developer's repair of a dead card refund, as unit
// tests with Prisma, the row's locks, Stripe and the Xero dry run mocked. The
// decisions (`planOwedShrink`, `planNothingOwedClose`) are pure and run on the
// real owed-figure helpers; the run (`repairDeadCardRefund`) is checked for its
// order (Stripe and Xero read before the transaction), its refusals, its one
// claim and its audit row. The real-PostgreSQL races and the close that follows
// procedure A are `card-refund-dead-row-repair.realdb.test.ts`.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { LegacyGroupRefundSplit } from "@/lib/legacy-group-refund-split";

const calls: string[] = [];

const mocks = vi.hoisted(() => ({
  findMember: vi.fn(),
  findOperation: vi.fn(),
  preReadCardCharges: vi.fn(),
  reportPayment: vi.fn(),
  reportCharges: vi.fn(),
  recordedRefunds: vi.fn(),
  givenUpRows: vi.fn(),
  lock: vi.fn(),
  lockedCharges: vi.fn(),
  claim: vi.fn(),
  createAuditLog: vi.fn(),
  listRefundsOnCardCharge: vi.fn(),
  runBookingXeroRepair: vi.fn(),
  planDebt: vi.fn(),
  postDebt: vi.fn(),
  findSettlement: vi.fn(),
  planLegacySplit: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/audit", () => ({
  createAuditLog: (...args: unknown[]) => {
    calls.push("audit");
    return mocks.createAuditLog(...args);
  },
}));
vi.mock("@/lib/card-refund-dead-row-lock", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/card-refund-dead-row-lock")),
  lockDeadCardRefundRow: (...args: unknown[]) => {
    calls.push("lock");
    return mocks.lock(...args);
  },
}));
vi.mock("@/lib/card-refund-stripe-refunds", () => ({
  listRefundsOnCardCharge: (intent: string) => {
    calls.push(`stripe:${intent}`);
    return mocks.listRefundsOnCardCharge(intent);
  },
}));
vi.mock("@/lib/xero-booking-repair", () => ({
  runBookingXeroRepair: (...args: unknown[]) => {
    calls.push("xero-dry-run");
    return mocks.runBookingXeroRepair(...args);
  },
}));
vi.mock("@/lib/club-format-settings", () => ({ getClubFormat: async () => ({ timeZone: "Pacific/Auckland" }) }));
vi.mock("@/lib/club-time-zone-runtime", () => ({ readClubTimeZoneOutsideRequest: async () => "Pacific/Auckland" }));
// Review finding 1: the journal step, decided before the claim and posted after it (its own suite: the real-database one).
vi.mock("@/lib/member-money/doors", () => ({
  resolveBookingMoneyPostingContext: async () => {
    calls.push("journal-context");
    return { journal: "context" };
  },
  planDeadCardRefundDebtLowering: (...args: unknown[]) => {
    calls.push("journal-plan");
    return mocks.planDebt(...args);
  },
}));
// #5631: the split an old whole-group close would record; its own suite owns how it is worked out.
vi.mock("@/lib/legacy-group-refund-split", () => ({ planLegacyGroupRefundSplit: mocks.planLegacySplit }));
vi.mock("@/lib/prisma", () => {
  const tx = {
    paymentTransaction: { findMany: (...args: unknown[]) => mocks.lockedCharges(...args) },
    paymentRecoveryOperation: {
      updateMany: (...args: unknown[]) => {
        calls.push("claim");
        return mocks.claim(...args);
      },
    },
  };
  return {
    prisma: {
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => {
        calls.push("transaction");
        return fn(tx);
      },
      member: { findUnique: (...args: unknown[]) => mocks.findMember(...args) },
      groupBookingSettlement: { findUnique: (...args: unknown[]) => mocks.findSettlement(...args) },
      payment: { findUnique: (...args: unknown[]) => mocks.reportPayment(...args) },
      paymentRefund: { findMany: (...args: unknown[]) => mocks.recordedRefunds(...args) },
      paymentRecoveryOperation: {
        findUnique: (...args: unknown[]) => mocks.findOperation(...args),
        findMany: (...args: unknown[]) => mocks.givenUpRows(...args),
      },
      paymentTransaction: {
        // The unlocked read of the card charges whose refunds Stripe is asked for, and procedure C's read of every charge.
        findMany: (args: { where: { source?: unknown } }) => (args.where.source ? mocks.preReadCardCharges(args) : mocks.reportCharges(args)),
      },
    },
  };
});

import { Prisma } from "@prisma/client";

import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_CLOSED,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
  deadRowSettleHint,
  supersededCloseShortfall,
  type DeadCardRefundOperation,
  type DeadCardRefundPayment,
} from "@/lib/card-refund-dead-row";
import { givenUpCardRefundsOfBooking, repairDeadCardRefund } from "@/lib/card-refund-dead-row-repair";
import {
  loweredRow,
  planNothingOwedClose,
  planOwedShrink,
  repairChargeFacts,
  stripeAppRefundDifferences,
  type RepairFacts,
} from "@/lib/card-refund-dead-row-repair-plan";
import { DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, SUPERSEDED_CHARGE_GAP_HINT } from "@/lib/card-refund-repair-copy";
import { MAX_PAYMENT_RECOVERY_ATTEMPTS } from "@/lib/payment-recovery-constants";
import {
  buildGroupSettlementRefundRecoveryIdempotencyKey,
  buildOrganiserChildModificationRefundKey,
  buildSupersededPaymentRefundRecoveryIdempotencyKey,
} from "@/lib/payment-recovery-keys";

// The issue's state, as the real-database suite seeds it: a $130.00 booking
// whose superseded $65.00 ask was captured anyway; another door sent $20.00 of
// it back to the card before its refund was raised, and Stripe gave up on that
// $65.00 refund. Its charge holds $45.00, so Paid another way cannot close it.
const RAISED = new Date("2026-06-20T00:00:00.000Z");
const EARLIER = new Date("2026-06-19T00:00:00.000Z");
const PRIMARY_CENTS = 13_000;
const SUPERSEDED_CENTS = 6_500;
const OTHER_DOOR_CENTS = 2_000;
const NOTE = "Checked in the Stripe dashboard with the treasurer";
const ACTOR = "member-dev";

function deadRow(overrides: Partial<DeadCardRefundOperation> = {}): DeadCardRefundOperation {
  return {
    id: "op-1",
    type: "REFUND_SUPERSEDED_PAYMENT",
    status: "FAILED",
    attempts: MAX_PAYMENT_RECOVERY_ATTEMPTS,
    idempotencyKey: buildSupersededPaymentRefundRecoveryIdempotencyKey("txn-sup", "pi_sup"),
    bookingId: "b-1",
    paymentId: "p-1",
    paymentIntentId: "pi_sup",
    paymentTransactionId: "txn-sup",
    allocationPlan: null,
    amountCents: SUPERSEDED_CENTS,
    createdAt: RAISED,
    lastError: "Your card does not support this type of refund.",
    stripeKeyPrefix: null,
    ...overrides,
  } as DeadCardRefundOperation;
}

type Refund = { stripeRefundId: string; paymentTransactionId: string | null; amountCents: number; status: string; createdAt: Date; stripeCreatedAt: Date | null };
const otherDoor = (cents = OTHER_DOOR_CENTS, overrides: Partial<Refund> = {}): Refund => ({
  stripeRefundId: "re_other_door",
  paymentTransactionId: "txn-sup",
  amountCents: cents,
  status: "succeeded",
  createdAt: EARLIER,
  stripeCreatedAt: EARLIER,
  ...overrides,
});

function paymentOf(operation: DeadCardRefundOperation, refunds: Refund[] = [otherDoor()], overrides: Record<string, unknown> = {}): DeadCardRefundPayment {
  const refundedAmountCents = refunds.reduce((total, refund) => total + refund.amountCents, 0);
  return {
    id: "p-1",
    xeroInvoiceId: "inv-1",
    bookingId: "b-1",
    source: "STRIPE",
    _count: { transactions: 2 },
    status: refundedAmountCents > 0 ? "PARTIALLY_REFUNDED" : "SUCCEEDED",
    amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS,
    refundedAmountCents,
    additionalAmountCents: 0,
    additionalPaymentStatus: null,
    transactions: [{ kind: "ADDITIONAL", status: "SUCCEEDED", amountCents: SUPERSEDED_CENTS }],
    dashboardRefundAnswers: [],
    recoveryOperations: [
      {
        id: operation.id,
        type: operation.type,
        status: operation.status,
        idempotencyKey: operation.idempotencyKey,
        amountCents: operation.amountCents,
        allocationPlan: operation.allocationPlan,
        paymentTransactionId: operation.paymentTransactionId,
        createdAt: operation.createdAt,
        succeededAt: null,
        lastError: operation.lastError,
        paymentIntentId: operation.paymentIntentId,
      },
    ],
    refunds,
    booking: { deletedAt: null, status: "PAID", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [] },
    ...overrides,
  } as unknown as DeadCardRefundPayment;
}

type Charge = { id: string; paymentId: string; source: string; stripePaymentIntentId: string | null; status: string; amountCents: number; refundedAmountCents: number };
function chargesOf(supersededRefundedCents = OTHER_DOOR_CENTS, overrides: Partial<Charge> = {}): Charge[] {
  return [
    { id: "txn-primary", paymentId: "p-1", source: "STRIPE", stripePaymentIntentId: "pi_primary", status: "SUCCEEDED", amountCents: PRIMARY_CENTS, refundedAmountCents: 0 },
    { id: "txn-sup", paymentId: "p-1", source: "STRIPE", stripePaymentIntentId: "pi_sup", status: "SUCCEEDED", amountCents: SUPERSEDED_CENTS, refundedAmountCents: supersededRefundedCents, ...overrides },
  ];
}

/** Stripe's list for each charge: what the app records on it, unless told otherwise. */
const stripeAgrees = (refunds: Refund[]) =>
  new Map([
    ["pi_primary", []],
    ["pi_sup", refunds.map((refund) => ({ id: refund.stripeRefundId, amount: refund.amountCents, status: refund.status }))],
  ]);

function facts(operation = deadRow(), refunds: Refund[] = [otherDoor()], charges = chargesOf(refunds.reduce((total, refund) => total + refund.amountCents, 0))): RepairFacts {
  const payment = paymentOf(operation, refunds);
  return { operation, payment, charges: repairChargeFacts(payment, charges as never, stripeAgrees(refunds)) };
}

const reasonsOf = (decision: ReturnType<typeof planOwedShrink>) => (decision.kind === "refuse" ? decision.reasons.join(" ") : "");

describe("Stripe and the app compared on one charge", () => {
  it("names a refund only Stripe holds, one whose amount differs, and one only the app counts; nothing where they agree", () => {
    const app = [
      { stripeRefundId: "re_both", amountCents: 1_000 },
      { stripeRefundId: "re_amount", amountCents: 500 },
      { stripeRefundId: "re_app_only", amountCents: 300 },
    ];
    const stripe = [
      { stripeRefundId: "re_both", amountCents: 1_000 },
      { stripeRefundId: "re_amount", amountCents: 700 },
      { stripeRefundId: "re_stripe_only", amountCents: 200 },
    ];
    const differences = stripeAppRefundDifferences(app, stripe);
    expect(differences).toHaveLength(3);
    // Stripe's list first, in its order, then what only the app counts.
    expect(differences[0]).toContain("re_amount");
    expect(differences[1]).toContain("re_stripe_only");
    expect(differences[1]).toContain("has not recorded it");
    expect(differences[2]).toContain("re_app_only");
    expect(stripeAppRefundDifferences(app.slice(0, 1), stripe.slice(0, 1))).toEqual([]);
  });

  it("reports each charge: a card charge Stripe could not read, a refund Stripe failed, and card refunds on a charge that is not a card charge", () => {
    const operation = deadRow();
    const payment = paymentOf(operation, [otherDoor(), otherDoor(500, { stripeRefundId: "re_on_bank", paymentTransactionId: "txn-bank" })]);
    const charges = [
      ...chargesOf(),
      { id: "txn-bank", paymentId: "p-1", source: "INTERNET_BANKING", stripePaymentIntentId: null, status: "SUCCEEDED", amountCents: 1_000, refundedAmountCents: 500 },
      { id: "txn-cash", paymentId: "p-1", source: "INTERNET_BANKING", stripePaymentIntentId: null, status: "SUCCEEDED", amountCents: 1_000, refundedAmountCents: 0 },
    ];
    const stripe = new Map([
      ["pi_primary", null],
      ["pi_sup", [{ id: "re_other_door", amount: OTHER_DOOR_CENTS, status: "succeeded" }, { id: "re_failed", amount: 999, status: "failed" }]],
    ]);
    const [primary, superseded, bank, cash] = repairChargeFacts(payment, charges as never, stripe);
    expect(primary.stripeRefunds).toBeNull();
    expect(primary.differences).toEqual(["Stripe's refunds on this charge could not be read."]);
    // A refund Stripe failed is not one that went back: it is left out on Stripe's side.
    expect(superseded.stripeRefunds).toEqual([{ stripeRefundId: "re_other_door", amountCents: OTHER_DOOR_CENTS }]);
    expect(superseded).toMatchObject({ captured: true, heldCents: SUPERSEDED_CENTS - OTHER_DOOR_CENTS, differences: [] });
    expect(bank.stripeRefunds).toBeNull();
    expect(bank.differences).toEqual(["Card refunds are recorded on this charge and it is not a card charge."]);
    expect(cash.differences).toEqual([]);
  });
});

describe("procedure A, decided: lower a superseded refund to what its charge holds", () => {
  it("lowers the $65.00 refund by the $20.00 another door already sent back, so it owes the $45.00 its charge holds", () => {
    const decision = planOwedShrink(facts());
    expect(decision.kind).toBe("write");
    if (decision.kind !== "write") return;
    expect(decision.change).toEqual({
      kind: "owed-lowered",
      fromAmountCents: SUPERSEDED_CENTS,
      toAmountCents: 4_500,
      gapCents: OTHER_DOOR_CENTS,
      fromAllocationPlan: null,
      toAllocationPlan: null,
      explainedByStripeRefundIds: ["re_other_door"],
      gapRefunds: [{ stripeRefundId: "re_other_door", amountCents: OTHER_DOOR_CENTS, attributedToOperationId: null }],
      acknowledgedOwedElsewhereCents: 0,
      journalCents: OTHER_DOOR_CENTS,
    });
    const says = decision.says.join(" ");
    expect(says).toContain("No money moves and Xero is not written.");
    // Review finding 3: the split, and the check to make, are said in the dry run, before anything is applied.
    expect(says).toContain("Given to other card refunds on this booking: none.");
    expect(says).toContain("Given to no card refund (a Stripe dashboard refund, or one older than the refund records): re_other_door 20.00");
    expect(says).toContain("Before applying, check the 20.00");
    expect(decision.next).toContain("Paid another way");
  });

  it("where the charge holds nothing, lowers the refund to nothing and points at procedure B", () => {
    const decision = planOwedShrink(facts(deadRow(), [otherDoor(SUPERSEDED_CENTS)]));
    expect(decision.kind).toBe("write");
    if (decision.kind !== "write") return;
    expect(decision.change).toMatchObject({ toAmountCents: 0, gapCents: SUPERSEDED_CENTS });
    expect(decision.next).toContain("Nothing is left to pay back on this charge");
    expect(decision.next).toContain("procedure B");
  });

  it("has nothing to do where the charge already holds what the refund owes, or the refund has nothing of its own to send", () => {
    const fills = planOwedShrink(facts(deadRow({ amountCents: 4_500 })));
    expect(fills).toMatchObject({ kind: "nothing", next: expect.stringContaining("Paid another way") });
    const empty = planOwedShrink(facts(deadRow({ amountCents: 0 }), [otherDoor(SUPERSEDED_CENTS)]));
    expect(empty).toMatchObject({ kind: "nothing", reason: expect.stringContaining("nothing of its own left to send") });
  });

  it.each([
    ["another kind of refund", () => facts(deadRow({ type: "REFUND_BOOKING_MODIFICATION" })), "only for a superseded payment's refund"],
    [
      "a stored plan with two unsent slices",
      () => facts(deadRow({ allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 4_000 }, { paymentTransactionId: "txn-sup", amountCents: 2_500, stripeKeySuffix: "refused1" }] })),
      "not one unsent slice on its own charge",
    ],
    [
      "a stored plan whose unsent slice is on another charge",
      () => facts(deadRow({ allocationPlan: [{ paymentTransactionId: "txn-primary", amountCents: SUPERSEDED_CENTS }] })),
      "not one unsent slice on its own charge",
    ],
    [
      "a stored plan whose unsent slice failed later",
      () => facts(deadRow({ allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: SUPERSEDED_CENTS, failedRefundIds: ["re_failed"] }] })),
      "not one unsent slice on its own charge",
    ],
    ["a charge on no payment of its own", () => facts(deadRow({ paymentTransactionId: "txn-elsewhere" })), "not on its own payment"],
    ["a charge of another intent", () => facts(deadRow({ paymentIntentId: "pi_elsewhere" })), "not on its own payment"],
  ])("refuses %s", (_label, build, says) => {
    expect(reasonsOf(planOwedShrink(build()))).toContain(says);
  });

  it("review finding 2(a): lowers a stored plan's one unsent slice with the row, so a later refund of another amount no longer strands it", () => {
    // Stripe refused the row once and its plan was stored; $20.00 then went back in the Stripe dashboard, which fills no slice.
    const plan = [{ paymentTransactionId: "txn-sup", amountCents: SUPERSEDED_CENTS, stripeKeySuffix: "refused1" }];
    const later = otherDoor(OTHER_DOOR_CENTS, { createdAt: new Date("2026-06-25T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z") });
    const decision = planOwedShrink(facts(deadRow({ allocationPlan: plan }), [later]));
    expect(decision.kind).toBe("write");
    if (decision.kind !== "write") return;
    expect(decision.change).toMatchObject({
      toAmountCents: 4_500,
      fromAllocationPlan: plan,
      toAllocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 4_500, stripeKeySuffix: "refused1" }],
      journalCents: OTHER_DOOR_CENTS,
    });
  });

  it("loweredRow drops a stored plan's slice lowered to nothing, keeps its made slices, and reads a plan-less row by its amount", () => {
    const made = { paymentTransactionId: "txn-sup", amountCents: 1_000, madeRefundId: "re_made" };
    expect(loweredRow(deadRow({ amountCents: 3_000, allocationPlan: [made, { paymentTransactionId: "txn-sup", amountCents: 2_000 }] }), 2_000)).toEqual({ amountCents: 1_000, allocationPlan: [made] });
    expect(loweredRow(deadRow({ amountCents: 2_000, allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 2_000 }] }), 2_000)).toEqual({ amountCents: 0, allocationPlan: null });
    expect(loweredRow(deadRow(), 2_000)).toEqual({ amountCents: 4_500, allocationPlan: null });
    expect(loweredRow(deadRow({ allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 1_000 }] }), 2_000)).toBeNull();
  });

  it("review finding 2(b): where the payment, not the charge, holds less, refuses and sends the report to procedure C", () => {
    const operation = deadRow({ amountCents: 4_000 });
    // $150.00 owed back by hand on the booking is counted first, so only part of the row reads as owed.
    const handBack = { kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", amountCents: 15_000, partPaymentReviewPaymentId: null, occurrenceKey: null, reason: "Cancelled" };
    const payment = paymentOf(operation, [otherDoor()], { booking: { deletedAt: null, status: "CANCELLED", organiserSettled: false, parentBookingId: null, creditsApplied: [], creditsFromCancellation: [], manualRefundTasks: [handBack] } });
    const reasons = reasonsOf(planOwedShrink({ operation, payment, charges: repairChargeFacts(payment, chargesOf() as never, stripeAgrees([otherDoor()])) }));
    expect(reasons).toContain("the charge is not what stops Paid another way");
    expect(reasons).toContain("run procedure C and take its report to the club's owner");
  });

  it("delta review 1: both short - the charge and the payment - is A's: the row's hint names A, A lowers it, and the payment no shorter than the charge lets the close through", () => {
    // The issue's $65.00 row with $20.00 already back on its charge, and the primary charge refunded in the Stripe
    // dashboard, so the payment as a whole holds only the $45.00 the charge does.
    const primaryBack = otherDoor(PRIMARY_CENTS, { stripeRefundId: "re_primary_dashboard", paymentTransactionId: "txn-primary" });
    const refunds = [otherDoor(), primaryBack];
    const operation = deadRow();
    const payment = paymentOf(operation, refunds);
    const charges = chargesOf().map((charge) => (charge.id === "txn-primary" ? { ...charge, refundedAmountCents: PRIMARY_CENTS } : charge));
    const listed = new Map([
      ["pi_primary", [{ id: "re_primary_dashboard", amount: PRIMARY_CENTS, status: "succeeded" }]],
      ["pi_sup", [{ id: "re_other_door", amount: OTHER_DOOR_CENTS, status: "succeeded" }]],
    ]);
    const both: RepairFacts = { operation, payment, charges: repairChargeFacts(payment, charges as never, listed) };
    const owed = deadCardRefundStillOwed(payment, operation.id);
    expect(owed).toMatchObject({ ownCents: SUPERSEDED_CENTS, owedCents: 4_500 });
    const sized = { paymentId: "p-1", amountCents: SUPERSEDED_CENTS, refundedAmountCents: OTHER_DOOR_CENTS };
    // One classification for the three callers (`INV-SSOT`): the close's refusal reads it as Paid another way's test does.
    expect(supersededCloseShortfall(sized, "p-1", owed)).toBe("both-short");
    expect(deadRowSettleHint({ type: operation.type, paymentId: "p-1", paymentTransaction: sized }, owed)).toBe(SUPERSEDED_CHARGE_GAP_HINT);
    const decision = planOwedShrink(both);
    expect(decision.kind).toBe("write");
    if (decision.kind !== "write") return;
    expect(decision.change).toMatchObject({ toAmountCents: 4_500, gapCents: OTHER_DOOR_CENTS });
    expect(decision.next).toContain("close the row with Paid another way");
    // MUTATION: the payment shorter than the charge is C's, in A's own refusal too.
    const shorter = paymentOf(operation, refunds, { refundedAmountCents: PRIMARY_CENTS + OTHER_DOOR_CENTS + 1_500 });
    const shorterFacts: RepairFacts = { operation, payment: shorter, charges: repairChargeFacts(shorter, charges as never, listed) };
    expect(supersededCloseShortfall(sized, "p-1", deadCardRefundStillOwed(shorter, operation.id))).toBe("payment-short");
    expect(reasonsOf(planOwedShrink(shorterFacts))).toContain("lowering the refund to that would still not let Paid another way close it");
    expect(reasonsOf(planOwedShrink(shorterFacts))).toContain("issue #5656");
  });

  describe("review finding 3: a gap refund the app gives to another card refund", () => {
    // An edit review's refund row raised after the superseded row, with an exact $20.00 slice on the old charge; its
    // refund went back and closed it. The refund is that row's, so it paid the review's debt, not this one.
    function withReviewRow(): RepairFacts {
      const operation = deadRow({ createdAt: EARLIER });
      const refund = otherDoor(OTHER_DOOR_CENTS, { stripeRefundId: "re_review", createdAt: RAISED, stripeCreatedAt: RAISED });
      const payment = paymentOf(operation, [refund]);
      const review = {
        id: "op-review",
        type: "REFUND_BOOKING_MODIFICATION",
        status: "SUCCEEDED",
        idempotencyKey: "edit_financial_review_refund_task-1",
        amountCents: OTHER_DOOR_CENTS,
        allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: OTHER_DOOR_CENTS }],
        paymentTransactionId: "txn-sup",
        createdAt: new Date("2026-06-19T12:00:00.000Z"),
        succeededAt: new Date("2026-06-21T00:00:00.000Z"),
        lastError: null,
        paymentIntentId: "pi_sup",
      };
      const withReview = { ...payment, dashboardRefundAnswers: [], recoveryOperations: [...payment.recoveryOperations, review] } as unknown as DeadCardRefundPayment;
      return { operation, payment: withReview, charges: repairChargeFacts(withReview, chargesOf() as never, stripeAgrees([refund])) };
    }

    it("refuses without --acknowledge-other-refunds, showing the split", () => {
      const reasons = reasonsOf(planOwedShrink(withReviewRow()));
      expect(reasons).toContain("Up to 20.00 of the 20.00 gap went back as refunds the app gives to other card refunds");
      expect(reasons).toContain("Given to other card refunds on this booking: re_review 20.00 (card refund op-review)");
      expect(reasons).toContain("--acknowledge-other-refunds 2000");
    });

    it("review item 3: MUTATION: refuses an acknowledgement of any other share than the one read under the locks", () => {
      for (const cents of [0, OTHER_DOOR_CENTS - 1, OTHER_DOOR_CENTS + 1]) {
        const reasons = reasonsOf(planOwedShrink(withReviewRow(), { acknowledgeOtherRefundsCents: cents }));
        expect(reasons).toContain(`--acknowledge-other-refunds ${cents} does not match: 20.00 of the gap (--acknowledge-other-refunds 2000) went back`);
      }
      // Where no share went to another row, an acknowledgement of anything is a mismatch too.
      expect(reasonsOf(planOwedShrink(facts(deadRow()), { acknowledgeOtherRefundsCents: OTHER_DOOR_CENTS }))).toContain("Run it without that flag");
    });

    it("writes with it, keeping the acknowledged amount on the change, and says so before applying", () => {
      const decision = planOwedShrink(withReviewRow(), { acknowledgeOtherRefundsCents: OTHER_DOOR_CENTS });
      expect(decision.kind).toBe("write");
      if (decision.kind !== "write") return;
      expect(decision.change).toMatchObject({ toAmountCents: 4_500, acknowledgedOwedElsewhereCents: OTHER_DOOR_CENTS,
        gapRefunds: [{ stripeRefundId: "re_review", amountCents: OTHER_DOOR_CENTS, attributedToOperationId: "op-review" }] });
      expect(decision.says.join(" ")).toContain("Acknowledged (--acknowledge-other-refunds 2000): up to 20.00");
    });
  });

  it("refuses a gap Stripe and the app do not both explain", () => {
    const operation = deadRow();
    const refunds = [otherDoor()];
    const payment = paymentOf(operation, refunds);
    const charges = repairChargeFacts(payment, chargesOf() as never, new Map([["pi_primary", []], ["pi_sup", []]]));
    expect(reasonsOf(planOwedShrink({ operation, payment, charges }))).toContain("do not agree on the refunds on this refund's charge");
  });

  it("refuses where part of the charge went back another way than the card", () => {
    // The charge reads $25.00 refunded; the card refunds recorded on it add up to $20.00.
    expect(reasonsOf(planOwedShrink(facts(deadRow(), [otherDoor()], chargesOf(2_500))))).toContain("went back another way than the card");
  });

  it("refuses a refund that asks for more than its charge took", () => {
    const decision = planOwedShrink(facts(deadRow({ amountCents: SUPERSEDED_CENTS + 1_000 }), [otherDoor()], chargesOf(OTHER_DOOR_CENTS)));
    expect(reasonsOf(decision)).toMatch(/more than the|would not leave it owing/);
  });

  it("refuses where another refund on the charge failed later and is still to go back", () => {
    const operation = deadRow();
    const payment = paymentOf(operation);
    const failedLater = {
      id: "op-failed-later",
      type: "REFUND_BOOKING_MODIFICATION",
      status: "FAILED",
      idempotencyKey: "card_refund_failed_later_re_x",
      amountCents: 1_000,
      allocationPlan: null,
      paymentTransactionId: "txn-sup",
      createdAt: RAISED,
      succeededAt: null,
      lastError: null,
      paymentIntentId: "pi_sup",
    };
    const withSibling = { ...payment, dashboardRefundAnswers: [], recoveryOperations: [...payment.recoveryOperations, failedLater] } as unknown as DeadCardRefundPayment;
    const decision = planOwedShrink({ operation, payment: withSibling, charges: repairChargeFacts(withSibling, chargesOf() as never, stripeAgrees([otherDoor()])) });
    expect(decision.kind).toBe("refuse");
  });
});

describe("procedure B, decided: close a row owing nothing with no Stripe refund matched", () => {
  const nothingOwed = () => facts(deadRow({ amountCents: 0 }), [otherDoor(SUPERSEDED_CENTS)]);

  it("closes it where Stripe, the app and the Xero dry run all agree", () => {
    const decision = planNothingOwedClose(nothingOwed(), []);
    expect(decision).toMatchObject({ kind: "write", change: { kind: "closed" } });
    if (decision.kind === "write") expect(decision.says.join(" ")).toContain("No money moves and Xero is not written.");
  });

  it("refuses while money is owed, and sends a superseded refund to procedure A", () => {
    expect(reasonsOf(planNothingOwedClose(facts(), []))).toContain("run procedure A first");
    const other = planNothingOwedClose(facts(deadRow({ type: "REFUND_BOOKING_MODIFICATION", allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 1_000 }] })), []);
    expect(reasonsOf(other)).not.toContain("procedure A");
  });

  it("refuses a row a Stripe refund is matched to: Nothing left owed closes it", () => {
    // A refund made after the row was raised pays it in full.
    const later = otherDoor(SUPERSEDED_CENTS, { stripeRefundId: "re_later", createdAt: new Date("2026-06-25T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z") });
    expect(reasonsOf(planNothingOwedClose(facts(deadRow(), [later]), []))).toContain("Nothing left owed");
  });

  it("refuses a row with its own amount unsent whose payment reads as holding nothing while a charge still holds money", () => {
    const operation = deadRow();
    // The payment's refunded total drifted up to the whole payment; the superseded charge still holds $45.00.
    const payment = paymentOf(operation, [otherDoor()], { refundedAmountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, status: "REFUNDED" });
    const charges = repairChargeFacts(payment, chargesOf() as never, stripeAgrees([otherDoor()]));
    const reasons = reasonsOf(planNothingOwedClose({ operation, payment, charges }, []));
    expect(reasons).toMatch(/holds nothing|holding nothing|still owed/);
  });

  it("refuses where Stripe, the app and the Xero dry run disagree, naming each", () => {
    const operation = deadRow({ amountCents: 0 });
    const refunds = [otherDoor(SUPERSEDED_CENTS), otherDoor(100, { stripeRefundId: "re_unplaced", paymentTransactionId: null })];
    const payment = paymentOf(operation, refunds);
    const charges = repairChargeFacts(payment, chargesOf(SUPERSEDED_CENTS - 1) as never, new Map([["pi_primary", [{ id: "re_unknown", amount: 50, status: "succeeded" }]], ["pi_sup", [{ id: "re_other_door", amount: SUPERSEDED_CENTS, status: "succeeded" }]]]));
    const reasons = reasonsOf(planNothingOwedClose({ operation, payment, charges }, ["INVOICE_MISMATCH (error): the invoice is short"]));
    expect(reasons).toContain("re_unplaced");
    expect(reasons).toContain("re_unknown");
    expect(reasons).toContain("less than the");
    expect(reasons).toContain("Xero dry run: INVOICE_MISMATCH");
  });
});

describe("the run: arguments, order, claim and audit", () => {
  let lockedFacts: { operation: DeadCardRefundOperation; payment: DeadCardRefundPayment; charges: Charge[] };

  function seed(operation = deadRow(), refunds: Refund[] = [otherDoor()], charges = chargesOf(refunds.reduce((total, refund) => total + refund.amountCents, 0))) {
    lockedFacts = { operation, payment: paymentOf(operation, refunds), charges };
    mocks.findOperation.mockResolvedValue(operation);
    mocks.preReadCardCharges.mockResolvedValue(charges.filter((charge) => charge.stripePaymentIntentId).map((charge) => ({ stripePaymentIntentId: charge.stripePaymentIntentId })));
    mocks.reportPayment.mockResolvedValue(lockedFacts.payment);
    mocks.reportCharges.mockResolvedValue(charges);
    mocks.lock.mockImplementation(async () => ({ operation: lockedFacts.operation, payment: lockedFacts.payment, booking: { id: "b-1", lodgeId: "l-1", memberId: "member-owner" } }));
    mocks.lockedCharges.mockResolvedValue(charges);
    const listed = stripeAgrees(refunds);
    mocks.listRefundsOnCardCharge.mockImplementation(async (intent: string) => (listed.get(intent) ?? []).map((refund) => ({ ...refund })));
  }

  const run = (procedure: "A" | "B" | "C", apply = false, extra: Record<string, unknown> = {}) =>
    repairDeadCardRefund({ operationId: "op-1", procedure, apply, note: apply ? NOTE : null, actorMemberId: apply ? ACTOR : null, ...extra });

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    mocks.findMember.mockResolvedValue({ id: ACTOR });
    mocks.claim.mockResolvedValue({ count: 1 });
    mocks.createAuditLog.mockResolvedValue(undefined);
    mocks.recordedRefunds.mockResolvedValue([]);
    mocks.findSettlement.mockResolvedValue({ id: "settle-1", status: "SUCCEEDED", stripePaymentIntentId: "pi_group", refundPlan: { "b-1": 4_000 } });
    mocks.runBookingXeroRepair.mockResolvedValue({ passes: [] });
    mocks.postDebt.mockImplementation(async () => {
      calls.push("journal-post");
    });
    mocks.planDebt.mockResolvedValue({ kind: "lower", obligationKey: "refund-obligation|capture-return|pi_sup", openCents: SUPERSEDED_CENTS, cents: OTHER_DOOR_CENTS, eventKey: "card-refund-repair-lowered:op-1|re_other_door", post: mocks.postDebt });
    seed();
  });

  it.each([
    [{ procedure: "C", apply: true, note: NOTE, actorMemberId: ACTOR }, "Procedure C only reports"],
    [{ procedure: "A", apply: true, note: "  ", actorMemberId: ACTOR }, "--note is required"],
    [{ procedure: "A", apply: true, note: NOTE, actorMemberId: " " }, "--actor <member id> is required"],
  ] as const)("refuses to start without what an apply needs: %o", async (input, says) => {
    await expect(repairDeadCardRefund({ operationId: "op-1", ...input })).rejects.toThrow(says);
    expect(calls).toEqual([]);
  });

  it("refuses an --actor that is no member, before anything is read or locked", async () => {
    mocks.findMember.mockResolvedValue(null);
    await expect(run("A", true)).rejects.toThrow("No member has id member-dev");
    expect(mocks.findOperation).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("reports a card refund that is not there", async () => {
    mocks.findOperation.mockResolvedValue(null);
    expect(await run("A")).toMatchObject({ outcome: "refused", messages: ["Card refund not found."], row: null });
  });

  it("procedure A dry run: reads Stripe on every card charge before the transaction, decides under the lock, and writes nothing", async () => {
    const report = await run("A");
    expect(report).toMatchObject({ outcome: "would-write", mode: "dry-run", change: { kind: "owed-lowered", toAmountCents: 4_500 } });
    expect(calls).toEqual(["stripe:pi_primary", "stripe:pi_sup", "journal-context", "transaction", "lock", "journal-plan"]);
    expect(mocks.runBookingXeroRepair).not.toHaveBeenCalled();
    expect(mocks.postDebt).not.toHaveBeenCalled();
    expect(report.messages.join(" ")).toContain("Member-money journal: the refund's debt (refund-obligation|capture-return|pi_sup) has 65.00 open and loses 20.00 with the row");
    expect(mocks.planDebt.mock.calls[0][2]).toMatchObject({ explainedBy: ["re_other_door"], cents: OTHER_DOOR_CENTS });
    expect(report.row).toMatchObject({ kind: "charge-backed", givenUp: true, hasStoredPlan: false });
    expect(report.payment).toEqual({ amountCents: PRIMARY_CENTS + SUPERSEDED_CENTS, refundedAmountCents: OTHER_DOOR_CENTS, holdsCents: PRIMARY_CENTS + SUPERSEDED_CENTS - OTHER_DOOR_CENTS });
  });

  it("procedure A apply: claims the dead row on the amount it read, then writes one critical payment audit row naming the actor and the note", async () => {
    const report = await run("A", true);
    expect(report).toMatchObject({ outcome: "written", mode: "apply" });
    // Review finding 1: the journal's lowering is decided before the claim and posted after it.
    expect(calls).toEqual(["stripe:pi_primary", "stripe:pi_sup", "journal-context", "transaction", "lock", "journal-plan", "claim", "journal-post", "audit"]);
    const [claim] = mocks.claim.mock.calls[0] as [{ where: Record<string, unknown>; data: Record<string, unknown> }];
    expect(claim.where).toMatchObject({ id: "op-1", amountCents: SUPERSEDED_CENTS });
    expect(claim.data).toEqual({ amountCents: 4_500, allocationPlan: Prisma.DbNull });
    const [audit] = mocks.createAuditLog.mock.calls[0] as [Record<string, unknown>];
    expect(audit).toMatchObject({
      action: "booking-payment.card-refund.developer-repair-owed-lowered",
      memberId: ACTOR,
      actorMemberId: ACTOR,
      subjectMemberId: "member-owner",
      category: "payment",
      severity: "critical",
      details: NOTE,
      entityId: "op-1",
    });
    expect(audit.metadata).toMatchObject({ procedure: "A", change: { fromAmountCents: SUPERSEDED_CENTS, toAmountCents: 4_500 },
      journal: { obligationKey: "refund-obligation|capture-return|pi_sup", loweredCents: OTHER_DOOR_CENTS }, acknowledgedOtherRefundsCents: null });
  });

  it("procedure A apply on a stored plan writes the lowered plan on the claim, guarded on the plan it read", async () => {
    const plan = [{ paymentTransactionId: "txn-sup", amountCents: SUPERSEDED_CENTS, stripeKeySuffix: "refused1" }];
    const later = otherDoor(OTHER_DOOR_CENTS, { createdAt: new Date("2026-06-25T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-25T00:00:00.000Z") });
    seed(deadRow({ allocationPlan: plan }), [later]);
    expect((await run("A", true)).outcome).toBe("written");
    const [claim] = mocks.claim.mock.calls[0] as [{ where: Record<string, unknown>; data: Record<string, unknown> }];
    expect(claim.where).toMatchObject({ id: "op-1", amountCents: SUPERSEDED_CENTS, allocationPlan: { equals: plan } });
    expect(claim.data).toEqual({ amountCents: 4_500, allocationPlan: [{ paymentTransactionId: "txn-sup", amountCents: 4_500, stripeKeySuffix: "refused1" }] });
  });

  it("review finding 1: a journal refusal is reported before any claim, and a debt not in the journal posts nothing", async () => {
    mocks.planDebt.mockResolvedValueOnce({ kind: "refuse", reason: "the journal already disagrees" });
    expect(await run("A", true)).toMatchObject({ outcome: "refused", messages: ["the journal already disagrees"] });
    expect(mocks.claim).not.toHaveBeenCalled();
    mocks.planDebt.mockResolvedValueOnce({ kind: "not-in-journal" });
    const report = await run("A", true);
    expect(report.outcome).toBe("written");
    expect(report.messages.join(" ")).toContain("this refund's debt is not in the journal, so nothing is posted there");
    expect(mocks.postDebt).not.toHaveBeenCalled();
  });

  it("MUTATION: a lost claim posts nothing in the journal", async () => {
    mocks.claim.mockResolvedValue({ count: 0 });
    await run("A", true);
    expect(mocks.postDebt).not.toHaveBeenCalled();
  });

  it("procedure B apply: reads the Xero dry run before the transaction, closes on the dead row's claim with the repair's marker, and audits", async () => {
    seed(deadRow({ amountCents: 0 }), [otherDoor(SUPERSEDED_CENTS)]);
    mocks.runBookingXeroRepair.mockResolvedValue({
      passes: [{ bookings: [{ findings: [{ code: "NOTE_ONLY", severity: "info", summary: "nothing to fix" }] }] }],
    });
    const report = await run("B", true);
    expect(report).toMatchObject({ outcome: "written", change: { kind: "closed" } });
    expect(calls).toEqual(["stripe:pi_primary", "stripe:pi_sup", "journal-context", "xero-dry-run", "transaction", "lock", "journal-plan", "claim", "journal-post", "audit"]);
    expect(mocks.planDebt.mock.calls[0][2]).toMatchObject({ explainedBy: ["closed"], cents: 0 });
    const [claim] = mocks.claim.mock.calls[0] as [{ where: Record<string, unknown>; data: Record<string, unknown> }];
    expect(claim.where).not.toHaveProperty("amountCents");
    expect(claim.data).toMatchObject({ status: "SUCCEEDED", lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, nextRetryAt: null });
    expect(mocks.createAuditLog.mock.calls[0][0]).toMatchObject({ action: "booking-payment.card-refund.developer-repair-closed", actorMemberId: ACTOR, details: NOTE });
    // Review item 6: B's audit row carries no acknowledgement; the flag is A's.
    expect((mocks.createAuditLog.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).not.toHaveProperty("acknowledgedOtherRefundsCents");
  });

  it("review item 6: refuses the acknowledgement with B or C, and a figure that is not whole cents, before anything is read", async () => {
    await expect(run("B", true, { acknowledgeOtherRefundsCents: 0 })).rejects.toThrow("--acknowledge-other-refunds is for procedure A only.");
    await expect(run("C", false, { acknowledgeOtherRefundsCents: 0 })).rejects.toThrow("--acknowledge-other-refunds is for procedure A only.");
    await expect(run("A", false, { acknowledgeOtherRefundsCents: -1 })).rejects.toThrow("whole number of cents");
    expect(calls).toEqual([]);
  });

  it("procedure B keeps the row open on a Xero finding that is more than information, or a Xero dry run that could not be read", async () => {
    seed(deadRow({ amountCents: 0 }), [otherDoor(SUPERSEDED_CENTS)]);
    mocks.runBookingXeroRepair.mockResolvedValue({ passes: [{ bookings: [{ findings: [{ code: "INVOICE_SHORT", severity: "error", summary: "the invoice is short" }] }] }] });
    const finding = await run("B", true);
    expect(finding.outcome).toBe("refused");
    expect(finding.messages.join(" ")).toContain("INVOICE_SHORT (error): the invoice is short");
    mocks.runBookingXeroRepair.mockRejectedValue(new Error("Xero is not connected"));
    const unread = await run("B");
    expect(unread.messages.join(" ")).toContain("The Xero dry run could not be read (Xero is not connected).");
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("a Stripe read that fails is a difference, never agreement: procedure A refuses", async () => {
    mocks.listRefundsOnCardCharge.mockRejectedValue(new Error("Stripe is down"));
    const report = await run("A", true);
    expect(report.outcome).toBe("refused");
    expect(report.messages.join(" ")).toContain("could not be read");
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("uses the Stripe and Xero readers handed in, in place of the real ones", async () => {
    seed(deadRow({ amountCents: 0 }), [otherDoor(SUPERSEDED_CENTS)]);
    const listStripeRefunds = vi.fn(async (intent: string) => (intent === "pi_sup" ? [{ id: "re_other_door", amount: SUPERSEDED_CENTS, status: "succeeded" }] : []));
    const readXeroFindings = vi.fn(async () => []);
    expect((await run("B", false, { dependencies: { listStripeRefunds, readXeroFindings } })).outcome).toBe("would-write");
    expect(listStripeRefunds).toHaveBeenCalledTimes(2);
    expect(readXeroFindings).toHaveBeenCalledWith("b-1");
    expect(mocks.listRefundsOnCardCharge).not.toHaveBeenCalled();
    expect(mocks.runBookingXeroRepair).not.toHaveBeenCalled();
  });

  it("has nothing to do where the charge already holds what the refund owes", async () => {
    seed(deadRow({ amountCents: 4_500 }));
    expect(await run("A", true)).toMatchObject({ outcome: "nothing-to-do", next: expect.stringContaining("Paid another way") });
    expect(mocks.claim).not.toHaveBeenCalled();
  });

  it("MUTATION: a claim that matches nothing writes no audit row and says the row changed", async () => {
    mocks.claim.mockResolvedValue({ count: 0 });
    expect(await run("A", true)).toMatchObject({ outcome: "refused", messages: [DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING] });
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
  });

  it("a row already closed has nothing to write; a refusal from the lock is reported; any other error is thrown", async () => {
    mocks.lock.mockRejectedValueOnce(new DeadCardRefundActionError(DEAD_CARD_REFUND_CLOSED, 409));
    expect(await run("B", true)).toMatchObject({ outcome: "nothing-to-do", messages: [DEAD_CARD_REFUND_CLOSED] });
    mocks.lock.mockRejectedValueOnce(new DeadCardRefundActionError("Not this one.", 409));
    expect(await run("A")).toMatchObject({ outcome: "refused", messages: ["Not this one."] });
    mocks.lock.mockRejectedValueOnce(new Error("connection lost"));
    await expect(run("A")).rejects.toThrow("connection lost");
  });

  describe("procedure C: a report that never locks or writes", () => {
    it("on a given-up charge-backed row, says what A and B would do", async () => {
      const report = await run("C");
      expect(report).toMatchObject({ outcome: "report-only", change: null, next: null });
      expect(report.messages.join(" ")).toContain("Procedure A would: Lower this refund");
      expect(report.messages.join(" ")).toContain("Procedure B (before its Xero dry run) would refuse");
      expect(calls).not.toContain("transaction");
      expect(mocks.claim).not.toHaveBeenCalled();
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    });

    it("says what A has nothing to do, a closed row, and a row whose payment belongs to another booking", async () => {
      seed(deadRow({ amountCents: 4_500, status: "SUCCEEDED" }));
      mocks.reportPayment.mockResolvedValue({ ...lockedFacts.payment, bookingId: "b-other" });
      const text = (await run("C")).messages.join(" ");
      expect(text).toContain("This card refund is closed.");
      expect(text).toContain("its payment belongs to booking b-other");
    });

    it("on a row still being retried, says it is not waiting for anyone; and on a row whose payment is gone, says so", async () => {
      seed(deadRow({ status: "PENDING", attempts: 1 }));
      expect((await run("C")).messages.join(" ")).toContain("has not been given up on");
      mocks.reportPayment.mockResolvedValue(null);
      const missing = await run("C");
      expect(missing.messages).toContain("This card refund's payment was not found.");
      expect(missing.payment).toBeNull();
      expect(missing.charges).toEqual([]);
    });

    it("on a refund out of the organiser's card, names #4361 stage 3 and lists what Stripe holds there, recorded or not", async () => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildOrganiserChildModificationRefundKey("mod-1"), paymentIntentId: "pi_organiser", paymentTransactionId: null }));
      mocks.listRefundsOnCardCharge.mockImplementation(async (intent: string) =>
        intent === "pi_organiser" ? [{ id: "re_known", amount: 1_000, status: "succeeded" }, { id: "re_dashboard", amount: 2_000, status: null }] : [],
      );
      mocks.recordedRefunds.mockResolvedValue([{ stripeRefundId: "re_known" }]);
      const report = await run("C");
      const text = report.messages.join(" ");
      expect(report.row?.kind).toBe("organiser-child");
      expect(text).toContain("#4361 stage 3");
      expect(text).toContain("re_known 10.00 succeeded;");
      expect(text).toContain("re_dashboard 20.00 unknown (not recorded in the app)");
    });

    it.each<[string, LegacyGroupRefundSplit, RegExp]>([
      ["as saved", { kind: "saved", shares: new Map([["b-1", 4_000]]) }, /saved split still matches its bookings/],
      ["divided", { kind: "divided", shares: new Map([["b-1", 4_000]]), division: { savedPlan: { "b-1": 1, "b-2": 3_999 }, joiners: [{ bookingId: "b-1", valueCents: 9_000, shareCents: 4_000 }], leftOut: [] } }, /divides a bank payment by what each booking is worth now: booking b-1 40\.00 \(worth 90\.00\)/],
      ["refused", { kind: "refused", reason: "booking b-1 has too little" }, /cannot be divided between them: booking b-1 has too little\. Take this report to the club's owner/],
      ["still cancelling", { kind: "group-cancelling" }, /Wait until every booking shows as cancelled/],
    ])("#5631: on an old whole-group refund, says how Paid another way would share it: %s", async (_name, split, says) => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1"), paymentIntentId: "pi_group", paymentTransactionId: null }));
      mocks.planLegacySplit.mockResolvedValue(split);
      const text = (await run("C")).messages.join(" ");
      expect(text).toMatch(says);
      // Only where that button would record it: a refused or unfinished one is never sent back to it.
      expect(text.includes("Paid another way on its own row")).toBe("shares" in split);
      // A report takes no lock.
      expect(mocks.planLegacySplit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "settle-1" }), { lock: false });
    });

    it.each<[string, { amount: number; status: string; metadata?: { organiserChildRefundKey: string } }[], RegExp, boolean]>([
      ["this refund", [{ amount: 4_000, status: "succeeded" }], /Stripe already holds this refund\. Paid another way .* records it on each joiner .* by the saved split, and pays nobody again\. .* only the ledger line for one whose payment already shows another refund, .* booking b-1 40\.00/, false],
      ["another refund", [{ amount: 3_999, status: "pending" }], /Stripe holds another refund .* Paid another way refuses and writes nothing/, false],
      ["a joiner's refund of the same amount", [{ amount: 4_000, status: "succeeded", metadata: { organiserChildRefundKey: "k" } }], /Stripe holds another refund/, false],
      ["only a refund that failed", [{ amount: 4_000, status: "failed" }], /divides a bank payment/, true],
    ])("MUTATION: #5631: an old whole-group report asks Stripe first, as the button does: %s", async (_name, listed, says, isPlanned) => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1"), paymentIntentId: "pi_group", paymentTransactionId: null }));
      mocks.listRefundsOnCardCharge.mockImplementation(async (intent: string) => (intent === "pi_group" ? listed.map((refund, index) => ({ id: `re_${index}`, ...refund })) : []));
      mocks.planLegacySplit.mockResolvedValue({ kind: "divided", shares: new Map([["b-1", 4_000]]), division: { savedPlan: {}, joiners: [{ bookingId: "b-1", valueCents: 9_000, shareCents: 4_000 }], leftOut: [] } } satisfies LegacyGroupRefundSplit);
      expect((await run("C")).messages.join(" ")).toMatch(says);
      expect(mocks.planLegacySplit).toHaveBeenCalledTimes(isPlanned ? 1 : 0);
    });

    it("MUTATION: #5631: an old whole-group report promises no split where Stripe could not be read, as the button then refuses", async () => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1"), paymentIntentId: "pi_group", paymentTransactionId: null }));
      mocks.listRefundsOnCardCharge.mockRejectedValue(new Error("Stripe is down"));
      const text = (await run("C")).messages.join(" ");
      expect(text).toContain("cannot say what it would record");
      expect(text).toContain("Stripe's refunds on pi_group could not be read.");
      expect(mocks.planLegacySplit).not.toHaveBeenCalled();
    });

    it("MUTATION: #5631: a group payment already refunded sends nothing, and the button finishes the joiners' records", async () => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1"), paymentIntentId: "pi_group", paymentTransactionId: null }));
      mocks.findSettlement.mockResolvedValue({ id: "settle-1", status: "PARTIALLY_REFUNDED", stripePaymentIntentId: "pi_group", refundPlan: { "b-1": 4_000 } });
      expect((await run("C")).messages.join(" ")).toMatch(/already reads as refunded, so nothing is left to send back\. .* finishes any refund record still missing/);
      expect(mocks.planLegacySplit).not.toHaveBeenCalled();
    });

    it.each([
      ["a plan for nothing", { status: "SUCCEEDED", refundPlan: {} }],
      ["a payment that failed", { status: "FAILED", refundPlan: { "b-1": 4_000 } }],
    ])("on an old whole-group refund with nothing left to send, says so: %s", async (_name, settlement) => {
      seed(deadRow({ type: "REFUND_BOOKING_MODIFICATION", idempotencyKey: buildGroupSettlementRefundRecoveryIdempotencyKey("settle-1"), paymentIntentId: "pi_group", paymentTransactionId: null }));
      mocks.findSettlement.mockResolvedValue({ id: "settle-1", stripePaymentIntentId: "pi_group", ...settlement });
      const report = await run("C");
      expect(report.row?.kind).toBe("legacy-group");
      expect(report.messages.join(" ")).toContain("nothing left to send back");
      expect(mocks.planLegacySplit).not.toHaveBeenCalled();
    });

    it("on a row that is not a card refund Stuck States lists, says so, with no Stripe refunds there", async () => {
      seed(deadRow({ type: "CANCEL_PAYMENT_INTENT", idempotencyKey: "pi_cancel_x", paymentIntentId: "pi_cancel", paymentTransactionId: null }));
      const text = (await run("C")).messages.join(" ");
      expect(text).toContain("Not a card refund Stuck States lists.");
      expect(text).toContain("Stripe refunds on pi_cancel: none.");
    });
  });

  it("lists a booking's given-up card refunds, oldest first, with the id each procedure takes", async () => {
    mocks.givenUpRows.mockResolvedValue([{ id: "op-1", type: "REFUND_SUPERSEDED_PAYMENT", amountCents: SUPERSEDED_CENTS, createdAt: RAISED }]);
    expect(await givenUpCardRefundsOfBooking("b-1")).toEqual([{ operationId: "op-1", type: "REFUND_SUPERSEDED_PAYMENT", amountCents: SUPERSEDED_CENTS, raisedAt: RAISED }]);
    expect(mocks.givenUpRows.mock.calls[0][0]).toMatchObject({ where: { bookingId: "b-1" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  });
});
