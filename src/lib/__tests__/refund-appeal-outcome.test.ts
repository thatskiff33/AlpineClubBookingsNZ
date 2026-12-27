// #4117 (`INV-PAY-128`): what an approved refund appeal has still to give back,
// as the refund-requests screen reads it - so "Refunded" is what went back.
import { describe, expect, it, vi } from "vitest";

import { readApprovedAppealOutcomes, readDeclinedAppealCents } from "@/lib/refund-appeal-outcome";
import { approvedAppealRefundedCents, declinedAppealRefundLine, memberAppealRefundedCents, refundAppealOutstandingLines } from "@/lib/refund-request-card-refund-copy";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";

const AT = new Date("2026-06-20T00:00:05.000Z");
const MADE_AT = new Date("2026-06-20T00:00:01.000Z");

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "PENDING",
    attempts: 0,
    nextRetryAt: AT,
    idempotencyKey: "refund_request_refund_rq-1",
    amountCents: 2_500,
    allocationPlan: [
      { paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: "re_made" },
      { paymentTransactionId: "txn-old", amountCents: 1_000, stripeKeySuffix: "refused1" },
    ],
    paymentTransactionId: null,
    createdAt: AT,
    succeededAt: null,
    ...overrides,
  };
}

function db({
  operations = [operation()],
  refundedAmountCents = 1_500,
  audits = [] as Array<{ entityId: string; metadata: unknown }>,
  tasks = [] as Array<{ occurrenceKey: string; status?: string; dismissalOutcome?: string | null; amountCents: number | null; raisedAmountCents?: number | null }>,
  refunds = [
    { stripeRefundId: "re_made", paymentTransactionId: "txn-new", amountCents: 1_500, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT },
  ] as Array<Record<string, unknown>>,
  answers = [] as Array<{ id: string; paymentRecoveryOperationId: string }>,
} = {}) {
  return {
    payment: {
      findMany: vi.fn(async () => [
        {
          id: "p-1",
          status: "PARTIALLY_REFUNDED",
          amountCents: 10_000,
          refundedAmountCents,
          dashboardRefundAnswers: [],
          recoveryOperations: operations,
          refunds,
        },
      ]),
    },
    auditLog: { findMany: vi.fn(async () => audits) },
    manualRefundTask: { findMany: vi.fn(async () => tasks.map((task) => ({ status: "OPEN", ...task }))) },
    cardRefundDashboardAnswer: { findMany: vi.fn(async () => answers) },
  };
}

const approved = { id: "rq-1", status: "APPROVED", booking: { payment: { id: "p-1" } } };

async function outcomeOf(store: ReturnType<typeof db>) {
  return (await readApprovedAppealOutcomes(store as never, [approved])).get("rq-1");
}

describe("an approved appeal's card refund, read from its recovery row", () => {
  it("retrying: the made slice is filled by its own refund; only the refused part is owed", async () => {
    expect(await outcomeOf(db())).toMatchObject({ cardRefundState: "retrying", cardRefundOwedCents: 1_000, handBackOwedCents: 0 });
  });

  it("dead (retries spent): still owed, not queued for retry", async () => {
    expect(await outcomeOf(db({ operations: [operation({ status: "FAILED", attempts: 5, nextRetryAt: null })] }))).toMatchObject({
      cardRefundState: "dead",
      cardRefundOwedCents: 1_000,
    });
  });

  it("capped per payment, as Refunds owed is: never more than the payment still holds", async () => {
    expect(await outcomeOf(db({ refundedAmountCents: 9_600 }))).toMatchObject({ cardRefundState: "retrying", cardRefundOwedCents: 400 });
  });

  it("closed: made, nothing owed", async () => {
    expect(await outcomeOf(db({ operations: [operation({ status: "SUCCEEDED", succeededAt: new Date("2026-06-21T00:00:00.000Z") })] }))).toMatchObject({
      cardRefundState: "made",
      cardRefundOwedCents: 0,
    });
  });
});

describe("#4120: an appeal's card refund closed as paid another way (card-refund-paid-another-way.ts)", () => {
  // The close moves the row to SUCCEEDED and writes a COMPLETED task for what was paid back,
  // `raisedAmountCents` keeping what was still owed when it closed.
  const closed = operation({ status: "SUCCEEDED", succeededAt: new Date("2026-06-21T00:00:00.000Z") });
  const close = (op: string, paid: number, owed: number, xeroRefundNote: "now" | "none" = "now") => ({
    occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(op, { xeroRefundNote }),
    status: "COMPLETED",
    amountCents: paid,
    raisedAmountCents: owed,
  });

  it("closed in full: nothing unpaid, the whole approved amount refunded", async () => {
    const outcome = await outcomeOf(db({ operations: [closed], tasks: [close("op-1", 1_000, 1_000)] }));
    expect(outcome).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0, cardRefundClosedUnpaidCents: 0 });
    expect(approvedAppealRefundedCents(2_500, outcome ?? {})).toBe(2_500);
  });

  it("closed in part: the part not paid back is not refunded, and the screen says so", async () => {
    const store = db({ operations: [closed], tasks: [close("op-1", 600, 1_000, "none"), close("op-other", 0, 900)] });
    const outcome = await outcomeOf(store);
    expect(outcome).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0, cardRefundClosedUnpaidCents: 400 });
    expect(approvedAppealRefundedCents(2_500, outcome ?? {})).toBe(2_100);
    expect(refundAppealOutstandingLines(outcome ?? {}, (cents) => `$${cents / 100}`)).toEqual(["$4 of the card refund was closed without being paid back."]);
    expect(store.manualRefundTask.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: "COMPLETED", occurrenceKey: { in: expect.arrayContaining([close("op-1", 0, 0).occurrenceKey]) } }) }),
    );
  });

  it("paid twice: a card refund Stripe made before the part close and recorded after it went back too, so it is not unpaid", async () => {
    // Two refused slices, $6 and $4, dead and closed with $2 paid back: $8 unpaid. Stripe's lost
    // refund of the $4 slice - made before the close, recorded after it - then arrives.
    const twoSlices = operation({
      status: "SUCCEEDED",
      succeededAt: new Date("2026-06-21T00:00:00.000Z"),
      amountCents: 1_000,
      allocationPlan: [
        { paymentTransactionId: "txn-a", amountCents: 600, stripeKeySuffix: "refused1" },
        { paymentTransactionId: "txn-b", amountCents: 400, stripeKeySuffix: "refused1" },
      ],
    });
    const late = (paymentTransactionId: string, amountCents: number) => ({
      stripeRefundId: `re_late_${paymentTransactionId}`,
      paymentTransactionId,
      amountCents,
      status: "succeeded",
      createdAt: new Date("2026-06-22T00:00:00.000Z"),
      stripeCreatedAt: new Date("2026-06-20T00:00:06.000Z"),
    });
    const read = (refunds: Array<Record<string, unknown>>) => outcomeOf(db({ operations: [twoSlices], tasks: [close("op-1", 200, 1_000)], refunds }));
    expect(await read([])).toMatchObject({ cardRefundClosedUnpaidCents: 800 });
    expect(await read([late("txn-b", 400)])).toMatchObject({ cardRefundClosedUnpaidCents: 400 });
    // Never below nothing: Stripe sent both slices, more than the close left unpaid.
    expect(await read([late("txn-a", 600), late("txn-b", 400)])).toMatchObject({ cardRefundClosedUnpaidCents: 0 });
  });

  it("a row still owed is never read as closed", async () => {
    const outcome = await outcomeOf(db({ tasks: [close("op-1", 600, 1_000)] }));
    expect(outcome).toMatchObject({ cardRefundState: "retrying", cardRefundClosedUnpaidCents: 0 });
  });
});

describe("#4120: an appeal refunded to the group organiser's card (#3956)", () => {
  // Its debt hangs on the joiner's own payment under the appeal's own key, its
  // plan naming the key rather than a transaction (`organiserChildRefundAllocationPlan`).
  const debt = (status: string) =>
    operation({
      idempotencyKey: "organiser_card_appeal_refund_rq-1",
      amountCents: 4_000,
      status,
      allocationPlan: [{ paymentTransactionId: "organiser_card_appeal_refund_rq-1", amountCents: 4_000 }],
    });

  it("still to be made: the whole debt is owed, so the screen and the census never read it as refunded", async () => {
    const outcome = await outcomeOf(db({ operations: [debt("PENDING")], refundedAmountCents: 5_000, refunds: [] }));
    expect(outcome).toMatchObject({ cardRefundState: "retrying", cardRefundOwedCents: 4_000 });
    expect(approvedAppealRefundedCents(4_000, outcome ?? {})).toBe(0);
  });

  it("made (the debt closed): nothing owed, all of it refunded", async () => {
    const outcome = await outcomeOf(db({ operations: [debt("SUCCEEDED")], refundedAmountCents: 5_000, refunds: [] }));
    expect(outcome).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0 });
    expect(approvedAppealRefundedCents(4_000, outcome ?? {})).toBe(4_000);
  });
});

describe("an approved appeal with no recovery row", () => {
  // The approval's audit: one slice made, one refused, one unanswered (it may
  // have been made at Stripe), attempted a moment before the made refund.
  const ATTEMPTED_AT = "2026-06-20T00:00:00.000Z";
  const unqueuedAudit = {
    entityId: "rq-1",
    metadata: {
      cardRefundOwedCents: 2_000,
      cardRefundQueued: false,
      cardRefundRefusedCents: 1_000,
      cardRefundUnansweredCents: 1_000,
      cardRefundUnqueued: {
        attemptedAt: ATTEMPTED_AT,
        plan: [
          { paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: "re_made" },
          { paymentTransactionId: "txn-old", amountCents: 1_000, stripeKeySuffix: "refused1" },
          { paymentTransactionId: "txn-mid", amountCents: 1_000 },
        ],
      },
    },
  };

  it("not queued: the audit row's plan is read as an operation, split into refused and unanswered", async () => {
    expect(await outcomeOf(db({ operations: [], audits: [unqueuedAudit] }))).toEqual({
      cardRefundState: "not_queued",
      cardRefundOwedCents: 2_000,
      cardRefundRefusedCents: 1_000,
      cardRefundUnansweredCents: 1_000,
      handBackOwedCents: 0,
      handBackDismissedCents: 0,
      handBackDeclinedCents: 0,
      cardRefundClosedUnpaidCents: 0,
    });
  });

  it("a refund recorded later on an unanswered slice - Stripe had made it - clears that part", async () => {
    const webhookRecorded = {
      stripeRefundId: "re_mid",
      paymentTransactionId: "txn-mid",
      amountCents: 1_000,
      status: "succeeded",
      createdAt: new Date("2026-06-20T01:00:00.000Z"),
      stripeCreatedAt: new Date("2026-06-20T00:00:02.000Z"),
    };
    const store = db({
      operations: [],
      audits: [unqueuedAudit],
      refunds: [
        { stripeRefundId: "re_made", paymentTransactionId: "txn-new", amountCents: 1_500, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT },
        webhookRecorded,
      ],
      refundedAmountCents: 2_500,
    });
    expect(await outcomeOf(store)).toMatchObject({ cardRefundState: "not_queued", cardRefundOwedCents: 1_000, cardRefundRefusedCents: 1_000, cardRefundUnansweredCents: 0 });
  });

  it("capped per payment: never more than the payment still holds", async () => {
    expect(await outcomeOf(db({ operations: [], audits: [unqueuedAudit], refundedAmountCents: 9_400 }))).toMatchObject({ cardRefundOwedCents: 600 });
  });

  it("an audit row that queued its retry, or carries no plan, is read as nothing owed", async () => {
    for (const metadata of [{ cardRefundOwedCents: 2_500, cardRefundQueued: true }, { cardRefundOwedCents: 2_500, cardRefundQueued: false }]) {
      expect(await outcomeOf(db({ operations: [], audits: [{ entityId: "rq-1", metadata }] }))).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0 });
    }
  });
});

describe("#5535: a dashboard refund's match undone after the appeal's card refund closed", () => {
  // A $25 appeal closed on two refunds; the officer undid the $10 dashboard refund's match, so a row of its own owes it.
  const closedRow = operation({
    status: "SUCCEEDED",
    succeededAt: new Date("2026-06-21T00:00:00.000Z"),
    allocationPlan: [
      { paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: "re_made" },
      { paymentTransactionId: "txn-old", amountCents: 1_000, owedAgain: true },
    ],
  });
  const owedAgain = (answerId: string, over: Record<string, unknown> = {}) =>
    operation({
      id: `op-${answerId}`,
      attempts: 5,
      nextRetryAt: null,
      idempotencyKey: `card_refund_still_owed_answer-${answerId}`,
      amountCents: 1_000,
      allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 1_000, undoneRefundId: "re_dash" }],
      ...over,
    });
  const answers = [{ id: "ans1", paymentRecoveryOperationId: "op-1" }];

  it("MUTATION: the appeal reads that part as still owed, not refunded in full", async () => {
    const outcome = await outcomeOf(db({ operations: [closedRow, owedAgain("ans1")], answers }));
    expect(outcome).toMatchObject({ cardRefundState: "dead", cardRefundOwedCents: 1_000, cardRefundClosedUnpaidCents: 0 });
    expect(approvedAppealRefundedCents(2_500, outcome ?? {})).toBe(1_500);
  });

  it("MUTATION: follows a match on the new row undone in its turn", async () => {
    const first = owedAgain("ans1", { status: "SUCCEEDED", succeededAt: AT, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 1_000, owedAgain: true }] });
    const store = db({ operations: [closedRow, first, owedAgain("ans2")], answers: [...answers, { id: "ans2", paymentRecoveryOperationId: "op-ans1" }] });
    expect(await outcomeOf(store)).toMatchObject({ cardRefundState: "dead", cardRefundOwedCents: 1_000 });
  });

  it("MUTATION: closed as paid another way in part, a rest left still owed is owed on its own row", async () => {
    const paid = owedAgain("ans1", { status: "SUCCEEDED", succeededAt: new Date("2026-06-22T00:00:00.000Z") });
    const rest = operation({ id: "op-rest", attempts: 5, nextRetryAt: null, idempotencyKey: "card_refund_still_owed_taskclose1", amountCents: 700, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 700 }] });
    // #4516: the record of a close that leaves the rest owed closes exactly what it paid.
    const tasks = [{ id: "taskclose1", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-ans1", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 300, raisedAmountCents: 300 }];
    const outcome = await outcomeOf(db({ operations: [closedRow, paid, rest], answers, tasks }));
    expect(outcome).toMatchObject({ cardRefundState: "dead", cardRefundOwedCents: 700, cardRefundClosedUnpaidCents: 0 });
    expect(approvedAppealRefundedCents(2_500, outcome ?? {})).toBe(1_800);
  });

  it("closed as paid another way in part, a rest the club keeps counts once", async () => {
    const paid = owedAgain("ans1", { status: "SUCCEEDED", succeededAt: new Date("2026-06-22T00:00:00.000Z") });
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-ans1", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 300, raisedAmountCents: 1_000 }];
    expect(await outcomeOf(db({ operations: [closedRow, paid], answers, tasks }))).toMatchObject({ cardRefundOwedCents: 0, cardRefundClosedUnpaidCents: 700 });
  });

  it("MUTATION: where both rows were closed as paid another way in part, both unpaid rests count", async () => {
    const paid = owedAgain("ans1", { status: "SUCCEEDED", succeededAt: new Date("2026-06-22T00:00:00.000Z") });
    const close = (id: string, amountCents: number, raisedAmountCents: number) =>
      ({ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents, raisedAmountCents });
    const outcome = await outcomeOf(db({ operations: [closedRow, paid], answers, tasks: [close("op-1", 1_300, 1_500), close("op-ans1", 600, 1_000)] }));
    expect(outcome).toMatchObject({ cardRefundOwedCents: 0, cardRefundClosedUnpaidCents: 600 });
  });

  it("another card refund's undone match is not this appeal's, and nothing more is read where no debt is owed again", async () => {
    expect(await outcomeOf(db({ operations: [closedRow, owedAgain("ans1")], answers: [{ id: "ans1", paymentRecoveryOperationId: "op-other" }] }))).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0 });
    const store = db();
    await outcomeOf(store);
    expect(store.cardRefundDashboardAnswer.findMany).not.toHaveBeenCalled();
  });
});

describe("two appeals on one payment share its cap (#4117)", () => {
  it("together they never read more than the payment can still give back", async () => {
    const second = operation({ id: "op-2", idempotencyKey: "refund_request_refund_rq-2", allocationPlan: [{ paymentTransactionId: "txn-two", amountCents: 1_000 }], amountCents: 1_000 });
    const store = db({ operations: [operation(), second], refundedAmountCents: 9_000 });
    const outcomes = await readApprovedAppealOutcomes(store as never, [approved, { id: "rq-2", status: "APPROVED", booking: { payment: { id: "p-1" } } }]);
    const total = (outcomes.get("rq-1")?.cardRefundOwedCents ?? 0) + (outcomes.get("rq-2")?.cardRefundOwedCents ?? 0);
    // $10.00 left on the payment, though the two rows owe $20.00 between them.
    expect(total).toBe(1_000);
    expect(outcomes.get("rq-1")?.cardRefundOwedCents).toBe(1_000);
    expect(outcomes.get("rq-2")?.cardRefundOwedCents).toBe(0);
  });
});

describe("the bank-transfer part", () => {
  it("this request's own OPEN hand-back task is still owed, and a DISMISSED one never went back; another request's is not read", async () => {
    const store = db({
      operations: [],
      tasks: [
        { occurrenceKey: "refund-request-hand-back:rq-1", amountCents: 3_000 },
        { occurrenceKey: "refund-request-hand-back:rq-1", status: "DISMISSED", amountCents: 700 },
        { occurrenceKey: "refund-request-hand-back:rq-2", amountCents: 9_000 },
      ],
    });
    expect(await outcomeOf(store)).toMatchObject({
      cardRefundState: "made", handBackOwedCents: 3_000, handBackDismissedCents: 700,
      handBackDeclinedCents: 0, // No recorded reason: dismissed before the app recorded declines.
    });
    expect(store.manualRefundTask.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { occurrenceKey: { in: ["refund-request-hand-back:rq-1"] }, status: { in: ["OPEN", "DISMISSED"] } } }),
    );
  });

  // #5740: "Refunded" is unchanged by how the task was dismissed; only the words differ. MUTATION: counting every
  // dismissed task as declined, or leaving the declined part in the older line too, fails here.
  it("#5740: the part the member declined is named on its own, inside what was dismissed", async () => {
    const outcome = await outcomeOf(db({
      operations: [],
      tasks: [
        { occurrenceKey: "refund-request-hand-back:rq-1", status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS", amountCents: 8_000 },
        { occurrenceKey: "refund-request-hand-back:rq-1", status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", amountCents: 700 },
      ],
    }));
    expect(outcome).toMatchObject({ handBackOwedCents: 0, handBackDismissedCents: 8_700, handBackDeclinedCents: 8_000 });
    expect(approvedAppealRefundedCents(20_000, outcome ?? {})).toBe(11_300);
    expect(refundAppealOutstandingLines(outcome ?? {}, (cents) => `$${cents / 100}`)).toEqual([
      "$80 was declined by the person it was owed to, so its bank transfer was not sent.",
      "$7 was not refunded: its bank-transfer task was dismissed.",
    ]);
  });
});

describe("#5740: what the member's own screens read of a declined appeal", () => {
  const TASK = { occurrenceKey: "refund-request-hand-back:rq-1", status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS", amountCents: 8_000 };

  it("reads only declined tasks, by each approved request, and nothing when none is approved", async () => {
    const store = db({ tasks: [TASK] });
    expect(await readDeclinedAppealCents(store as never, [approved, { id: "rq-2", status: "REJECTED" }])).toEqual(new Map([["rq-1", 8_000]]));
    expect(store.manualRefundTask.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { occurrenceKey: { in: ["refund-request-hand-back:rq-1"] }, status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" },
    }));
    const none = db();
    expect((await readDeclinedAppealCents(none as never, [{ id: "rq-1", status: "PENDING" }])).size).toBe(0);
    expect(none.manualRefundTask.findMany).not.toHaveBeenCalled();
  });

  it("Refunded is what was approved less what was declined, with a line that never says who", () => {
    const amount = (cents: number) => `$${cents / 100}`;
    expect(memberAppealRefundedCents(20_000, 8_000)).toBe(12_000);
    expect(memberAppealRefundedCents(8_000, 8_000)).toBe(0);
    expect(memberAppealRefundedCents(8_000, undefined)).toBe(8_000);
    expect(declinedAppealRefundLine(8_000, amount)).toBe("$80 was not refunded because the person it was owed to declined it.");
    expect(declinedAppealRefundLine(0, amount)).toBeNull();
    expect(declinedAppealRefundLine(undefined, amount)).toBeNull();
  });
});

it("reads nothing for a page with no approved appeal", async () => {
  const store = db();
  expect((await readApprovedAppealOutcomes(store as never, [{ ...approved, status: "PENDING" }])).size).toBe(0);
  expect(store.payment.findMany).not.toHaveBeenCalled();
});

describe("#4120: what an approved appeal has refunded, from its outcome (the screen's \"Refunded\" and the ledger census's `REFUND_APPEAL_PAID`)", () => {
  it("is the approved amount less every part not gone back: card owed, hand-back open, hand-back dismissed", () => {
    expect(approvedAppealRefundedCents(10_000, {})).toBe(10_000);
    expect(approvedAppealRefundedCents(10_000, { cardRefundOwedCents: 1_000 })).toBe(9_000);
    expect(approvedAppealRefundedCents(10_000, { handBackOwedCents: 3_000 })).toBe(7_000);
    expect(approvedAppealRefundedCents(10_000, { handBackDismissedCents: 700 })).toBe(9_300);
    expect(approvedAppealRefundedCents(10_000, { cardRefundOwedCents: 1_000, handBackOwedCents: 3_000, handBackDismissedCents: 700 })).toBe(5_300);
  });

  it("never reads below zero, nor above the approved amount", () => {
    expect(approvedAppealRefundedCents(1_000, { handBackOwedCents: 3_000 })).toBe(0);
    expect(approvedAppealRefundedCents(1_000, { cardRefundOwedCents: -500 })).toBe(1_000);
  });

  it("an outcome read from the rows: a dead card part and an open hand-back are both still owed", async () => {
    const store = db({ operations: [operation({ status: "FAILED", attempts: 5, nextRetryAt: null })], tasks: [{ occurrenceKey: "refund-request-hand-back:rq-1", amountCents: 3_000 }] });
    expect(approvedAppealRefundedCents(10_000, (await outcomeOf(store))!)).toBe(6_000);
  });
});
