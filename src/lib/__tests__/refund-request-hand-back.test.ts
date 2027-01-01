/**
 * #3827, owner decision D-3813-7 (#3492, `INV-PAY-118`): an approved refund
 * request's part that no card refund carries raises ONE officer refund task,
 * marked like an edit's, netted with it, and promised to the member as a bank
 * transfer.
 */
import { describe, expect, it, vi } from "vitest";

import { honourSelect } from "@/lib/__tests__/helpers/prisma-mocks";
import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import {
  raiseRefundRequestHandBack,
  refundAppealApprovalCeiling,
  refundAppealHandedBackParts,
  totalRefundAppealHandedBackCents,
} from "@/lib/edit-refund-hand-back";
import { openNonCancellationHandBackCents } from "@/lib/open-non-cancellation-hand-backs";
import {
  isInternetBankingLateCashCredit,
  sumInternetBankingLateCashCreditCents,
} from "@/lib/internet-banking-late-cash-credit";
import {
  isEditRefundHandBackTask,
  isNonCancellationHandBackCompletedEvent,
  isNonCancellationHandBackTask,
  isAppealHandBackTask,
  isRefundRequestHandBackTask,
  NON_CANCELLATION_HAND_BACK_WHERE,
  nonCancellationHandBackCompletedSnapshot,
  refundAppealCeilingParts,
  refundRequestHandBackOccurrenceKey,
} from "@/lib/manual-refund-task-settlement-rules";
import { readCardPlanHeldBack, readHandBackAllocationHeldBack } from "@/lib/card-plan-held-back";
import { GlobalLockNotHeldError } from "@/lib/global-lock-held";
import { isRefundOutsideBookingSettlement } from "@/lib/refund-event-outside-settlement";
import { refundRequestApprovedRefundSentence } from "@/lib/booking-modified-email-copy";

/** #4872: a live superseded capture's hold-back on the payment (none unless a test says). */
const heldBack = vi.hoisted(() => ({ cents: 0, byTransaction: new Map<string, number>(), read: vi.fn() }));
vi.mock("@/lib/superseded-capture-hold-back", () => ({
  readSupersededCaptureHeldBack: async (...args: unknown[]) => {
    heldBack.read(...args);
    return { byTransaction: new Map(heldBack.byTransaction), totalCents: heldBack.cents };
  },
}));

/** The approval ceiling alone (`refundAppealApprovalCeiling`). */
const approvalCeilingCents = async (...args: Parameters<typeof refundAppealApprovalCeiling>) => (await refundAppealApprovalCeiling(...args)).ceilingCents;

function tx(count = 1, source = "INTERNET_BANKING") {
  return {
    manualRefundTask: { createMany: vi.fn(async () => ({ count })) },
    // #5290 (PR #5650 review): the raise reads the booking's payment to record whether no card could carry it.
    booking: { findUniqueOrThrow: vi.fn(async () => ({ organiserSettled: false, parentBookingId: null, payment: { id: "pay-1", source, stripePaymentIntentId: null } })) },
  };
}

const APPEAL_KEY = "refund-request-hand-back:req-1";

describe("raising an approved appeal's hand-back (D-3813-7)", () => {
  it("raises one CANCELLED_BOOKING_HAND_BACK keyed on the request, fixed at the amount, ON CONFLICT DO NOTHING", async () => {
    const store = tx();
    const raised = await raiseRefundRequestHandBack(store as never, {
      bookingId: "booking-1",
      paymentId: "pay-1",
      refundRequestId: "req-1",
      amountCents: 10000,
      booking: { organiserSettled: false, parentBookingId: null, payment: null },
    });
    expect(raised).toBe(1);
    expect(store.manualRefundTask.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          bookingId: "booking-1",
          paymentId: "pay-1",
          amountCents: 10000,
          raisedAmountCents: 10000,
          kind: "CANCELLED_BOOKING_HAND_BACK",
          occurrenceKey: APPEAL_KEY,
          // #5290 (PR #5650 review): recorded at the raise like every hand-back. An appeal's is only ever raised on a
          // bank-paid booking today, where the record is never read; it is kept so the raise has one shape.
          reviewContext: { noCardRefundAtRaise: true },
        }),
      ],
      skipDuplicates: true,
    });
  });

  it("reports a replay that found the key taken as nothing raised", async () => {
    const store = tx(0);
    expect(
      await raiseRefundRequestHandBack(store as never, {
        bookingId: "booking-1",
        paymentId: "pay-1",
        refundRequestId: "req-1",
        amountCents: 10000,
        booking: { organiserSettled: false, parentBookingId: null, payment: null },
      }),
    ).toBe(0);
  });

  it("raises nothing when the card carries all of it", async () => {
    for (const amountCents of [0, -1]) {
      const store = tx();
      expect(
        await raiseRefundRequestHandBack(store as never, {
          bookingId: "booking-1",
          paymentId: "pay-1",
          refundRequestId: "req-1",
          amountCents,
          booking: { organiserSettled: false, parentBookingId: null, payment: null },
        }),
      ).toBe(0);
      expect(store.manualRefundTask.createMany).not.toHaveBeenCalled();
    }
  });
});

describe("telling an appeal's hand-back apart (INV-PAY-118)", () => {
  const appeal = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: refundRequestHandBackOccurrenceKey("req-1") };
  const edit = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: "edit-refund-hand-back:mod-1" };
  const cancellation = { kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null };

  it("is the hand-back kind carrying the request key", () => {
    expect(appeal.occurrenceKey).toBe(APPEAL_KEY);
    expect(isRefundRequestHandBackTask(appeal)).toBe(true);
    expect(isRefundRequestHandBackTask(edit)).toBe(false);
    expect(isRefundRequestHandBackTask(cancellation)).toBe(false);
    expect(isRefundRequestHandBackTask({ kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: APPEAL_KEY })).toBe(false);
    // ALP-1230 MUTATION: an approved refund the app had held is a refund request's, and no appeal's.
    const held = { ...appeal, occurrenceKey: refundRequestHandBackOccurrenceKey("held_booking-1_1") };
    expect(isRefundRequestHandBackTask(held)).toBe(true);
    expect([appeal, held, edit, cancellation].map(isAppealHandBackTask)).toEqual([true, false, false, false]);
  });

  it("counts as a non-cancellation hand-back, but not as an edit's", () => {
    expect(isNonCancellationHandBackTask(appeal)).toBe(true);
    expect(isNonCancellationHandBackTask(edit)).toBe(true);
    expect(isNonCancellationHandBackTask(cancellation)).toBe(false);
    // The after-cancel dismiss/reopen refusals are the edit's alone.
    expect(isEditRefundHandBackTask(appeal)).toBe(false);
  });

  it("is in the positive fragment the netting reads", () => {
    expect(NON_CANCELLATION_HAND_BACK_WHERE).toEqual({
      kind: "CANCELLED_BOOKING_HAND_BACK",
      OR: [
        { occurrenceKey: { startsWith: "edit-refund-hand-back:" } },
        { occurrenceKey: { startsWith: "refund-request-hand-back:" } },
        { occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
        { occurrenceKey: { startsWith: "bank-refund-void:" } },
      ],
    });
  });
});

describe("its completion event stays out of the cancellation's settlement", () => {
  it("marks the REFUNDED event with its own kind, which the narrative excludes", () => {
    const snapshot = nonCancellationHandBackCompletedSnapshot({
      id: "task-9",
      kind: "CANCELLED_BOOKING_HAND_BACK",
      occurrenceKey: APPEAL_KEY,
    });
    expect(snapshot).toEqual({ kind: "refund_request_hand_back_completed", manualRefundTaskId: "task-9" });
    const event = { type: "REFUNDED", snapshot, reason: "manual_refund_completed" };
    expect(isNonCancellationHandBackCompletedEvent(event)).toBe(true);
    expect(isRefundOutsideBookingSettlement(event as never)).toBe(true);
  });

  it("keeps an edit's marker, and leaves an unmarked REFUNDED event as the settlement", () => {
    expect(
      nonCancellationHandBackCompletedSnapshot({
        id: "task-1",
        kind: "CANCELLED_BOOKING_HAND_BACK",
        occurrenceKey: "edit-refund-hand-back:mod-1",
      }).kind,
    ).toBe("edit_refund_hand_back_completed");
    expect(isNonCancellationHandBackCompletedEvent({ type: "REFUNDED", snapshot: null })).toBe(false);
    expect(
      isNonCancellationHandBackCompletedEvent({
        type: "CREDITED",
        snapshot: { kind: "refund_request_hand_back_completed" },
      }),
    ).toBe(false);
  });
});

describe("the member is told the club WILL refund by bank transfer (D-3813-7)", () => {
  const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  it("keeps the card wording when the card carries it all", () => {
    expect(refundRequestApprovedRefundSentence(2500, 0, fmt)).toBe(
      "A refund of $25.00 will be processed to your original payment method.",
    );
  });
  it("promises a bank transfer when no card refund carries any of it", () => {
    expect(refundRequestApprovedRefundSentence(2500, 2500, fmt)).toBe(
      "The club will refund $25.00 to you by bank transfer.",
    );
  });
  it("names both parts for a payment partly by card", () => {
    expect(refundRequestApprovedRefundSentence(2500, 1500, fmt)).toBe(
      "A refund of $10.00 will be processed to your original payment method, and the club will refund the remaining $15.00 to you by bank transfer.",
    );
  });
});

describe("the queue payload marks an appeal's hand-back for the card", () => {
  it("true for the request key, false for an edit's or a cancellation's", async () => {
    const { toOpenManualRefundTaskPayload } = await import("@/lib/manual-refund-task-queue-payload");
    const row = {
      id: "task-1",
      bookingId: "booking-1",
      amountCents: 6000,
      raisedAmountCents: 6000,
      kind: "CANCELLED_BOOKING_HAND_BACK",
      // #3536: the payment the cash-or-bank question reads (edit reviews only).
      paymentId: null,
      payment: null,
      lateCaptureApprovalIntentId: null,
      partPaymentReviewPaymentId: null,
      partPaymentReviewXeroPaidAt: null,
      partPaymentReviewXeroPaidCents: null,
      occurrenceKey: APPEAL_KEY,
      reviewContext: null,
      // #5355: no officer has set this refund aside.
      setAsideAt: null,
      setAsideNote: null,
      setAsideBy: null,
      reason: "r",
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
      booking: {
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-03T00:00:00.000Z"),
        member: { firstName: "Ann", lastName: "Owner" },
        organisation: null,
        memberId: "ann",
        deletedAt: null,
        organiserSettled: false,
        parentBookingId: null,
        status: "CANCELLED",
        payment: null,
        importRow: null,
      },
    };
    const appealPayload = toOpenManualRefundTaskPayload(row, null);
    expect(appealPayload.refundRequestHandBack).toBe(true);
    expect(appealPayload.editRefundHandBack).toBe(false);
    expect(appealPayload.heldRefundHandBack).toBe(false);
    // ALP-1230 MUTATION: one the app held is marked, so a decline of it reads as money the club keeps.
    const heldKey = refundRequestHandBackOccurrenceKey("held_booking-1_1");
    expect(toOpenManualRefundTaskPayload({ ...row, occurrenceKey: heldKey }, null)).toMatchObject({ refundRequestHandBack: true, heldRefundHandBack: true });
    const editPayload = toOpenManualRefundTaskPayload({ ...row, occurrenceKey: "edit-refund-hand-back:m" }, null);
    expect(editPayload.refundRequestHandBack).toBe(false);
    expect(toOpenManualRefundTaskPayload({ ...row, occurrenceKey: null }, null).refundRequestHandBack).toBe(false);
  });
});

/**
 * #3827 (`INV-PAY-118`): the appeal's ceiling nets the money already returned
 * through the two channels that never move `refundedAmountCents` - every open
 * hand-back on the payment (a cancellation's own included) and the member
 * credit minted from late cash - on the server and on the screens alike.
 */
describe("the refund appeal ceiling (INV-PAY-118)", () => {
  const payment = { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 10000, refundedAmountCents: 0 };
  const lateCash = { amountCents: 3000, description: "Internet Banking payment credit for cancelled booking booking-" };
  const cancellationCredit = { amountCents: 2000, description: "Cancellation refund credit for booking booking-" };

  function capStore(openCents: number | null, creditCents: number | null, fresh: object | null = payment) {
    return {
      refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
      manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: openCents } })) },
      memberCredit: { aggregate: vi.fn(async () => ({ _sum: { amountCents: creditCents } })) },
      // #4124: the card-debt read and the payment read; no open card-refund debt.
      payment: { findUnique: vi.fn(async () => fresh && { dashboardRefundAnswers: [], recoveryOperations: [], refunds: [], ...fresh }) },
    };
  }

  it("server: subtracts every open hand-back and the late-cash credit, read BEFORE the payment", async () => {
    const store = capStore(4000, 3000);
    await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(3000);
    // A cancellation hand-back completing between the reads (no lock(1)) is
    // then counted twice - the cap errs low - never not at all.
    const paymentRead = store.payment.findUnique.mock.invocationCallOrder[0];
    expect(store.manualRefundTask.aggregate.mock.invocationCallOrder[0]).toBeLessThan(paymentRead);
    expect(store.memberCredit.aggregate.mock.invocationCallOrder[0]).toBeLessThan(paymentRead);
    expect(store.manualRefundTask.aggregate).toHaveBeenCalledWith({
      where: { paymentId: "pay-1", status: "OPEN", kind: "CANCELLED_BOOKING_HAND_BACK" },
      _sum: { amountCents: true },
    });
    expect(store.memberCredit.aggregate).toHaveBeenCalledWith({
      where: {
        sourceBookingId: { in: ["booking-1"] },
        type: "CANCELLATION_REFUND",
        description: { startsWith: "Internet Banking payment credit for " },
      },
      _sum: { amountCents: true },
    });
  });

  it("server: never below zero; zero for an uncaptured payment", async () => {
    await expect(approvalCeilingCents(capStore(9000, 9000) as never, payment)).resolves.toBe(0);
    await expect(
      approvalCeilingCents(capStore(0, 0, { ...payment, status: "PENDING" }) as never, payment),
    ).resolves.toBe(0);
  });

  // #4872 (`INV-PAY-150`): a live superseded capture's hold-back comes off the ceiling, read before the payment.
  // The approval's card plan reads it again, per charge, itself (`readCardPlanHeldBack`, ALP-1024).
  it("server: less a live superseded capture's hold-back, read before the payment", async () => {
    heldBack.cents = 2500;
    try {
      const store = capStore(4000, 3000);
      const ceiling = await refundAppealApprovalCeiling(store as never, payment);
      expect(ceiling.ceilingCents).toBe(500);
      expect(ceiling.handedBack).toEqual({ handBackCents: 4000, lateCashCreditCents: 3000, cardRefundOwedCents: 0 });
      expect(heldBack.read).toHaveBeenCalledWith(store, "pay-1");
      expect(heldBack.read.mock.invocationCallOrder.at(-1)).toBeLessThan(store.payment.findUnique.mock.invocationCallOrder.at(-1)!);
      heldBack.cents = 9000;
      await expect(approvalCeilingCents(capStore(0, 0) as never, payment)).resolves.toBe(1000);
    } finally {
      heldBack.cents = 0;
    }
  });

  /** The screen's ceiling alone (`refundAppealCeilingParts`). */
  const refundAppealCeiling = (...args: Parameters<typeof refundAppealCeilingParts>) => refundAppealCeilingParts(...args).ceilingCents;

  it("screen: the same figure from the loaded rows, counting only the late-cash credit", () => {
    expect(
      refundAppealCeiling(
        { ...payment, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [], manualRefundTasks: [{ amountCents: 4000 }, { amountCents: null }] },
        [lateCash, cancellationCredit],
      ),
    ).toBe(3000);
    expect(refundAppealCeiling({ ...payment, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [], manualRefundTasks: [] }, null)).toBe(10000);
    expect(refundAppealCeiling(null, [lateCash])).toBe(0);
  });

  // #4124: a card refund Stripe refused (or that failed later) is out of
  // `refundedAmountCents` while a recovery row is set to send it; an appeal
  // approved against it would return it twice. Server and screen both net it.
  const owingOperation = {
    id: "op-refused",
    type: "REFUND_BOOKING_MODIFICATION" as const,
    status: "FAILED" as const,
    idempotencyKey: "refund_request_refund_rr0",
    amountCents: 2500,
    allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 2500, stripeKeySuffix: "refused1" }],
    paymentTransactionId: null,
    createdAt: new Date("2026-06-20T00:00:00.000Z"),
    succeededAt: null,
  };

  it("#4124 server: an open card-refund debt comes off the appeal ceiling, read before the payment", async () => {
    const store = {
      refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
      manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
      memberCredit: { aggregate: vi.fn(async () => ({ _sum: { amountCents: null } })) },
      payment: { findUnique: vi.fn(async () => ({ ...payment, dashboardRefundAnswers: [], recoveryOperations: [owingOperation], refunds: [] })) },
    };
    await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(7500);
    // Two payment reads: the card-refund debt (its recovery rows), then the
    // payment the ceiling is taken from - the debt first, with the other sums.
    const [debtRead, paymentRead] = store.payment.findUnique.mock.calls as unknown as Array<[{ select: Record<string, unknown> }]>;
    expect(debtRead?.[0].select).toHaveProperty("recoveryOperations");
    expect(paymentRead?.[0].select).not.toHaveProperty("recoveryOperations");
    const [debtAt, paymentAt] = store.payment.findUnique.mock.invocationCallOrder;
    expect(store.manualRefundTask.aggregate.mock.invocationCallOrder[0]).toBeLessThan(paymentAt!);
    expect(store.memberCredit.aggregate.mock.invocationCallOrder[0]).toBeLessThan(paymentAt!);
    expect(debtAt).toBeLessThan(paymentAt!);
  });

  it("#4124 review F1: the parts keep the card debt apart, and the total sums all three", async () => {
    const store = {
      refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
      manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 1000 } })) },
      memberCredit: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 500 } })) },
      payment: { findUnique: vi.fn(async () => ({ ...payment, dashboardRefundAnswers: [], recoveryOperations: [owingOperation], refunds: [] })) },
    };
    const parts = await refundAppealHandedBackParts(store as never, payment);
    expect(parts).toEqual({ handBackCents: 1000, lateCashCreditCents: 500, cardRefundOwedCents: 2500 });
    expect(totalRefundAppealHandedBackCents(parts)).toBe(4000);
    expect(totalRefundAppealHandedBackCents(await refundAppealHandedBackParts(store as never, payment))).toBe(4000);
  });

  /**
   * Both payment reads answer by their `where` and return only the columns they
   * select, as the client would; another payment comes first, so a read that
   * lost its key finds the wrong one.
   */
  function selectingStore(payOne: Record<string, unknown>) {
    const rows = [
      { id: "pay-0", bookingId: "booking-0", status: "SUCCEEDED", amountCents: 50000, refundedAmountCents: 0, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [] },
      { id: "pay-1", bookingId: "booking-1", status: "SUCCEEDED", amountCents: 10000, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [], ...payOne },
    ];
    return {
      refundRequest: { findFirst: async () => null, aggregate: async () => ({ _sum: { requestedAmountCents: null } }) }, // ALP-1230: no refund on hold
      manualRefundTask: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 2000 } })) },
      memberCredit: { aggregate: vi.fn(async () => ({ _sum: { amountCents: 500 } })) },
      // ALP-1054: no card refund is reserved and unrecorded on these charges.
      memberMoneyRefundReservation: { findMany: vi.fn(async () => []) },
      payment: {
        findUnique: vi.fn(honourSelect(async (args) => rows.find((row) => matchesWhere(row, (args as { where: Record<string, unknown> }).where)) ?? null, "Payment")),
      },
    };
  }

  it("server: the ceiling is this payment's refundable cash, after what it already refunded, less what is handed back", async () => {
    // $100 captured, $10 refunded: $90 refundable, less $20 open and $5 late-cash credit.
    await expect(approvalCeilingCents(selectingStore({ refundedAmountCents: 1000 }) as never, payment)).resolves.toBe(6500);
  });

  it("MUTATION: counts a second refund before the $180 card debt, but reserves the debt for new payments", async () => {
    const debt = { ...owingOperation, amountCents: 18_000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 18_000 }] };
    const store = selectingStore({ amountCents: 40_000, refundedAmountCents: 20_000, recoveryOperations: [debt] });
    store.manualRefundTask.aggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    store.memberCredit.aggregate.mockResolvedValue({ _sum: { amountCents: 0 } });
    await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(2_000);
    await expect(approvalCeilingCents(store as never, payment, { countingNotes: true })).resolves.toBe(20_000);
  });

  it("#4124 server: the card debt is this payment's, capped at what it can still refund", async () => {
    // $100 captured, $60 refunded: a $50 refused card refund can owe only the $40 left.
    const store = selectingStore({ refundedAmountCents: 6000, dashboardRefundAnswers: [], recoveryOperations: [{ ...owingOperation, amountCents: 5000, allocationPlan: [{ paymentTransactionId: "txn-1", amountCents: 5000, stripeKeySuffix: "refused1" }] }] });
    await expect(refundAppealHandedBackParts(store as never, payment)).resolves.toEqual({ handBackCents: 2000, lateCashCreditCents: 500, cardRefundOwedCents: 4000 });
  });

  // ALP-1036 (`INV-PAY-118`, `INV-PAY-150`): a $100 booking charge and a $50 superseded capture the machinery is
  // still to refund. `Payment.amountCents` is the gross of both ($150), so the $50 comes off once: as the hold-back,
  // whose cash the open superseded refund row owes too. $150 - $20 open - $5 late-cash - $50 = $75 (not $25).
  it("ALP-1036 server: an open superseded refund row's cash is netted once, as the hold-back, never again as owed", async () => {
    const supersededRow = {
      id: "op-superseded", type: "REFUND_SUPERSEDED_PAYMENT" as const, status: "PENDING" as const,
      idempotencyKey: "payment_recovery_refund_txn-s_pi_s", amountCents: 5000, allocationPlan: null,
      paymentTransactionId: "txn-s", createdAt: new Date("2026-06-20T00:00:00.000Z"), succeededAt: null,
    };
    heldBack.cents = 5000;
    heldBack.byTransaction = new Map([["txn-s", 5000]]);
    try {
      const store = selectingStore({ amountCents: 15000, refundedAmountCents: 0, dashboardRefundAnswers: [], recoveryOperations: [supersededRow] });
      const ceiling = await refundAppealApprovalCeiling(store as never, payment);
      // MUTATION: net `openCardRefundOwedCents` whole (drop `cardRefundOwedBesideSupersededHeldBack`) and this is 2500.
      expect(ceiling.ceilingCents).toBe(7500);
      expect(ceiling.handedBack).toEqual({ handBackCents: 2000, lateCashCreditCents: 500, cardRefundOwedCents: 0 });
      // Held back on another charge, the row's cash is not the hold-back's: it stays owed, and both come off.
      heldBack.byTransaction = new Map([["txn-other", 5000]]);
      await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(2500);
      // Only part held back on its own charge: the rest of what the row owes stays owed.
      heldBack.cents = 3000;
      heldBack.byTransaction = new Map([["txn-s", 3000]]);
      await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(7500);
      // No hold-back passed (the organiser-card cap's read): the card part is the whole owed figure.
      await expect(refundAppealHandedBackParts(store as never, payment)).resolves.toMatchObject({ cardRefundOwedCents: 5000 });
      // The screen nets it the same way.
      const loaded = { ...payment, amountCents: 15000, dashboardRefundAnswers: [], recoveryOperations: [supersededRow], refunds: [], manualRefundTasks: [] };
      expect(refundAppealCeilingParts(loaded, null, { byTransaction: new Map([["txn-s", 5000]]), totalCents: 5000 })).toEqual({
        ceilingCents: 10000,
        cardRefundOwedCents: 0,
      });
    } finally {
      heldBack.cents = 0;
      heldBack.byTransaction = new Map();
    }
  });

  it("ALP-1024 server: the approval's card plan leaves alone what an open card refund row still owes on its charge", async () => {
    // $100 captured over two charges; the refused $25 slice is still owed out of txn-1, beside a superseded hold-back on txn-2.
    const charge = (id: string, amountCents: number, refundedAmountCents: number, minute: number) => ({
      id, source: "STRIPE", stripePaymentIntentId: `pi_${id}`, status: "SUCCEEDED", amountCents, refundedAmountCents,
      createdAt: new Date(Date.UTC(2026, 5, 20, 0, minute)), insertionSeq: minute,
    });
    const findMany = vi.fn(async () => [charge("txn-1", 6000, 1000, 0), charge("txn-2", 4000, 0, 5)]);
    const queryRaw = vi.fn(async () => [{ held: true }]);
    const store = { ...selectingStore({ refundedAmountCents: 1000, dashboardRefundAnswers: [], recoveryOperations: [owingOperation] }), $queryRaw: queryRaw, paymentTransaction: { findMany } };
    heldBack.byTransaction = new Map([["txn-2", 1500]]);
    heldBack.cents = 1500;
    try {
      const held = await readCardPlanHeldBack(store as never, payment.id);
      expect(Object.fromEntries(held.byTransaction)).toEqual({ "txn-1": 2500, "txn-2": 1500 });
      // ALP-1033: beside the plan's map, the superseded part alone and what the open rows hold beyond it.
      expect(held.superseded).toMatchObject({ totalCents: 1500 });
      expect(held.owedHeldCents).toBe(2500);
      // Every part read here, after the lock(1) check: the superseded part, then the charges of this payment only.
      expect(heldBack.read).toHaveBeenCalledWith(store, payment.id);
      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { paymentId: payment.id } }));
      // MUTATION (concurrency R2, `INV-LOCK-003`): the lock(1) check runs before every read, not just the last.
      const lockCheckedAt = queryRaw.mock.invocationCallOrder[0]!;
      expect(lockCheckedAt).toBeLessThan(heldBack.read.mock.invocationCallOrder.at(-1)!);
      expect(lockCheckedAt).toBeLessThan(store.payment.findUnique.mock.invocationCallOrder[0]!);
      expect(lockCheckedAt).toBeLessThan(findMany.mock.invocationCallOrder[0]!);
    } finally {
      heldBack.byTransaction = new Map();
      heldBack.cents = 0;
    }
    // The ceiling's figure is unchanged: it already nets the owed card refund once.
    await expect(approvalCeilingCents(store as never, payment)).resolves.toBe(4000);
  });

  it("ALP-1033, ALP-1061 server: a hand-back's allocation leaves the owed cash alone when its completion holds lock(1), and only then", async () => {
    const findMany = vi.fn(async () => [{ id: "txn-1", source: "STRIPE", stripePaymentIntentId: "pi_txn-1", status: "SUCCEEDED", amountCents: 10_000, refundedAmountCents: 1000, createdAt: new Date(Date.UTC(2026, 5, 20)), insertionSeq: 0 }]);
    const store = { ...selectingStore({ refundedAmountCents: 1000, dashboardRefundAnswers: [], recoveryOperations: [owingOperation] }), $queryRaw: vi.fn(async () => [{ held: true }]), paymentTransaction: { findMany } };
    // MUTATION: read the superseded hold-back alone under lock(1) and it holds nothing of txn-1's owed $25.
    const underLock = await readHandBackAllocationHeldBack(store as never, payment.id, true);
    expect(Object.fromEntries(underLock.byTransaction)).toEqual({ "txn-1": 2500 });
    expect(underLock.owedHeldCents).toBe(2500);
    // A completion with no lock(1) (a late capture's hand-back) keeps the superseded hold-back alone, and reads no open row or charge for it.
    findMany.mockClear();
    const other = await readHandBackAllocationHeldBack(store as never, payment.id, false);
    expect(Object.fromEntries(other.byTransaction)).toEqual({});
    expect(other.owedHeldCents).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("ALP-1024 concurrency F3: the card plan's hold-back refuses to read without lock(1)", async () => {
    const findMany = vi.fn();
    const store = { ...selectingStore({}), $queryRaw: vi.fn(async () => [{ held: false }]), paymentTransaction: { findMany } };
    const supersededReadsBefore = heldBack.read.mock.calls.length;
    await expect(readCardPlanHeldBack(store as never, payment.id)).rejects.toBeInstanceOf(GlobalLockNotHeldError);
    // Concurrency R2: no read at all without the lock - not the superseded hold-back, the open rows or the charges.
    expect(heldBack.read.mock.calls.length).toBe(supersededReadsBefore);
    expect(store.payment.findUnique).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it("#4124 screen: the same figure from the loaded rows", () => {
    expect(refundAppealCeilingParts({ ...payment, dashboardRefundAnswers: [], recoveryOperations: [owingOperation], refunds: [], manualRefundTasks: [] }, null)).toEqual({
      ceilingCents: 7500,
      cardRefundOwedCents: 2500,
    });
    // Made since: the debt is gone and the cap is whole again.
    expect(
      refundAppealCeiling({ ...payment, dashboardRefundAnswers: [], recoveryOperations: [{ ...owingOperation, status: "SUCCEEDED" as const }], refunds: [], manualRefundTasks: [] }, null),
    ).toBe(10000);
  });

  it("the late-cash predicate keys on the pipeline's prefix and type, never on amount", () => {
    expect(isInternetBankingLateCashCredit(lateCash)).toBe(true);
    expect(isInternetBankingLateCashCredit({ description: "Internet Banking payment credit for booking abc" })).toBe(true);
    expect(isInternetBankingLateCashCredit(cancellationCredit)).toBe(false);
    expect(isInternetBankingLateCashCredit({ ...lateCash, type: "BOOKING_MODIFICATION_REFUND" })).toBe(false);
    expect(isInternetBankingLateCashCredit({ description: null })).toBe(false);
    expect(sumInternetBankingLateCashCreditCents([lateCash, lateCash, cancellationCredit])).toBe(6000);
  });

  it("an edit or a cancel keeps EXCLUDING the cancellation's own task (by design)", async () => {
    const store = capStore(4000, 3000);
    await openNonCancellationHandBackCents(store as never, "pay-1");
    expect(store.manualRefundTask.aggregate).toHaveBeenCalledWith({
      where: expect.objectContaining({
        OR: [
          { occurrenceKey: { startsWith: "edit-refund-hand-back:" } },
          { occurrenceKey: { startsWith: "refund-request-hand-back:" } },
          { occurrenceKey: { startsWith: "card-refund-paid-another-way:" } },
          { occurrenceKey: { startsWith: "bank-refund-void:" } },
        ],
      }),
      _sum: { amountCents: true },
    });
    expect(store.memberCredit.aggregate).not.toHaveBeenCalled();
  });
});
