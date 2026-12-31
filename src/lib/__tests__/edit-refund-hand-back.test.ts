/**
 * #3827, owner decision D-3813-6 (#3492, `INV-PAY-117`): an internet-banking
 * (or cash) price reduction, from any edit or a guest's acceptance, raises ONE
 * officer refund task in the money-to-settle queue, and the member's email says
 * the club will refund them by bank transfer.
 */
import { describe, expect, it, vi } from "vitest";

// The three writers a raise hands on to once the task exists. Each is proved in
// its own suite; here only WHAT the raise hands them is pinned (#5290, #4516).
const handOn = vi.hoisted(() => ({
  postHandBackObligation: vi.fn(async () => undefined),
  bindOrganiserExtraRefundToHandBack: vi.fn(async () => false),
  seedUnevidencedCardCapture: vi.fn(async () => null),
}));
const held = vi.hoisted(() => ({ leftAloneIfSecondCents: 0 }));
// ALP-1230: what waits on an officer is `held`, nothing unless a test says so; `bank-refund-beside-its-note.realdb.test.ts` raises a task that carries the check.
vi.mock("@/lib/xero-inbound/unproved-note-refund", () => ({ readHeldBankRefund: async () => (held.leftAloneIfSecondCents > 0 ? held : null), recordHeldCheckOnTask: vi.fn() }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postHandBackObligation: handOn.postHandBackObligation,
}));
vi.mock("@/lib/organiser-extra-netting", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/organiser-extra-netting")),
  bindOrganiserExtraRefundToHandBack: handOn.bindOrganiserExtraRefundToHandBack,
}));
vi.mock("@/lib/payment-transactions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/payment-transactions")),
  seedUnevidencedCardCapture: handOn.seedUnevidencedCardCapture,
}));

import { honourSelect } from "@/lib/__tests__/helpers/prisma-mocks";
import { matchesWhere } from "@/lib/__tests__/support/prisma-where";
import {
  assertByHandReviewRefundWithinUnpromisedCash,
  assertGroupMirrorHandBackWithinUnpromisedCash,
  editHandBackCashCeiling,
  editRefundBankTransferPayee,
  editRefundGoesBackByHand,
  raiseEditRefundHandBackIfOwed,
  raiseRefundRequestHandBack,
  refundableCashNetOfOpenHandBacks,
} from "@/lib/edit-refund-hand-back";
import {
  GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_AND_HAND_BACKS_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_NOTE_TO_CHECK_MESSAGE,
  REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE,
} from "@/lib/edit-financial-review-refund-refusals";
import { GROUP_CANCEL_IN_PROGRESS_RAISE_MESSAGE } from "@/lib/group-cancel-in-progress";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import {
  EDIT_REFUND_HAND_BACK_KEY_PREFIX,
  editRefundHandBackOccurrenceKey,
  isEditRefundHandBackTask,
  NOT_NON_CANCELLATION_HAND_BACK_WHERE,
} from "@/lib/manual-refund-task-settlement-rules";
import { bookingModifiedRefundSentence } from "@/lib/booking-modified-email-copy";
import { disputedEditRefundHandBackReason, DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND, DISPUTED_HAND_BACK_LOST_NOT_PAYABLE, DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE, editRefundHandBackReason, refundRequestHandBackReason } from "@/lib/manual-refund-task-copy";

function tx() {
  return { manualRefundTask: { createMany: vi.fn(async () => ({ count: 1 })), findUniqueOrThrow: vi.fn(async () => ({ id: "handback" })) }, xeroSyncOperation: { findMany: vi.fn(async () => []) } };
}

type Row = Record<string, unknown>;

/** The first row a `where` selects, shaped by the query's `select` as the client would return it. */
function findRow(rows: readonly Row[], model: "Booking" | "Payment" | "ManualRefundTask") {
  return vi.fn(honourSelect(async (args) => rows.find((row) => matchesWhere(row, (args as { where?: Row } | undefined)?.where)) ?? null, model));
}

/**
 * A hand-back table that keeps the unique occurrence key: `createMany` skips a
 * key already taken (ON CONFLICT DO NOTHING), and the read finds the row by its
 * key and returns only the columns it selected. It starts with another edit's
 * hand-back on the same booking, so a read that lost its key finds the wrong row.
 */
function handBackStore(seed: Row[] = []) {
  const tasks: Row[] = [
    { id: "task-other", occurrenceKey: "edit-refund-hand-back:mod-0", amountCents: 1234, paymentId: "pay-1" },
    ...seed,
  ];
  const read = findRow(tasks, "ManualRefundTask");
  return {
    tasks,
    manualRefundTask: {
      createMany: vi.fn(async ({ data }: { data: Row[]; skipDuplicates: boolean }) => {
        let count = 0;
        for (const row of data) {
          if (tasks.some((task) => task.occurrenceKey === row.occurrenceKey)) continue;
          tasks.push({ id: `task-${tasks.length}`, ...row });
          count += 1;
        }
        return { count };
      }),
      findUniqueOrThrow: vi.fn(async (args: unknown) => {
        const row = await read(args as never);
        if (!row) throw new Error("No ManualRefundTask found");
        return row;
      }),
    },
    // The organiser's group cancel is not under way: the child is live and so is its group.
    booking: {
      findUnique: findRow([{ id: "child-1", status: "PAID", parentBookingId: "organiser-1" }], "Booking"),
      findUniqueOrThrow: vi.fn(async () => ({ organiserSettled: false, parentBookingId: null, payment: { id: "pay-1", source: "INTERNET_BANKING", stripePaymentIntentId: null } })),
    },
    groupBooking: { findUnique: vi.fn(async () => ({ status: "OPEN" })) },
  };
}

/**
 * The reads a dispute-held raise makes, each answering by its `where` and
 * shaped by its `select`: the payment (another payment comes first), the
 * payment's captured transactions, and the disputes on any intent. pay-1's
 * disputes sit on its own intent, its top-up's and a transaction's; pay-0's
 * disputes (its own intent's and its transaction's) and a WON one on pay-1
 * hold nothing for this edit.
 */
function disputeReads() {
  const transactions: Row[] = [
    { paymentId: "pay-0", stripePaymentIntentId: "pi_other_txn" },
    { paymentId: "pay-1", stripePaymentIntentId: "pi_txn" },
    { paymentId: "pay-1", stripePaymentIntentId: null },
  ];
  const disputes: Row[] = [
    { stripeDisputeId: "dp_other", stripePaymentIntentId: "pi_other", status: "LOST", amountCents: 900 },
    { stripeDisputeId: "dp_main", stripePaymentIntentId: "pi_main", status: "LOST", amountCents: 3000 },
    { stripeDisputeId: "dp_won", stripePaymentIntentId: "pi_main", status: "WON", amountCents: 500 },
    { stripeDisputeId: "dp_extra", stripePaymentIntentId: "pi_extra", status: "OPEN", amountCents: 2000 },
    { stripeDisputeId: "dp_txn", stripePaymentIntentId: "pi_txn", status: "LOST", amountCents: 1000 },
    { stripeDisputeId: "dp_other_txn", stripePaymentIntentId: "pi_other_txn", status: "LOST", amountCents: 800 },
  ];
  const payments = [
    { id: "pay-0", stripePaymentIntentId: "pi_other", additionalPaymentIntentId: null },
    { id: "pay-1", stripePaymentIntentId: "pi_main", additionalPaymentIntentId: "pi_extra" },
  ];
  const where = (rows: Row[]) => vi.fn(honourSelect(async (args) => rows.filter((row) => matchesWhere(row, (args as { where?: Row }).where))));
  return {
    payment: { findUniqueOrThrow: findRow(payments, "Payment") },
    paymentTransaction: { findMany: where(transactions) },
    stripeDispute: { findMany: where(disputes) },
  };
}

const JOURNAL = { journal: "edit-1" } as never;
const MEMBER_PAID = { organiserSettled: false, parentBookingId: null, payment: null };
const ORGANISER_PAID_BY_BANK = { organiserSettled: true, parentBookingId: "organiser-1", payment: { source: "INTERNET_BANKING" } };
const BANK_REDUCTION = { refundAmountCents: 6000, hasSucceededPayment: false, refundHeldForDispute: false };

describe("which edit refunds go back by hand (D-3813-6)", () => {
  it("a refund not captured through Stripe does; a card refund, credit, or nothing does not", () => {
    expect(editRefundGoesBackByHand({ refundAmountCents: 6000, hasSucceededPayment: false, refundHeldForDispute: false })).toBe(true);
    expect(editRefundGoesBackByHand({ refundAmountCents: 6000, hasSucceededPayment: true, refundHeldForDispute: false })).toBe(false);
    expect(editRefundGoesBackByHand({ refundAmountCents: 0, hasSucceededPayment: false, refundHeldForDispute: false })).toBe(false);
  });
});

describe("raising the edit's refund hand-back", () => {
  it("raises one CANCELLED_BOOKING_HAND_BACK keyed on the modification, fixed at the refund, idempotent on replay", async () => {
    const store = tx();
    const raised = await raiseEditRefundHandBackIfOwed(store as never, {
      bookingId: "booking-1",
      paymentId: "pay-1",
      bookingModificationId: "mod-1",
      adjusted: { refundAmountCents: 6000, hasSucceededPayment: false, refundHeldForDispute: false },
      editLabel: "date change",
      booking: { organiserSettled: false, parentBookingId: null, payment: null },
    });
    expect(raised).toBe(true);
    expect(store.manualRefundTask.createMany).toHaveBeenCalledTimes(1);
    const [{ data, skipDuplicates }] = store.manualRefundTask.createMany.mock.calls[0] as unknown as [
      { data: Array<Record<string, unknown>>; skipDuplicates: boolean },
    ];
    // ON CONFLICT DO NOTHING: a replay inside the same edit transaction must
    // not raise a unique violation, which would abort the edit.
    expect(skipDuplicates).toBe(true);
    expect(data).toEqual([
      expect.objectContaining({
        bookingId: "booking-1",
        paymentId: "pay-1",
        amountCents: 6000,
        raisedAmountCents: 6000,
        kind: "CANCELLED_BOOKING_HAND_BACK",
        occurrenceKey: "edit-refund-hand-back:mod-1",
        // #5290: raised because no card could carry it, recorded for its close's bank refund line.
        reviewContext: { noCardRefundAtRaise: true },
      }),
    ]);
    expect(String(data[0]!.reason).length).toBeLessThanOrEqual(500);
    expect(data[0]!.reason).toBe(editRefundHandBackReason({ bookingId: "booking-1", editLabel: "date change", payee: "member" }));
  });

  it("raises nothing for a card refund, a zero refund or a booking with no payment row", async () => {
    for (const [adjusted, paymentId] of [
      [{ refundAmountCents: 6000, hasSucceededPayment: true, refundHeldForDispute: false }, "pay-1"],
      [{ refundAmountCents: 0, hasSucceededPayment: false, refundHeldForDispute: false }, "pay-1"],
      [{ refundAmountCents: 6000, hasSucceededPayment: false, refundHeldForDispute: false }, null],
    ] as const) {
      const store = tx();
      const raised = await raiseEditRefundHandBackIfOwed(store as never, {
        bookingId: "booking-1",
        paymentId,
        bookingModificationId: "mod-1",
        adjusted,
        editLabel: "date change",
        booking: { organiserSettled: false, parentBookingId: null, payment: null },
      });
      expect(raised).toBe(false);
      expect(store.manualRefundTask.createMany).not.toHaveBeenCalled();
    }
  });

  it("cuts a reason longer than the column to the column's width, and an appeal's too", async () => {
    const editLabel = "x".repeat(600);
    const edit = handBackStore();
    await raiseEditRefundHandBackIfOwed(edit as never, {
      bookingId: "booking-1", paymentId: "pay-1", bookingModificationId: "mod-1", adjusted: BANK_REDUCTION, editLabel, booking: MEMBER_PAID,
    });
    expect(edit.tasks.at(-1)!.reason).toBe(editRefundHandBackReason({ bookingId: "booking-1", editLabel, payee: "member" }).slice(0, MANUAL_REFUND_TASK_REASON_MAX));
    expect(edit.tasks.at(-1)!.reason).toHaveLength(MANUAL_REFUND_TASK_REASON_MAX);
    const bookingId = "b".repeat(600);
    const appeal = handBackStore();
    await raiseRefundRequestHandBack(appeal as never, { bookingId, paymentId: "pay-1", refundRequestId: "rr-1", amountCents: 2500, booking: MEMBER_PAID });
    expect(appeal.tasks.at(-1)!.reason).toBe(refundRequestHandBackReason({ bookingId, payee: "member" }).slice(0, MANUAL_REFUND_TASK_REASON_MAX));
    expect(appeal.tasks.at(-1)!.reason).toHaveLength(MANUAL_REFUND_TASK_REASON_MAX);
  });
});

/*
  #4516 (M4d) and #5290: once the task exists, the raise hands it on. With the
  journal, the task's refund debt (R05) posts for the amount the task holds;
  a member's own bank reduction also seeds the card money Stripe has no record
  of; an organiser's binds the organiser's waiting refund note to the task.
  Without the journal, a member's raise reads nothing back.
*/
describe("what an edit's hand-back hands on once raised", () => {
  const editRaise = (store: ReturnType<typeof handBackStore>, overrides: Partial<Parameters<typeof raiseEditRefundHandBackIfOwed>[1]> = {}) =>
    raiseEditRefundHandBackIfOwed(store as never, {
      bookingId: "booking-1", paymentId: "pay-1", bookingModificationId: "mod-1", adjusted: BANK_REDUCTION, editLabel: "date change", booking: MEMBER_PAID,
      ...overrides,
    });

  it("a member's, with the journal: posts the task's refund debt for its amount and seeds the unevidenced card capture", async () => {
    const store = handBackStore();
    await expect(editRaise(store, { journal: JOURNAL, actorMemberId: "officer-1" })).resolves.toBe(true);
    const raisedId = store.tasks.at(-1)!.id;
    expect(raisedId).toBe("task-1");
    expect(handOn.postHandBackObligation).toHaveBeenCalledTimes(1);
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, {
      bookingId: "booking-1", taskId: "task-1", amountCents: 6000, origin: "APP", actorMemberId: "officer-1", debtorRead: "booking-row",
    });
    expect(handOn.seedUnevidencedCardCapture).toHaveBeenCalledTimes(1);
    expect(handOn.seedUnevidencedCardCapture).toHaveBeenCalledWith(store, JOURNAL, "pay-1");
    expect(handOn.bindOrganiserExtraRefundToHandBack).not.toHaveBeenCalled();
  });

  it("names no actor as null", async () => {
    const store = handBackStore();
    await editRaise(store, { journal: JOURNAL });
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, expect.objectContaining({ actorMemberId: null }));
  });

  it("a member's, without the journal: reads nothing back, posts nothing, seeds nothing", async () => {
    const store = handBackStore();
    await expect(editRaise(store)).resolves.toBe(true);
    expect(store.manualRefundTask.createMany).toHaveBeenCalledTimes(1);
    expect(store.manualRefundTask.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(handOn.postHandBackObligation).not.toHaveBeenCalled();
    expect(handOn.seedUnevidencedCardCapture).not.toHaveBeenCalled();
    expect(handOn.bindOrganiserExtraRefundToHandBack).not.toHaveBeenCalled();
  });

  it("an organiser's, without the journal: binds the organiser's refund to the task, and posts and seeds nothing", async () => {
    const store = handBackStore();
    await expect(editRaise(store, { bookingId: "child-1", booking: ORGANISER_PAID_BY_BANK })).resolves.toBe(true);
    expect(handOn.bindOrganiserExtraRefundToHandBack).toHaveBeenCalledTimes(1);
    expect(handOn.bindOrganiserExtraRefundToHandBack).toHaveBeenCalledWith(store, { bookingId: "child-1", handBackTaskId: "task-1" });
    expect(handOn.postHandBackObligation).not.toHaveBeenCalled();
    expect(handOn.seedUnevidencedCardCapture).not.toHaveBeenCalled();
  });

  it("an organiser's, with the journal: binds and posts, but seeds no card capture (the organiser's money, not the member's card)", async () => {
    const store = handBackStore();
    await expect(editRaise(store, { bookingId: "child-1", booking: ORGANISER_PAID_BY_BANK, journal: JOURNAL })).resolves.toBe(true);
    expect(handOn.bindOrganiserExtraRefundToHandBack).toHaveBeenCalledWith(store, { bookingId: "child-1", handBackTaskId: "task-1" });
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, expect.objectContaining({ bookingId: "child-1", taskId: "task-1", amountCents: 6000 }));
    expect(handOn.seedUnevidencedCardCapture).not.toHaveBeenCalled();
  });

  it("a dispute-held one, with the journal: posts, but seeds no capture (a card refund is held, not missing)", async () => {
    const store = { ...handBackStore(), ...disputeReads() };
    await expect(editRaise(store as never, { adjusted: { refundAmountCents: 6000, hasSucceededPayment: true, refundHeldForDispute: true }, journal: JOURNAL })).resolves.toBe(true);
    expect(handOn.postHandBackObligation).toHaveBeenCalledTimes(1);
    expect(handOn.seedUnevidencedCardCapture).not.toHaveBeenCalled();
  });

  it("a replay over a task with no amount posts no debt", async () => {
    const store = handBackStore([{ id: "task-old", occurrenceKey: "edit-refund-hand-back:mod-1", amountCents: null, paymentId: "pay-1" }]);
    await expect(editRaise(store, { journal: JOURNAL })).resolves.toBe(true);
    expect(store.tasks).toHaveLength(2);
    expect(handOn.postHandBackObligation).not.toHaveBeenCalled();
  });

  it("a replay posts the amount the task holds, not the amount this raise asked for", async () => {
    // The task was raised earlier for 4000; this raise of 6000 adds no second task, and the debt is the task's.
    const store = handBackStore([{ id: "task-old", occurrenceKey: "edit-refund-hand-back:mod-1", amountCents: 4000, paymentId: "pay-1" }]);
    await expect(editRaise(store, { journal: JOURNAL })).resolves.toBe(true);
    expect(store.tasks).toHaveLength(2);
    expect(handOn.postHandBackObligation).toHaveBeenCalledTimes(1);
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, expect.objectContaining({ taskId: "task-old", amountCents: 4000 }));
  });
});

describe("what an appeal's hand-back hands on once raised (#4516)", () => {
  const appealRaise = (store: ReturnType<typeof handBackStore>, journal: typeof JOURNAL | null, actorMemberId?: string) =>
    raiseRefundRequestHandBack(store as never, { bookingId: "booking-1", paymentId: "pay-1", refundRequestId: "rr-1", amountCents: 2500, booking: MEMBER_PAID, journal, actorMemberId });

  it("with the journal: posts the task's refund debt as an officer's concession, for the amount the task holds", async () => {
    const store = handBackStore();
    await expect(appealRaise(store, JOURNAL, "officer-1")).resolves.toBe(1);
    expect(handOn.postHandBackObligation).toHaveBeenCalledTimes(1);
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, {
      bookingId: "booking-1", taskId: "task-1", amountCents: 2500, origin: "OFFICER", actorMemberId: "officer-1", debtorRead: "booking-row", concessionCents: 2500,
    });
    await appealRaise(handBackStore(), JOURNAL);
    expect(handOn.postHandBackObligation).toHaveBeenLastCalledWith(expect.anything(), JOURNAL, expect.objectContaining({ actorMemberId: null }));
    // ALP-1230: what an edit owed of a held request is no concession.
    await raiseRefundRequestHandBack(handBackStore() as never, { bookingId: "booking-1", paymentId: "pay-1", refundRequestId: "held_booking-1_1", amountCents: 2500, booking: MEMBER_PAID, journal: JOURNAL as never, owedByEditCents: 1000 });
    expect(handOn.postHandBackObligation).toHaveBeenLastCalledWith(expect.anything(), JOURNAL, expect.objectContaining({ concessionCents: 1500 }));
  });

  it("without the journal: reads nothing back and posts nothing", async () => {
    const store = handBackStore();
    await expect(appealRaise(store, null)).resolves.toBe(1);
    expect(store.manualRefundTask.findUniqueOrThrow).not.toHaveBeenCalled();
    expect(handOn.postHandBackObligation).not.toHaveBeenCalled();
  });

  it("a replay over a task with no amount posts no debt and reports nothing raised", async () => {
    const store = handBackStore([{ id: "task-old", occurrenceKey: "refund-request-hand-back:rr-1", amountCents: null, paymentId: "pay-1" }]);
    await expect(appealRaise(store, JOURNAL)).resolves.toBe(0);
    expect(handOn.postHandBackObligation).not.toHaveBeenCalled();
  });

  it("a replay posts the amount the task holds, not the amount this raise asked for, and reports nothing raised", async () => {
    // The task was raised earlier for 1800; this raise of 2500 adds no second task, and the debt is the task's.
    const store = handBackStore([{ id: "task-old", occurrenceKey: "refund-request-hand-back:rr-1", amountCents: 1800, paymentId: "pay-1" }]);
    await expect(appealRaise(store, JOURNAL)).resolves.toBe(0);
    expect(store.tasks).toHaveLength(2);
    expect(handOn.postHandBackObligation).toHaveBeenCalledTimes(1);
    expect(handOn.postHandBackObligation).toHaveBeenCalledWith(store, JOURNAL, expect.objectContaining({ taskId: "task-old", amountCents: 1800 }));
  });
});

/*
  #5061 follow-up (`INV-PAY-154`): a card-paid reduction whose capture an OPEN
  or LOST Stripe dispute holds goes back by hand to the member, never to a
  group organiser, and the task's reason names the holding dispute read under
  the edit's locks. The whole door is proved on PostgreSQL in
  `stripe-dispute-edit.realdb.test.ts`; this pins the raise itself.
*/
describe("#5061 follow-up: a disputed card refund is handed back by hand", () => {
  const DISPUTED = { refundAmountCents: 6000, hasSucceededPayment: true, refundHeldForDispute: true };
  function disputeTx() {
    return {
      ...tx(),
      payment: {
        findUniqueOrThrow: vi.fn(async () => ({ id: "pay-1", stripePaymentIntentId: "pi_1", additionalPaymentIntentId: null })),
      },
      paymentTransaction: { findMany: vi.fn(async () => []) },
      stripeDispute: {
        findMany: vi.fn(async () => [
          { stripeDisputeId: "dp_1", stripePaymentIntentId: "pi_1", status: "LOST", amountCents: 6000 },
        ]),
      },
    };
  }

  it("goes back by hand although captured through Stripe, and the payee is always the member", () => {
    expect(editRefundGoesBackByHand(DISPUTED)).toBe(true);
    expect(editRefundBankTransferPayee(DISPUTED, { organiserSettled: true, parentBookingId: "organiser-1", payment: { source: "INTERNET_BANKING" } } as never)).toBe("member");
    expect(editRefundBankTransferPayee({ ...DISPUTED, refundHeldForDispute: false }, { organiserSettled: false, parentBookingId: null, payment: null } as never)).toBeNull();
  });

  it("raises one hand-back whose reason names the holding dispute and the edit", async () => {
    const store = disputeTx();
    const raised = await raiseEditRefundHandBackIfOwed(store as never, {
      bookingId: "booking-1",
      paymentId: "pay-1",
      bookingModificationId: "mod-1",
      adjusted: DISPUTED,
      editLabel: "date change",
      booking: { organiserSettled: false, parentBookingId: null, payment: null },
    });
    expect(raised).toBe(true);
    expect(store.stripeDispute.findMany).toHaveBeenCalledTimes(1);
    const [{ data }] = store.manualRefundTask.createMany.mock.calls[0] as unknown as [{ data: Array<Record<string, unknown>> }];
    // Review of PR #5650 (N1): a dispute holds a card refund, so its close posts no bank refund line, as on main.
    expect(data).toEqual([expect.objectContaining({ amountCents: 6000, occurrenceKey: "edit-refund-hand-back:mod-1", reviewContext: { noCardRefundAtRaise: false } })]);
    expect(String(data[0]!.reason)).toBe(
      disputedEditRefundHandBackReason({ bookingId: "booking-1", editLabel: "date change", disputes: [{ stripeDisputeId: "dp_1", status: "LOST" as never }] }),
    );
    expect(String(data[0]!.reason)).toContain("dp_1");
    expect(String(data[0]!.reason)).toContain("date change");
  });

  it("the reason names every dispute holding this payment's captures - its own intent's, its top-up's and a transaction's - and no other's", async () => {
    const store = { ...handBackStore(), ...disputeReads() };
    await raiseEditRefundHandBackIfOwed(store as never, {
      bookingId: "booking-1", paymentId: "pay-1", bookingModificationId: "mod-1", adjusted: DISPUTED, editLabel: "date change", booking: MEMBER_PAID,
    });
    const named = [
      { stripeDisputeId: "dp_main", status: "LOST" as const },
      { stripeDisputeId: "dp_extra", status: "OPEN" as const },
      { stripeDisputeId: "dp_txn", status: "LOST" as const },
    ];
    expect(store.tasks.at(-1)!.reason).toBe(disputedEditRefundHandBackReason({ bookingId: "booking-1", editLabel: "date change", disputes: named }));
  });
});

describe("#3949 review round 4: no refund to the organiser is raised while the group cancel is part-way through", () => {
  function groupTx(childStatus: string, groupStatus: string) {
    return {
      ...tx(),
      booking: {
        // Read by id and shaped by its select; another booking comes first, so a read that lost its key finds the wrong one.
        findUnique: findRow([{ id: "other-1", status: "PAID", parentBookingId: null }, { id: "child-1", status: childStatus, parentBookingId: "organiser-1" }], "Booking"),
        // #5290 review: an appeal's raise records whether a card could carry it (`bookingNoCardRefundAtRaiseContext`).
        findUniqueOrThrow: vi.fn(async () => ({ ...ORGANISER_PAID_BY_BANK, payment: { id: "pay-1", source: "INTERNET_BANKING", stripePaymentIntentId: null } })),
      },
      groupBooking: { findUnique: vi.fn(async () => ({ status: groupStatus })) },
    };
  }
  const editRaise = (store: ReturnType<typeof groupTx>) =>
    raiseEditRefundHandBackIfOwed(store as never, {
      bookingId: "child-1", paymentId: "pay-1", bookingModificationId: "mod-1",
      adjusted: { refundAmountCents: 10_000, hasSucceededPayment: false, refundHeldForDispute: false }, editLabel: "date change", booking: ORGANISER_PAID_BY_BANK,
    });
  const appealRaise = (store: ReturnType<typeof groupTx>) =>
    raiseRefundRequestHandBack(store as never, { bookingId: "child-1", paymentId: "pay-1", refundRequestId: "rr-1", amountCents: 10_000, booking: ORGANISER_PAID_BY_BANK });

  it("an edit's and an appeal's are refused (409) while the group is CANCELLED and the child not yet claimed; nothing is raised", async () => {
    for (const raise of [editRaise, appealRaise]) {
      const store = groupTx("PAID", "CANCELLED");
      await expect(raise(store)).rejects.toMatchObject({ status: 409, message: GROUP_CANCEL_IN_PROGRESS_RAISE_MESSAGE });
      expect(store.manualRefundTask.createMany).not.toHaveBeenCalled();
    }
  });

  it("raised as before on a live group, and once the cancel has claimed the child", async () => {
    for (const raise of [editRaise, appealRaise]) {
      for (const [child, group] of [["PAID", "OPEN"], ["CANCELLED", "CANCELLED"]] as const) {
        const store = groupTx(child, group);
        await raise(store);
        expect(store.manualRefundTask.createMany).toHaveBeenCalledTimes(1);
      }
    }
  });
});

/*
  #3827 (`INV-PAY-117`) and #3949 (`INV-PAY-137`): what a refund sent by hand may
  still promise is the payment's refundable cash less the edit and appeal
  hand-backs still open on it. Each read answers by its `where` and returns only
  the columns it selected, so a query that loses a key or a column changes the cap.
*/
describe("the caps on a refund sent by hand (INV-PAY-117, INV-PAY-137)", () => {
  // pay-1: $300 captured, $50 already refunded, so $250 refundable. Another payment comes first.
  // Neither owes a card refund unless a case says (ALP-1004).
  const payments: Row[] = [
    { id: "pay-2", status: "SUCCEEDED", amountCents: 90000, refundedAmountCents: 0, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [] },
    { id: "pay-1", status: "SUCCEEDED", amountCents: 30000, refundedAmountCents: 5000, dashboardRefundAnswers: [], recoveryOperations: [], refunds: [] },
  ];
  // Netted on pay-1: an open edit hand-back ($100) and an open appeal hand-back ($60), so $90 is unpromised.
  // Not netted: the cancellation's own (keyless), a dismissed edit's, and one on pay-2.
  const handBack = { kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", paymentId: "pay-1" };
  const tasks: Row[] = [
    { ...handBack, id: "task-edit", occurrenceKey: "edit-refund-hand-back:mod-1", amountCents: 10000 },
    { ...handBack, id: "task-appeal", occurrenceKey: "refund-request-hand-back:rr-1", amountCents: 6000 },
    { ...handBack, id: "task-cancel", occurrenceKey: null, amountCents: 4000 },
    { ...handBack, id: "task-dismissed", status: "DISMISSED", occurrenceKey: "edit-refund-hand-back:mod-0", amountCents: 3000 },
    { ...handBack, id: "task-elsewhere", paymentId: "pay-2", occurrenceKey: "edit-refund-hand-back:mod-9", amountCents: 7000 },
  ];
  function capStore(rows: Row[] = payments, taskRows: Row[] = tasks, waitingCents = 0) {
    return {
      refundRequest: { aggregate: async () => ({ _sum: { requestedAmountCents: waitingCents || null } }) },
      payment: { findUnique: findRow(rows, "Payment") },
      manualRefundTask: {
        // Sums only what `_sum` asks for, as the client does.
        aggregate: vi.fn(async ({ where, _sum }: { where: Row; _sum: { amountCents?: boolean } }) => {
          const matched = taskRows.filter((task) => matchesWhere(task, where));
          if (_sum.amountCents !== true) return { _sum: {} };
          return { _sum: { amountCents: matched.length === 0 ? null : matched.reduce((sum, task) => sum + Number(task.amountCents ?? 0), 0) } };
        }),
      },
    };
  }

  it("an edit review refunded by hand may take the unpromised cash to the cent, and not a cent more", async () => {
    await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 9000)).resolves.toBeUndefined();
    const refused = assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 9001);
    await expect(refused).rejects.toBeInstanceOf(ManualBookingPaymentError);
    await expect(refused).rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE });
  });

  it("MUTATION: ALP-1230 - nor may it take what a refund on hold or an unanswered credit note may have given back, and the refusal names the note", async () => {
    held.leftAloneIfSecondCents = 5000;
    try {
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 4000)).resolves.toBeUndefined();
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 4001)).rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_NOTE_TO_CHECK_MESSAGE });
      // Past what is free without the note too: the hand-backs' words.
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 9001)).rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE });
    } finally {
      held.leftAloneIfSecondCents = 0;
    }
  });

  it("a payment with nothing captured caps it at nothing", async () => {
    const pending = payments.map((row) => (row.id === "pay-1" ? { ...row, status: "PENDING" } : row));
    await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(pending) as never, "pay-1", 1)).rejects.toMatchObject({ status: 400 });
  });

  it("a group mirror's hand-back nets every OTHER open edit or appeal hand-back on the child's payment, never its own or the cancellation's", async () => {
    // Completing the $60 appeal hand-back: $250 less the other open one ($100) leaves $150 for it.
    await expect(assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-appeal", amountCents: 15000 })).resolves.toBeUndefined();
    const refused = assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-appeal", amountCents: 15001 });
    await expect(refused).rejects.toBeInstanceOf(ManualBookingPaymentError);
    await expect(refused).rejects.toMatchObject({ status: 400, message: GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE });
    // Completing the $100 edit hand-back: the other open one is the $60 appeal, so $190 is left for it.
    await expect(assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-edit", amountCents: 19000 })).resolves.toBeUndefined();
    await expect(assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-edit", amountCents: 19001 })).rejects.toMatchObject({ status: 400 });
    // Completing the cancellation's own hand-back: both the edit and the appeal are netted, so $90 is left for it.
    await expect(assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-cancel", amountCents: 9000 })).resolves.toBeUndefined();
    await expect(assertGroupMirrorHandBackWithinUnpromisedCash(capStore() as never, { paymentId: "pay-1", taskId: "task-cancel", amountCents: 9001 })).rejects.toMatchObject({ status: 400 });
  });

  /** ALP-1004: an approved appeal's card refund on pay-1 that Stripe has not made (in flight, or refused): one slice per cents. */
  const OWED_AT = new Date("2026-06-25T00:00:00.000Z");
  function owingByCard(slices: number[], extra: Row = {}, madeRefundIds: Array<string | undefined> = []): Row[] {
    const operation = {
      id: "op-appeal", type: "REFUND_BOOKING_MODIFICATION", status: "PENDING", idempotencyKey: "refund_request_rr-2", paymentTransactionId: null,
      amountCents: slices.reduce((sum, cents) => sum + cents, 0), createdAt: OWED_AT, succeededAt: null,
      allocationPlan: slices.map((amountCents, index) => ({
        paymentTransactionId: "txn-1", amountCents, ...(madeRefundIds[index] ? { madeRefundId: madeRefundIds[index] } : {}),
      })),
    };
    return payments.map((row) => (row.id === "pay-1" ? { ...row, dashboardRefundAnswers: [], recoveryOperations: [operation], ...extra } : row));
  }

  describe("the edit hand-back's cap nets the card refunds still owed (ALP-1004, INV-PAY-117)", () => {
    it("the open hand-backs and the owed card refund together, and the figure without the card part beside it", async () => {
      // $250 refundable, $160 open by hand, $50 owed by card: $40 free, $90 before the card part.
      await expect(editHandBackCashCeiling(capStore(owingByCard([5000])) as never, "pay-1")).resolves.toEqual({ ceilingCents: 4000, withoutCardDebtCents: 9000, refundableCents: 25000, cardRefundOwedCents: 5000, noteToCheckCents: 0 });
      await expect(editHandBackCashCeiling(capStore() as never, "pay-1")).resolves.toEqual({ ceilingCents: 9000, withoutCardDebtCents: 9000, refundableCents: 25000, cardRefundOwedCents: 0, noteToCheckCents: 0 });
    });

    it("never below nothing, however much is owed", async () => {
      await expect(editHandBackCashCeiling(capStore(owingByCard([20000])) as never, "pay-1")).resolves.toEqual({ ceilingCents: 0, withoutCardDebtCents: 9000, refundableCents: 25000, cardRefundOwedCents: 20000, noteToCheckCents: 0 });
    });

    it("nothing with no payment, no such payment or nothing captured, and reads no hand-backs without a payment", async () => {
      const store = capStore();
      await expect(editHandBackCashCeiling(store as never, null)).resolves.toEqual({ ceilingCents: 0, withoutCardDebtCents: 0, refundableCents: 0, cardRefundOwedCents: 0, noteToCheckCents: 0 });
      expect(store.manualRefundTask.aggregate).not.toHaveBeenCalled();
      await expect(editHandBackCashCeiling(capStore() as never, "pay-gone")).resolves.toEqual({ ceilingCents: 0, withoutCardDebtCents: 0, refundableCents: 0, cardRefundOwedCents: 0, noteToCheckCents: 0 });
      const pending = owingByCard([5000], { status: "PENDING" });
      await expect(editHandBackCashCeiling(capStore(pending) as never, "pay-1")).resolves.toEqual({ ceilingCents: 0, withoutCardDebtCents: 0, refundableCents: 0, cardRefundOwedCents: 0, noteToCheckCents: 0 });
    });

    it("a part Stripe made is counted once: in the refunded total, not again as owed", async () => {
      // Of a $50 refund in two slices, the $30 one was made and recorded ($80 refunded now, $220 refundable); $20 owed.
      const made = { stripeRefundId: "re_s0", paymentTransactionId: "txn-1", amountCents: 3000, status: "succeeded", createdAt: OWED_AT, stripeCreatedAt: OWED_AT };
      const partly = owingByCard([3000, 2000], { refundedAmountCents: 8000, refunds: [made] }, ["re_s0"]);
      await expect(editHandBackCashCeiling(capStore(partly) as never, "pay-1")).resolves.toEqual({ ceilingCents: 4000, withoutCardDebtCents: 6000, refundableCents: 22000, cardRefundOwedCents: 2000, noteToCheckCents: 0 });
    });

    it("a by-hand review takes the free cash to the cent, and one cent more names the card refund still owed", async () => {
      // No open hand-back on pay-1: $250 refundable, $50 owed by card, $200 free. Only the card refund lowers the cap.
      const owing = owingByCard([5000]);
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, []) as never, "pay-1", 20000)).resolves.toBeUndefined();
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, []) as never, "pay-1", 20001))
        .rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE });
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, []) as never, "pay-1", 25001))
        .rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE });
      // Nothing owed by card: the hand-backs' words, however far past.
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore() as never, "pay-1", 9001))
        .rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE });
    });

    it("when the open hand-backs and the card refund both lower the cap, the refusal names both, wherever the amount falls", async () => {
      // $250 refundable, a $100 open edit hand-back and $100 owed by card: $50 free, $150 before the card part. A $200
      // review is past even that, but dismissing the hand-back alone would still refuse it, so the card refund is named.
      const owing = owingByCard([10000]);
      const editOnly = tasks.filter((task) => task.id === "task-edit");
      await expect(editHandBackCashCeiling(capStore(owing, editOnly) as never, "pay-1"))
        .resolves.toEqual({ ceilingCents: 5000, withoutCardDebtCents: 15000, refundableCents: 25000, cardRefundOwedCents: 10000, noteToCheckCents: 0 });
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, editOnly) as never, "pay-1", 5000)).resolves.toBeUndefined();
      for (const amountCents of [5001, 15000, 20000]) {
        await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, editOnly) as never, "pay-1", amountCents))
          .rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_AND_HAND_BACKS_MESSAGE });
      }
    });

    it("on a payment the hand-backs already over-promise, a card refund still owed is named too", async () => {
      // $250 refundable, $250 of open hand-backs and $100 owed by card: the cap is 0 before the card part, so the card
      // debt lowers it no further, yet a $200 review must still be told about the card refund as well as the hand-backs.
      const owing = owingByCard([10000]);
      const overPromised = [{ ...handBack, id: "task-edit-all", occurrenceKey: "edit-refund-hand-back:mod-2", amountCents: 25000 }];
      await expect(editHandBackCashCeiling(capStore(owing, overPromised) as never, "pay-1"))
        .resolves.toEqual({ ceilingCents: 0, withoutCardDebtCents: 0, refundableCents: 25000, cardRefundOwedCents: 10000, noteToCheckCents: 0 });
      await expect(assertByHandReviewRefundWithinUnpromisedCash(capStore(owing, overPromised) as never, "pay-1", 20000))
        .rejects.toMatchObject({ status: 400, message: REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_AND_HAND_BACKS_MESSAGE });
    });
  });

  it("the advisory figure reads no hand-backs when nothing is left to refund", async () => {
    for (const payment of [null, { id: "pay-1", status: "SUCCEEDED", amountCents: 30000, refundedAmountCents: 30000 }, { id: "pay-1", status: "PENDING", amountCents: 30000, refundedAmountCents: 0 }]) {
      const store = capStore();
      await expect(refundableCashNetOfOpenHandBacks(store as never, payment as never)).resolves.toBe(0);
      expect(store.manualRefundTask.aggregate).not.toHaveBeenCalled();
    }
    await expect(refundableCashNetOfOpenHandBacks(capStore() as never, payments[1] as never)).resolves.toBe(9000);
  });
});

describe("telling an edit refund hand-back from a cancellation's (INV-PAY-117)", () => {
  it("is the hand-back kind carrying the edit key, and nothing else", () => {
    const key = editRefundHandBackOccurrenceKey("mod-1");
    expect(key.startsWith(EDIT_REFUND_HAND_BACK_KEY_PREFIX)).toBe(true);
    expect(isEditRefundHandBackTask({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: key })).toBe(true);
    expect(isEditRefundHandBackTask({ kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null })).toBe(false);
    expect(isEditRefundHandBackTask({ kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: key })).toBe(false);
    expect(isEditRefundHandBackTask({ kind: "EDIT_FINANCIAL_REVIEW", occurrenceKey: "edit-review:x" })).toBe(false);
  });

  it("the query fragment keeps a cancellation's (no key) and drops an edit's and an appeal's", () => {
    expect(NOT_NON_CANCELLATION_HAND_BACK_WHERE).toEqual({
      OR: [
        { occurrenceKey: null },
        {
          AND: [
            { NOT: { occurrenceKey: { startsWith: EDIT_REFUND_HAND_BACK_KEY_PREFIX } } },
            { NOT: { occurrenceKey: { startsWith: "refund-request-hand-back:" } } },
            { NOT: { occurrenceKey: { startsWith: "card-refund-paid-another-way:" } } },
            { NOT: { occurrenceKey: { startsWith: "bank-refund-void:" } } },
          ],
        },
      ],
    });
  });
});

describe("the member is told the club WILL refund by bank transfer (D-3813-6)", () => {
  it("promises a bank transfer, and keeps the card wording for a card refund", () => {
    expect(bookingModifiedRefundSentence("$60.00", "member", "own")).toBe(
      "The club will refund $60.00 to you by bank transfer.",
    );
    expect(bookingModifiedRefundSentence("$60.00", null, "own")).toBe(
      "A refund of $60.00 has been processed to your original payment method.",
    );
  });
});

describe("the queue payload marks an edit refund hand-back for the card", () => {
  it("true for the edit key, false for a cancellation's hand-back", async () => {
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
      occurrenceKey: "edit-refund-hand-back:mod-1",
      reviewContext: null,
      reason: "r",
      createdAt: new Date("2026-07-01T00:00:00.000Z"),
      // #5355: an open task nobody has set aside ("not now").
      setAsideAt: null,
      setAsideNote: null,
      setAsideBy: null,
      booking: {
        checkIn: new Date("2026-08-01T00:00:00.000Z"),
        checkOut: new Date("2026-08-03T00:00:00.000Z"),
        member: { firstName: "Ann", lastName: "Owner" },
        organisation: null,
        memberId: "ann",
        deletedAt: null,
        organiserSettled: false,
        parentBookingId: null,
        status: "CONFIRMED",
        payment: null,
        importRow: null,
      },
    };
    expect(toOpenManualRefundTaskPayload(row, null).editRefundHandBack).toBe(true);
    // #4516 (owner decision, 18 Nov 2026): a dispute-held edit's hand-back in the queue, by the server's own rule.
    const held = { ...row, paymentId: "payment-1" };
    const lostDispute = { stripeDisputeId: "dp_1", status: "LOST" as const, amountCents: 6000, paymentId: "payment-1" };
    expect(toOpenManualRefundTaskPayload(held, null, { disputes: [lostDispute], paymentTasks: [] }))
      .toMatchObject({ journalHandBackDismissRefusal: null, disputedHandBackLost: true, markPaidRefusal: DISPUTED_HAND_BACK_LOST_NOT_PAYABLE });
    // An older open refund on the same payment takes the loss first: this one stays payable and says why it is not dismissible.
    const older = { ...held, id: "task-0", status: "OPEN", createdAt: new Date("2026-06-01T00:00:00.000Z") };
    expect(toOpenManualRefundTaskPayload(held, null, { disputes: [lostDispute], paymentTasks: [older] }))
      .toMatchObject({ journalHandBackDismissRefusal: DISPUTED_HAND_BACK_LOSS_ON_ANOTHER_REFUND, markPaidRefusal: null, disputeReduction: null });
    // Lost on one charge while another is still open: the row says to wait, and offers no Mark paid.
    expect(toOpenManualRefundTaskPayload(held, null, { disputes: [{ ...lostDispute, amountCents: 1000 }, { ...lostDispute, stripeDisputeId: "dp_2", status: "OPEN" as const }], paymentTasks: [] }))
      .toMatchObject({ journalHandBackDismissRefusal: DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE, markPaidRefusal: DISPUTED_HAND_BACK_WAIT_FOR_OPEN_DISPUTE });
    expect(toOpenManualRefundTaskPayload({ ...row, occurrenceKey: null }, null).editRefundHandBack).toBe(false);
    // #3949: on a joiner the organiser paid for by internet banking, it goes back to the organiser.
    expect(toOpenManualRefundTaskPayload(row, null).paidToGroupOrganiser).toBe(false);
    const groupChild = {
      ...row,
      booking: { ...row.booking, organiserSettled: true, parentBookingId: "organiser", payment: { id: "p", status: "SUCCEEDED", amountCents: 6000, refundedAmountCents: 0, source: "INTERNET_BANKING" } },
    };
    expect(toOpenManualRefundTaskPayload(groupChild, null).paidToGroupOrganiser).toBe(true);
    expect(toOpenManualRefundTaskPayload({ ...groupChild, occurrenceKey: "refund-request-hand-back:r1" }, null).paidToGroupOrganiser).toBe(true);
    // Owner decision, 22 Oct 2026: the joiner's own cancellation's hand-back (keyless) goes to the organiser too.
    expect(toOpenManualRefundTaskPayload({ ...groupChild, occurrenceKey: null }, null).paidToGroupOrganiser).toBe(true);
    expect(toOpenManualRefundTaskPayload({ ...groupChild, occurrenceKey: "group-organiser-hand-back:s1" }, null).paidToGroupOrganiser).toBe(false);
  });
});
