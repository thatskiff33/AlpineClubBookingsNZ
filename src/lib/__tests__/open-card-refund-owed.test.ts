// #3372 / #3924 money review (round 3): which recorded refund belongs to which
// card refund operation. Each scenario is the reviewer's, asserted in cents.
import { describe, expect, it } from "vitest";

import { compareCardRefundOperations, compareRecordedCardRefunds } from "@/lib/card-refund-tie-order";
import {
  attributeRecordedRefunds,
  cardRefundSentAfterPaidAnotherWay,
  cardRefundSliceFilledBy,
  cardRefundSlicesByOperation,
  parseRefundAllocationPlan,
  isOwedCardRefundOperation,
  openCardRefundOwedByOperation,
  openCardRefundOwedCents,
  type CardRefundOperationRow,
  type CardRefundOwedPaymentRow,
  type RecordedCardRefundRow,
} from "@/lib/open-card-refund-owed";
import { buildCardRefundFailedLaterRecoveryKey, buildCardRefundStillOwedRecoveryKey } from "@/lib/payment-recovery-keys";
import { openCardRefundOwedByTransaction, openPlanlessCardRefundUnsentCents } from "@/lib/open-card-refund-owed-by-charge";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));

function operation(overrides: Partial<CardRefundOperationRow>): CardRefundOperationRow {
  return {
    id: "op",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "FAILED",
    idempotencyKey: "refund_request_refund_rr1",
    amountCents: 0,
    allocationPlan: null,
    paymentTransactionId: null,
    createdAt: at(10),
    succeededAt: null,
    ...overrides,
  };
}

let refundSeq = 0;
function refund(overrides: Partial<RecordedCardRefundRow>): RecordedCardRefundRow {
  return { stripeRefundId: `re-${(refundSeq += 1)}`, paymentTransactionId: "txn-a", amountCents: 0, status: "succeeded", createdAt: at(20), ...overrides };
}

function payment(
  recoveryOperations: CardRefundOperationRow[],
  refunds: RecordedCardRefundRow[],
  money: { amountCents?: number; refundedAmountCents?: number } = {},
): CardRefundOwedPaymentRow {
  return {
    status: "PARTIALLY_REFUNDED",
    amountCents: money.amountCents ?? 30_000,
    refundedAmountCents: money.refundedAmountCents ?? 0,
    dashboardRefundAnswers: [],
    recoveryOperations,
    refunds,
  };
}

describe("openCardRefundOwedCents attributes each recorded refund to the operation that sent it", () => {
  it("F1: a refund request's partial send owes only the unsent slice", () => {
    // $300.00 over two charges; plan a:$200.00 + b:$50.00. Slice a went inline
    // BEFORE the operation existed, b failed. The route now enqueues only b.
    const owed = openCardRefundOwedCents(
      payment(
        [operation({ amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-b", amountCents: 5_000 }] })],
        [refund({ paymentTransactionId: "txn-a", amountCents: 20_000, createdAt: at(5) })],
        { refundedAmountCents: 20_000 },
      ),
    );
    expect(owed).toBe(5_000);
  });

  it("F1: had the whole plan been enqueued, the slice sent before it would read as owed", () => {
    // Documents why the route enqueues the remainder: an operation's slices are
    // unsent when it is raised, so a row older than it is never its own.
    const owed = openCardRefundOwedCents(
      payment(
        [
          operation({
            amountCents: 25_000,
            allocationPlan: [
              { paymentTransactionId: "txn-a", amountCents: 20_000 },
              { paymentTransactionId: "txn-b", amountCents: 5_000 },
            ],
          }),
        ],
        [refund({ paymentTransactionId: "txn-a", amountCents: 20_000, createdAt: at(5) })],
        { refundedAmountCents: 20_000 },
      ),
    );
    expect(owed).toBe(10_000);
  });

  it("nets a slice the operation itself sent after it was raised", () => {
    const owed = openCardRefundOwedCents(
      payment(
        [
          operation({
            amountCents: 25_000,
            allocationPlan: [
              { paymentTransactionId: "txn-a", amountCents: 20_000 },
              { paymentTransactionId: "txn-b", amountCents: 5_000 },
            ],
          }),
        ],
        [refund({ paymentTransactionId: "txn-a", amountCents: 20_000, createdAt: at(11) })],
        { refundedAmountCents: 20_000 },
      ),
    );
    expect(owed).toBe(5_000);
  });

  it("F2: a later unrelated refund of a different amount on the same charge nets nothing", () => {
    // A dead $50.00 operation, then an unrelated $30.00 refund on its charge:
    // still $50.00 owed, never $20.00.
    const owed = openCardRefundOwedCents(
      payment(
        [operation({ amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] })],
        [refund({ amountCents: 3_000, createdAt: at(30) })],
        { refundedAmountCents: 3_000 },
      ),
    );
    expect(owed).toBe(5_000);
  });

  it("F2: a later operation's own refund is that operation's, even of the same amount", () => {
    // A dead $50.00 operation, then a SECOND $50.00 refund on the same charge
    // that succeeded and closed. Its row goes to the operation raised most
    // recently before it, so the dead one still owes $50.00.
    const owed = openCardRefundOwedByOperation(
      payment(
        [
          operation({ id: "dead", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] }),
          operation({
            id: "later",
            status: "SUCCEEDED",
            amountCents: 5_000,
            allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
            createdAt: at(40),
          }),
        ],
        [refund({ amountCents: 5_000, createdAt: at(41) })],
        { refundedAmountCents: 5_000 },
      ),
    );
    expect(owed).toEqual(new Map([["dead", 5_000]]));
  });

  it("F2: once the dead operation's retry sends its slice too, neither owes", () => {
    const owed = openCardRefundOwedCents(
      payment(
        [
          operation({ id: "dead", status: "PENDING", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] }),
          operation({
            id: "later",
            status: "SUCCEEDED",
            amountCents: 5_000,
            allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
            createdAt: at(40),
          }),
        ],
        [refund({ amountCents: 5_000, createdAt: at(41) }), refund({ amountCents: 5_000, createdAt: at(50) })],
        { refundedAmountCents: 10_000 },
      ),
    );
    expect(owed).toBe(0);
  });

  it("takes a dashboard refund of exactly the unsent slice as that slice", () => {
    // The treasurer refunds the dead $50.00 in the Stripe dashboard; the webhook
    // records it. That is the slice's money gone back.
    const owed = openCardRefundOwedCents(
      payment(
        [operation({ amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] })],
        [refund({ amountCents: 5_000, createdAt: at(60) })],
        { refundedAmountCents: 5_000 },
      ),
    );
    expect(owed).toBe(0);
  });

  it("a refund Stripe later failed fills nothing", () => {
    const owed = openCardRefundOwedCents(
      payment(
        [operation({ amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] })],
        [refund({ amountCents: 5_000, status: "failed", createdAt: at(20) })],
      ),
    );
    expect(owed).toBe(5_000);
  });

  it("a superseded intent's refund absorbs any refund on its own transaction after it was raised", () => {
    // The worker sends whatever that transaction still holds, so a part refund
    // made meanwhile is progress on it.
    const owed = openCardRefundOwedCents(
      payment(
        [operation({ type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "superseded", amountCents: 8_000, paymentTransactionId: "txn-a" })],
        [refund({ amountCents: 3_000, createdAt: at(20) }), refund({ amountCents: 1_000, createdAt: at(5) })],
        { refundedAmountCents: 4_000 },
      ),
    );
    expect(owed).toBe(5_000);
  });

  it("a ledger refund with no plan yet owes its amount, capped at what the payment holds", () => {
    const owed = openCardRefundOwedCents(
      payment([operation({ amountCents: 40_000 })], [], { amountCents: 30_000, refundedAmountCents: 5_000 }),
    );
    expect(owed).toBe(25_000);
  });

  it("F3: a group organiser-cancel settlement's refund is not owed against its anchor payment", () => {
    const groupRow = operation({ idempotencyKey: "group_settlement_refund_recovery_settle1", amountCents: 9_000 });
    expect(isOwedCardRefundOperation(groupRow)).toBe(false);
    expect(openCardRefundOwedCents(payment([groupRow], []))).toBe(0);
    expect(isOwedCardRefundOperation(operation({ idempotencyKey: "booking_cancel_refund_recovery_b1" }))).toBe(true);
  });

  it("a closed operation owes nothing", () => {
    const owed = openCardRefundOwedCents(
      payment([operation({ status: "SUCCEEDED", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }] })], []),
    );
    expect(owed).toBe(0);
  });

  describe("#3924 round 4, M4: a closed operation takes no refund recorded after its close", () => {
    // The lens's scenario: payment $500; op1 open [txnA $50, txnB $30]; op2,
    // newer, closed as paid another way [txnA $50]; op1 then sends txnA $50.
    const op1 = operation({
      id: "op1",
      amountCents: 8_000,
      allocationPlan: [
        { paymentTransactionId: "txn-a", amountCents: 5_000 },
        { paymentTransactionId: "txn-b", amountCents: 3_000 },
      ],
      createdAt: at(10),
    });
    const op2Closed = operation({
      id: "op2",
      status: "SUCCEEDED",
      amountCents: 5_000,
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
      createdAt: at(20),
      succeededAt: at(30),
    });

    it("op1's own later refund is op1's: it owes $30, not $80", () => {
      const owed = openCardRefundOwedByOperation(
        payment([op1, op2Closed], [refund({ paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(40) })], {
          amountCents: 50_000,
          refundedAmountCents: 10_000,
        }),
      );
      expect(Object.fromEntries(owed)).toEqual({ op1: 3_000 });
    });

    it("a refund recorded inside the closed operation's window is still its own", () => {
      const owed = openCardRefundOwedByOperation(
        payment([op1, op2Closed], [refund({ paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(25) })], {
          amountCents: 50_000,
          refundedAmountCents: 5_000,
        }),
      );
      expect(Object.fromEntries(owed)).toEqual({ op1: 8_000 });
    });

    it("a refund recorded exactly at the close is the closed operation's (at or before)", () => {
      const owed = openCardRefundOwedByOperation(
        payment([op1, op2Closed], [refund({ paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(30) })], {
          amountCents: 50_000,
          refundedAmountCents: 5_000,
        }),
      );
      expect(Object.fromEntries(owed)).toEqual({ op1: 8_000 });
    });

    it("a row closed before its close time was written keeps no bound, as before", () => {
      const owed = openCardRefundOwedByOperation(
        payment(
          [op1, { ...op2Closed, succeededAt: null }],
          [refund({ paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(40) })],
          { amountCents: 50_000, refundedAmountCents: 5_000 },
        ),
      );
      expect(Object.fromEntries(owed)).toEqual({ op1: 8_000 });
    });
    it("MUTATION: round 5, concurrency F2: a refund Stripe made BEFORE the close and the app recorded after it is the closed operation's, not op1's", () => {
      // op2's own request timed out at minute 25 - Stripe made the refund, the
      // answer was lost - the treasurer closed op2 as paid another way at 30,
      // and the charge.refunded sync recorded the refund at 40.
      const late = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(25), createdAt: at(40) });
      const owing = payment([op1, op2Closed], [late], { amountCents: 50_000, refundedAmountCents: 10_000 });

      expect(Object.fromEntries(openCardRefundOwedByOperation(owing))).toEqual({ op1: 8_000 });
      // The member has op2's money twice: by card, and by the close's bank transfer.
      expect(Object.fromEntries(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op2"])))).toEqual({ op2: 5_000 });
    });

    it("round 5: op1's own refund, made by Stripe after the close, is still op1's and pays no one twice", () => {
      const own = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(40), createdAt: at(40) });
      const owing = payment([op1, op2Closed], [own], { amountCents: 50_000, refundedAmountCents: 10_000 });

      expect(Object.fromEntries(openCardRefundOwedByOperation(owing))).toEqual({ op1: 3_000 });
      expect(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op2"])).size).toBe(0);
    });

    it("round 5: a refund inside the closed operation's window, recorded before its close, is not a double payment", () => {
      const inside = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(25), createdAt: at(26) });
      const owing = payment([op1, op2Closed], [inside], { amountCents: 50_000, refundedAmountCents: 5_000 });
      expect(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op2"])).size).toBe(0);
    });

    // #3924 round 7 (money M3): one clock at both ends of the window.
    it("MUTATION: round 7: a refund Stripe made BEFORE an operation was raised, recorded after it, is never that operation's", () => {
      // A dashboard refund Stripe made at minute 15, before op2 was raised at
      // 20, that the sync recorded at 25 - inside op2's window by the app's clock.
      const dashboard = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(15), createdAt: at(25) });
      const owing = payment([op1, op2Closed], [dashboard], { amountCents: 50_000, refundedAmountCents: 10_000 });
      // It is op1's slice, the only operation raised before Stripe made it.
      expect(Object.fromEntries(openCardRefundOwedByOperation(owing))).toEqual({ op1: 3_000 });
      expect(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op2"])).size).toBe(0);
    });

    it("round 7: the raise is floored to its second, so a refund Stripe dates in that same second is still the operation's", () => {
      const raisedMidSecond = { ...op2Closed, createdAt: new Date(at(20).getTime() + 700) };
      const sameSecond = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(20), createdAt: at(21) });
      const owing = payment([op1, raisedMidSecond], [sameSecond], { amountCents: 50_000, refundedAmountCents: 5_000 });
      expect(Object.fromEntries(openCardRefundOwedByOperation(owing))).toEqual({ op1: 8_000 });
    });

    it("round 5: asked only of the closes named, and only once every operation is closed too", () => {
      const op1Closed = { ...op1, status: "SUCCEEDED", succeededAt: at(35) };
      const late = refund({ paymentTransactionId: "txn-a", amountCents: 5_000, stripeCreatedAt: at(25), createdAt: at(40) });
      const owing = payment([op1Closed, op2Closed], [late], { amountCents: 50_000, refundedAmountCents: 10_000 });
      expect(Object.fromEntries(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op2"])))).toEqual({ op2: 5_000 });
      expect(cardRefundSentAfterPaidAnotherWay(owing, new Set(["op1"])).size).toBe(0);
    });
  });
});

/*
  #4083 review: a row whose attempt met a refusal keeps the slice Stripe made
  beside it, marked with its refund (`madeRefundId`), rather than dropping it.
  The marked slice is still this row's, so its refund fills it - and is never
  taken as an OLDER open row's unsent slice of the same transaction and amount.
*/
describe("a slice made beside a refusal stays its row's (#4083)", () => {
  const older = () =>
    operation({
      id: "op-older",
      status: "PENDING",
      amountCents: 5_000,
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
      createdAt: at(1),
    });
  const madeRefund = refund({ stripeRefundId: "re_made", paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(20) });

  it("the made refund fills the marked slice of the row that made it; the older row's slice stays owed", () => {
    const retried = operation({
      id: "op-retried",
      status: "FAILED",
      amountCents: 8_000,
      allocationPlan: [
        { paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_made" },
        { paymentTransactionId: "txn-b", amountCents: 3_000, stripeKeySuffix: "refused1" },
      ],
      createdAt: at(10),
    });

    const owed = openCardRefundOwedByOperation(payment([older(), retried], [madeRefund], { refundedAmountCents: 5_000 }));

    expect(owed.get("op-retried")).toBe(3_000);
    expect(owed.get("op-older")).toBe(5_000);
  });

  // #4117 (money F1): a refund request raises its row AFTER its inline attempt,
  // so a slice it made predates the row - outside the row's window. It is filled
  // by its refund id all the same, and that refund fills nothing else.
  it("a marked slice made BEFORE its row was raised is filled by that refund, and the older row's same slice stays owed", () => {
    const raisedAfter = operation({
      id: "op-appeal",
      status: "PENDING",
      amountCents: 8_000,
      allocationPlan: [
        { paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_made" },
        { paymentTransactionId: "txn-b", amountCents: 3_000, stripeKeySuffix: "refused1" },
      ],
      createdAt: at(30),
    });

    const owed = openCardRefundOwedByOperation(payment([older(), raisedAfter], [madeRefund], { refundedAmountCents: 5_000 }));

    expect(owed.get("op-appeal")).toBe(3_000);
    expect(owed.get("op-older")).toBe(5_000);
  });

  it("a marked slice takes only its own refund: one of the same transaction and amount under another id leaves it owed", () => {
    const marked = operation({
      id: "op-marked",
      status: "PENDING",
      amountCents: 5_000,
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_made" }],
      createdAt: at(10),
    });
    const someoneElses = refund({ stripeRefundId: "re_other", paymentTransactionId: "txn-a", amountCents: 5_000, createdAt: at(20) });

    expect(openCardRefundOwedByOperation(payment([marked], [someoneElses], { refundedAmountCents: 5_000 })).get("op-marked")).toBe(5_000);
  });

  it("MUTATION: a refund marked on two rows pays the second only what the first left of it (ALP-1203)", () => {
    const marked = (id: string, minute: number, amountCents: number) =>
      operation({ id, amountCents, createdAt: at(minute), allocationPlan: [{ paymentTransactionId: "txn-a", amountCents, madeRefundId: "re_x" }] });
    const owed = openCardRefundOwedByOperation(payment([marked("op-1", 10, 3_000), marked("op-2", 11, 4_000)], [refund({ stripeRefundId: "re_x", amountCents: 5_000 })]));
    // $50.00: the first takes its $30.00, and the second has $20.00 of its $40.00.
    expect([owed.get("op-1"), owed.get("op-2")]).toEqual([0, 2_000]);
  });

  it("CONTROL: had the made slice been dropped from the plan, the older row would have taken its refund", () => {
    const dropped = operation({
      id: "op-retried",
      status: "FAILED",
      amountCents: 3_000,
      allocationPlan: [{ paymentTransactionId: "txn-b", amountCents: 3_000, stripeKeySuffix: "refused1" }],
      createdAt: at(10),
    });

    const owed = openCardRefundOwedByOperation(payment([older(), dropped], [madeRefund], { refundedAmountCents: 5_000 }));

    expect(owed.get("op-older")).toBe(0);
  });
});

/*
  #4104 (`INV-PAY-128`): a refund Stripe failed later is owed once. The owner
  search asks which slice the owed figure fills with it, and a slice a door
  marked made after the failure was handed to a row of its own reads filled.
*/
describe("a refund Stripe failed later (#4104)", () => {
  it("names the slice a recorded refund fills: a marked one by its id, an unmarked one by the attribution", () => {
    const marked = operation({ id: "op-marked", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_m" }] });
    const unmarked = operation({ id: "op-plain", amountCents: 3_000, createdAt: at(11), allocationPlan: [{ paymentTransactionId: "txn-b", amountCents: 1_000 }, { paymentTransactionId: "txn-a", amountCents: 3_000 }] });
    const row = payment([marked, unmarked], [
      refund({ stripeRefundId: "re_m", amountCents: 5_000, createdAt: at(15) }),
      refund({ stripeRefundId: "re_u", amountCents: 3_000, createdAt: at(16) }),
    ]);
    expect(cardRefundSliceFilledBy(row, "re_m")).toMatchObject({ operation: { id: "op-marked" }, sliceIndex: 0 });
    expect(cardRefundSliceFilledBy(row, "re_u")).toMatchObject({ operation: { id: "op-plain" }, sliceIndex: 1 });
    expect(cardRefundSliceFilledBy(row, "re_none")).toBeNull();
  });

  it("MUTATION (concurrency B): a marked slice whose refund failed and was handed to a row of its own reads filled, so it is owed once", () => {
    const doorRow = operation({ id: "op-door", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_a" }] });
    const handed = operation({
      id: "op-failed-later",
      idempotencyKey: "card_refund_failed_later_re_a",
      status: "PENDING",
      amountCents: 5_000,
      createdAt: at(30),
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
    });
    const failed = refund({ stripeRefundId: "re_a", amountCents: 5_000, status: "failed", createdAt: at(15) });
    const owed = openCardRefundOwedByOperation(payment([doorRow, handed], [failed]));
    expect(owed.get("op-door")).toBe(0);
    expect(owed.get("op-failed-later")).toBe(5_000);
    // Without the row of its own, the door's row owes it.
    expect(openCardRefundOwedByOperation(payment([doorRow], [failed])).get("op-door")).toBe(5_000);
  });

  it("keeps the failures a slice records, and refuses a malformed list", () => {
    expect(parseRefundAllocationPlan([{ paymentTransactionId: "txn-a", amountCents: 100, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] }])).toEqual([
      { paymentTransactionId: "txn-a", amountCents: 100, stripeKeySuffix: "refused1", failedRefundIds: ["re_1"] },
    ]);
    expect(parseRefundAllocationPlan([{ paymentTransactionId: "txn-a", amountCents: 100, failedRefundIds: [""] }])).toBeNull();
    expect(parseRefundAllocationPlan([{ paymentTransactionId: "txn-a", amountCents: 100, failedRefundIds: "re_1" }])).toBeNull();
  });

  it("keeps the refund a bank close counted on a slice, and refuses a malformed one", () => {
    const slice = { paymentTransactionId: "txn-a", amountCents: 100 };
    expect(parseRefundAllocationPlan([{ ...slice, countedAtClose: "re_1" }])).toEqual([{ ...slice, countedAtClose: "re_1" }]);
    for (const countedAtClose of ["", 1, null]) expect(parseRefundAllocationPlan([{ ...slice, countedAtClose }])).toBeNull();
  });

  it("MUTATION: a refund named on a slice at a bank close, and by an officer for that row, fills it, but not once an Undo owes the slice again", () => {
    const fills = (over: object) => {
      const closed = operation({ id: "op-closed", status: "SUCCEEDED", amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000, countedAtClose: "re_x", ...over }] });
      const answers = [{ stripeRefundId: "re_x", answered: true, source: "officer" as const, paymentRecoveryOperationId: "op-closed", sliceIndex: null }];
      return cardRefundSliceFilledBy({ ...payment([closed], [refund({ stripeRefundId: "re_x", amountCents: 5_000, createdAt: at(15) })]), dashboardRefundAnswers: answers }, "re_x");
    };
    expect(fills({})).toMatchObject({ operation: { id: "op-closed" }, sliceIndex: 0 });
    expect(fills({ owedAgain: true })).toBeNull();
  });
});

describe("a debt a bank close or a failed refund left (ALP-1203)", () => {
  const debt = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "txn-a", amountCents, ...over });
  const named = (...refundIds: string[]) => refundIds.map((stripeRefundId) => ({ stripeRefundId, answered: true, source: "officer" as const, paymentRecoveryOperationId: null, sliceIndex: null }));
  const failedLater = (plan: object[], over: Partial<CardRefundOperationRow> = {}) => operation({
    id: "op-raised", idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_x"), createdAt: at(30), allocationPlan: plan as never,
    amountCents: (plan as Array<{ amountCents: number }>).reduce((cents, each) => cents + each.amountCents, 0), ...over,
  });

  // O owed $70.00 and E repaid it. A bank payment closed a newer row, which had counted X on its own $70.00.
  it("MUTATION: once the refund a bank close counted has failed, an equal one still pays the debt it paid before", () => {
    const older = operation({ id: "op-older", amountCents: 7_000, allocationPlan: [debt(7_000)] });
    const closed = (over: object) => operation({ id: "op-closed", idempotencyKey: "closed", status: "SUCCEEDED", amountCents: 9_000, createdAt: at(12), succeededAt: at(25), allocationPlan: [debt(7_000, over), debt(2_000)] });
    const e = refund({ stripeRefundId: "re_e", amountCents: 7_000, createdAt: at(20) });
    const x = refund({ stripeRefundId: "re_x", amountCents: 7_000, createdAt: at(21) });
    const owed = (xNow: string, rows: CardRefundOperationRow[]) => Object.fromEntries(openCardRefundOwedByOperation(payment(rows, [e, { ...x, status: xNow }])));
    expect(owed("succeeded", [older, closed({ countedAtClose: "re_x" })])).toEqual({ "op-older": 0 });
    const raised = failedLater([debt(7_000, { madeByOperationId: "op-closed" })]);
    expect(owed("failed", [older, closed({ countedAtClose: "re_x" }), raised])).toEqual({ "op-older": 0, "op-raised": 7_000 });
    // A row closed before the close kept that record reads by the amount, as it did.
    expect(owed("failed", [older, closed({}), raised])).toEqual({ "op-older": 7_000, "op-raised": 7_000 });
  });

  it("MUTATION: until an officer names a refund for the row, or a failed one is owed again for it, an equal one still fills that slice, so the debt left is owed", () => {
    const older = operation({ id: "op-older", amountCents: 7_000, allocationPlan: [debt(7_000)] });
    const closed = operation({ id: "op-closed", idempotencyKey: "closed", status: "SUCCEEDED", amountCents: 9_000, createdAt: at(12), succeededAt: at(25), allocationPlan: [debt(7_000, { countedAtClose: "re_x" }), debt(2_000)] });
    const e = refund({ stripeRefundId: "re_e", amountCents: 7_000, createdAt: at(20) });
    const answer = (paymentRecoveryOperationId: string | null) => [{ stripeRefundId: "re_x", answered: true, source: "officer" as const, paymentRecoveryOperationId, sliceIndex: null }];
    const owed = (xNow: string, dashboardRefundAnswers: ReturnType<typeof answer>, more: CardRefundOperationRow[] = []) =>
      openCardRefundOwedByOperation({ ...payment([older, closed, ...more], [e, refund({ stripeRefundId: "re_x", amountCents: 7_000, createdAt: at(21), status: xNow })]), dashboardRefundAnswers }).get("op-older");
    // It failed and no row owes it; or it stands, and an officer said it repaid none of the debts.
    expect(owed("failed", [])).toBe(7_000);
    expect(owed("succeeded", answer(null))).toBe(7_000);
    // Its failure is owed for another row's debt, so this row's is not on that one.
    expect(owed("failed", [], [failedLater([debt(7_000, { madeByOperationId: "op-older" })])])).toBe(7_000);
    // Named for this row, it paid that slice; named for the older one, that is where it went, and the equal one paid here.
    expect(owed("failed", answer("op-closed"))).toBe(0);
    expect(owed("failed", answer("op-older"))).toBe(7_000);
  });

  it("MUTATION: what is known of a smaller slice of the row says nothing of the slice whose refund failed un-named", () => {
    const older = operation({ id: "op-older", amountCents: 7_000, allocationPlan: [debt(7_000)] });
    const closed = (second: Parameters<typeof debt>[1]) =>
      operation({ id: "op-closed", idempotencyKey: "closed", status: "SUCCEEDED", amountCents: 9_000, createdAt: at(12), succeededAt: at(25), allocationPlan: [debt(7_000, { countedAtClose: "re_x" }), debt(2_000, second)] });
    const equal = refund({ stripeRefundId: "re_e", amountCents: 7_000, createdAt: at(20) });
    const failedX = refund({ stripeRefundId: "re_x", amountCents: 7_000, createdAt: at(21), status: "failed" });
    const named = (stripeRefundId: string, source: "automatic" | "officer") => [{ stripeRefundId, answered: true, source, paymentRecoveryOperationId: "op-closed", sliceIndex: source === "automatic" ? 1 : null }];
    const owed = (rows: CardRefundOperationRow[], other: RecordedCardRefundRow, dashboardRefundAnswers: ReturnType<typeof named>) =>
      openCardRefundOwedByOperation({ ...payment([older, ...rows], [equal, failedX, other]), dashboardRefundAnswers }).get("op-older");
    const z = (over: Partial<RecordedCardRefundRow> = {}) => refund({ stripeRefundId: "re_z", amountCents: 2_000, createdAt: at(22), ...over });
    // Matched to the smaller slice without an officer; or that slice's own refund failed, and is owed on a row of its own.
    expect(owed([closed({ madeRefundId: "re_z" })], z(), named("re_z", "automatic"))).toBe(7_000);
    expect(owed([closed({ madeRefundId: "re_z" }), failedLater([debt(2_000, { madeByOperationId: "op-closed" })], { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_z") })], z({ status: "failed" }), [])).toBe(7_000);
    // One an officer named the row for since, too small for the slice; and one that is not, unless it is another slice's own.
    expect(owed([closed({})], z({ createdAt: at(30) }), named("re_z", "officer"))).toBe(7_000);
    expect(owed([closed({})], z({ createdAt: at(30), amountCents: 7_000 }), named("re_z", "officer"))).toBe(0);
    expect(owed([closed({ madeRefundId: "re_z" })], z({ amountCents: 7_000 }), named("re_z", "automatic"))).toBe(7_000);
    expect(owed([closed({ countedAtClose: "re_z" })], z({ amountCents: 7_000 }), named("re_z", "officer"))).toBe(7_000);
  });

  const answer = (stripeRefundId: string, paymentRecoveryOperationId: string | null) => ({ stripeRefundId, answered: true, source: "officer" as const, paymentRecoveryOperationId, sliceIndex: null });
  const made = (stripeRefundId: string, amountCents: number, day: number, over: Partial<RecordedCardRefundRow> = {}) => refund({ stripeRefundId, amountCents, createdAt: at(day), ...over });

  // Each case: the row a bank payment closed, one equal refund that stands, and an older debt of the same amount.
  it("MUTATION: what is known of a row's refunds counts once against the slices whose refund pays no longer, less what each has paid elsewhere", () => {
    const owed = (plan: object[], olderCents: number, refunds: RecordedCardRefundRow[], dashboardRefundAnswers: ReturnType<typeof answer>[], more: CardRefundOperationRow[] = []) => {
      const closed = operation({ id: "op-closed", idempotencyKey: "closed", status: "SUCCEEDED", amountCents: 9_000, createdAt: at(12), succeededAt: at(25), allocationPlan: plan as never });
      const older = operation({ id: "op-older", amountCents: olderCents, allocationPlan: [debt(olderCents)] });
      return openCardRefundOwedByOperation({ ...payment([older, closed, ...more], refunds), dashboardRefundAnswers }).get("op-older");
    };
    const onX = [debt(7_000, { countedAtClose: "re_x" }), debt(2_000)];
    const [x, e] = [made("re_x", 7_000, 21), made("re_e", 7_000, 20)];

    // The refund an officer named for it was spent on another row, in whole; or what is left of it covers the slice.
    const paidElsewhere = (cents: number) => [operation({ id: "op-newer", idempotencyKey: "newer", status: "SUCCEEDED", amountCents: cents, createdAt: at(28), succeededAt: at(40), allocationPlan: [debt(cents, { madeRefundId: "re_y" })] })];
    const answers = [answer("re_y", "op-closed"), answer("re_x", null)];
    expect(owed(onX, 7_000, [x, e, made("re_y", 7_000, 30)], answers, paidElsewhere(7_000))).toBe(7_000);
    expect(owed(onX, 7_000, [x, e, made("re_y", 10_000, 30)], answers, paidElsewhere(3_000))).toBe(0);

    // Two slices whose refunds pay them no longer, and one refund named since, of the larger one's cents.
    const onBoth = [debt(7_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" }), debt(1_000)];
    const neither = [answer("re_y", "op-closed"), answer("re_x", null), answer("re_x2", null)];
    for (const plan of [onBoth, [onBoth[1]!, onBoth[0]!, onBoth[2]!]]) {
      expect(owed(plan, 5_000, [x, made("re_x2", 5_000, 22), made("re_e", 5_000, 20), made("re_y", 7_000, 30)], neither)).toBe(5_000);
    }

    // Two named since cover the slice together; one of them alone does not.
    const [part, rest] = [made("re_p", 4_000, 30), made("re_r", 3_000, 31)];
    expect(owed(onX, 7_000, [x, e, part, rest], [answer("re_p", "op-closed"), answer("re_r", "op-closed"), answer("re_x", null)])).toBe(0);
    expect(owed(onX, 7_000, [x, e, part, rest], [answer("re_p", "op-closed"), answer("re_r", null), answer("re_x", null)])).toBe(7_000);

    // One named for it that failed is known only by what the row raised for it owes: here, another row's debt; or the slice's own.
    const failedY = (cents: number, madeByOperationId: string) => [failedLater([debt(cents, { madeByOperationId })], { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_y") })];
    const y = made("re_y", 7_000, 30, { status: "failed" });
    expect(owed(onX, 7_000, [x, e, y], answers, failedY(7_000, "op-newer"))).toBe(7_000);
    expect(owed(onX, 7_000, [x, e, y], answers, failedY(3_000, "op-closed"))).toBe(7_000);
    expect(owed(onX, 7_000, [x, e, y], answers, failedY(7_000, "op-closed"))).toBe(0);
    const inTwo = [failedLater([debt(4_000, { madeByOperationId: "op-closed" }), debt(3_000, { madeByOperationId: "op-closed" })], { idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_y") })];
    expect(owed(onX, 7_000, [x, e, y], answers, inTwo)).toBe(0);

    // A refund on another slice of the row, marked or counted there, pays this one with what is left beyond that slice, whether it stands or failed.
    for (const on of ["madeRefundId", "countedAtClose"]) {
      const beside = (cents: number) => [debt(7_000, { countedAtClose: "re_x" }), debt(cents, { [on]: "re_y" })];
      expect(owed(beside(7_000), 7_000, [x, e, y], answers, failedY(7_000, "op-closed"))).toBe(7_000);
      expect(owed(beside(3_000), 7_000, [x, e, y], answers, failedY(10_000, "op-closed"))).toBe(0);
      expect(owed(beside(7_000), 7_000, [x, e, y, made("re_p", 7_000, 31)], [answer("re_p", "op-closed"), answer("re_x", null)], failedY(3_000, "op-closed"))).toBe(7_000);
      expect(owed(beside(7_000), 7_000, [x, e, made("re_y", 7_000, 30)], answers)).toBe(7_000);
      expect(owed(beside(3_000), 7_000, [x, e, made("re_y", 10_000, 30)], answers)).toBe(0);
    }

    // A slice marked since, or owed again on a row of its own, takes none of what is known. A mark says whose slice it is before the close does.
    const beside = (over: object) => [debt(7_000, { countedAtClose: "re_x2", ...over }), debt(7_000, { countedAtClose: "re_x" })];
    const y7 = made("re_y", 7_000, 30);
    expect(owed(beside({ owedAgain: true }), 7_000, [x, e, y7], answers)).toBe(0);
    expect(owed(beside({ madeRefundId: "re_z" }), 7_000, [x, e, made("re_z", 7_000, 26), y7], [...answers, answer("re_z", "op-closed")])).toBe(0);
    expect(owed(beside({ madeRefundId: "re_y" }), 7_000, [x, e, y], answers, failedY(7_000, "op-closed"))).toBe(7_000);

    // Whichever slice comes first: O's cents, the two slices, the refunds beside E, the answers, the rows raised, and what O then owes.
    const c2 = { paymentTransactionId: "txn-b" };
    const x2 = (cents: number, over: Partial<RecordedCardRefundRow> = {}) => made("re_x2", cents, 22, over);
    const cases: [number, object[], RecordedCardRefundRow[], ReturnType<typeof answer>[], CardRefundOperationRow[], number][] = [
      // The other slice's refund still stands and pays it, so what is known pays this one.
      [7_000, [debt(7_000, { countedAtClose: "re_x2" }), debt(7_000, { countedAtClose: "re_x" })], [x, x2(7_000), y7], answers, [], 0],
      [3_000, [debt(4_000, { countedAtClose: "re_x2" }), debt(3_000, { countedAtClose: "re_x" })], [made("re_x", 3_000, 21), x2(4_000), made("re_y", 4_000, 30)], answers, [], 0],
      // An officer said it paid none, or it failed too: one of the two is left unpaid.
      [7_000, [debt(7_000, { countedAtClose: "re_x2" }), debt(7_000, { countedAtClose: "re_x" })], [x, x2(7_000), y7], neither, [], 7_000],
      [7_000, [debt(7_000, { countedAtClose: "re_x2" }), debt(7_000, { countedAtClose: "re_x" })], [x, x2(7_000, { status: "failed" }), y7], answers, [], 7_000],
      // A failed refund's row owes part of the larger slice, which leaves the smaller one unpaid.
      [5_000, [debt(7_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" })], [x, x2(5_000), made("re_y", 5_000, 30, { status: "failed" })], neither, failedY(5_000, "op-closed"), 5_000],
      // One on another charge.
      [7_000, [debt(7_000, { countedAtClose: "re_x" }), debt(7_000, { countedAtClose: "re_x2", ...c2 })], [x, x2(7_000, c2), made("re_y", 7_000, 30, c2)], neither, [], 7_000],
      // One named for it pays what the row of a failed one does not owe, so it does not pay the other slice as well.
      [3_000, [debt(7_000, { countedAtClose: "re_y" }), debt(3_000, { countedAtClose: "re_x" })], [made("re_x", 3_000, 21), y, made("re_p", 3_000, 31)], [...answers, answer("re_p", "op-closed")], failedY(4_000, "op-closed"), 3_000],
      // One failed and its row owes all of its own slice, so another named for it pays the other.
      [7_000, [debt(7_000, { countedAtClose: "re_y" }), debt(7_000, { countedAtClose: "re_x" })], [x, y, made("re_p", 7_000, 31)], [answer("re_x", null), answer("re_p", "op-closed")], failedY(7_000, "op-closed"), 0],
      // What is known pays all but some of the smaller one: too little for the equal refund to pay.
      [7_000, [debt(7_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" })], [x, x2(3_000), y7], neither, [], 0],
      // What is known pays one slice whole and the other in part, so the debt the equal refund leaves is owed.
      [3_000, [debt(3_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" })], [made("re_x", 3_000, 21), x2(3_000), made("re_y", 4_000, 30)], neither, [], 3_000],
      [5_000, [debt(5_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" })], [made("re_x", 5_000, 21), x2(5_000), y7], neither, [], 5_000],
      [3_000, [debt(3_000, { countedAtClose: "re_x" }), debt(4_000, { countedAtClose: "re_x2" })], [made("re_x", 3_000, 21), x2(4_000), made("re_y", 5_000, 30)], neither, [], 3_000],
      [4_000, [debt(3_000, { countedAtClose: "re_x" }), debt(4_000, { countedAtClose: "re_x2" })], [made("re_x", 3_000, 21), x2(4_000), made("re_y", 5_000, 30)], neither, [], 4_000],
      // One of two named is of exactly the equal refund's slice, so the other one is short.
      [7_000, [debt(7_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" })], [x, x2(5_000), y7, made("re_p", 3_000, 31)], [...neither, answer("re_p", "op-closed")], [], 0],
      // Two named are of exactly two equal slices, and the third is short.
      [3_000, [debt(3_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" }), debt(4_000, { countedAtClose: "re_x3" })], [made("re_x", 3_000, 21), x2(3_000), made("re_x3", 4_000, 23), made("re_y", 3_000, 30), made("re_p", 3_000, 31)], [...neither, answer("re_p", "op-closed"), answer("re_x3", null)], [], 0],
      // The same, but one of them pays what the row of a failed one does not owe, so only one slice is paid.
      [3_000, [debt(3_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" }), debt(7_000, { countedAtClose: "re_y" })], [made("re_x", 3_000, 21), x2(3_000), y, made("re_p", 3_000, 30), made("re_r", 3_000, 31)], [...neither, answer("re_p", "op-closed"), answer("re_r", "op-closed")], failedY(4_000, "op-closed"), 3_000],
      // One that another row's mark spends in part is not of exactly the slice.
      [7_000, [debt(7_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" })], [x, x2(5_000), y7, made("re_p", 4_000, 31)], [...neither, answer("re_p", "op-closed")], paidElsewhere(3_000), 7_000],
      // A refund that stands pays the slice it was counted on, not an equal one whose refund paid none.
      [3_000, [debt(7_000, { countedAtClose: "re_x" }), debt(7_000, { countedAtClose: "re_s" }), debt(3_000, { countedAtClose: "re_x2" })], [x, x2(3_000), made("re_s", 7_000, 23), made("re_y", 4_000, 30)], neither, [], 3_000],
      [4_000, [debt(3_000, { countedAtClose: "re_x" }), debt(4_000, { countedAtClose: "re_x2" }), debt(3_000, { countedAtClose: "re_s" })], [made("re_x", 3_000, 21), x2(4_000), made("re_s", 3_000, 23), made("re_y", 5_000, 30)], neither, [], 4_000],
    ];
    for (const [olderCents, plan, refunds, given, more, expected] of cases) {
      for (const slices of [plan, [...plan].reverse()]) expect(owed(slices, olderCents, [made("re_e", olderCents, 20), ...refunds], given, more)).toBe(expected);
    }
    // Two equal refunds stand, and one slice is left unpaid: once the first has paid it, the second still pays the debt it paid before.
    const equalOnes = [debt(5_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" })];
    const both = [made("re_x", 5_000, 21), x2(5_000), made("re_y", 5_000, 30), made("re_e", 5_000, 19), made("re_f", 5_000, 20)];
    const second = operation({ id: "op-second", idempotencyKey: "second", amountCents: 5_000, createdAt: at(11), allocationPlan: [debt(5_000)] });
    const closed = operation({ id: "op-closed", idempotencyKey: "closed", status: "SUCCEEDED", amountCents: 10_000, createdAt: at(12), succeededAt: at(25), allocationPlan: equalOnes });
    const older = operation({ id: "op-older", amountCents: 5_000, allocationPlan: [debt(5_000)] });
    expect(openCardRefundOwedCents({ ...payment([older, second, closed], both), dashboardRefundAnswers: neither })).toBe(5_000);
  });

  it("MUTATION: refunds of equal amounts pay as few cents of a closed row as it has unpaid, whichever was recorded first", () => {
    const row = (id: string, day: number, cents: number[], over: Partial<CardRefundOperationRow> = {}) =>
      operation({ id, idempotencyKey: id, amountCents: cents.reduce((sum, each) => sum + each, 0), createdAt: at(day), allocationPlan: cents.map((each) => debt(each)), ...over });
    const plans = [[debt(3_000, { countedAtClose: "re_x2" }), debt(5_000, { countedAtClose: "re_x" })], [debt(5_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" })]];
    const y = made("re_y", 3_000, 30);
    for (const allocationPlan of plans) for (const [small, large] of [[19, 20], [20, 19]]) for (const failed of [true, false]) {
      const over = failed ? { status: "failed" } : {};
      const refunds = [made("re_e0", 3_000, small!), made("re_e1", 5_000, large!), made("re_x2", 3_000, 21, over), made("re_x", 5_000, 22, over), y];
      const rows = [row("op-older", 10, [3_000]), row("op-second", 11, [5_000]), row("op-closed", 12, [8_000], { status: "SUCCEEDED", succeededAt: at(25), allocationPlan })];
      const read = { ...payment(rows, refunds), dashboardRefundAnswers: [answer("re_y", "op-closed"), ...(failed ? [] : [answer("re_x", null), answer("re_x2", null)])] };
      // The one named since paid the smaller slice, so the larger is unpaid and only the debt of its cents is owed.
      expect([...openCardRefundOwedByOperation(read)]).toEqual([["op-older", 0], ["op-second", 5_000]]);
      // Each refund is told of once, where it came to rest.
      const told: string[] = [];
      attributeRecordedRefunds(read, (each, on, _index, cents) => told.push(`${each.stripeRefundId} ${on.id} ${cents}`));
      expect(told.sort()).toEqual(["re_e0 op-older 3000", "re_e1 op-closed 5000"]);
    }

    // Two of three slices cover what is unpaid with the fewest cents over, so one of the $50 refunds pays its own debt.
    const three = [debt(5_000, { countedAtClose: "re_x" }), debt(5_000, { countedAtClose: "re_x2" }), debt(4_000, { countedAtClose: "re_x3" })];
    for (const allocationPlan of [three, [...three].reverse()]) {
      const rows = [row("op-older", 10, [5_000]), row("op-second", 11, [5_000]), row("op-third", 11.5, [4_000]), row("op-closed", 12, [14_000], { status: "SUCCEEDED", succeededAt: at(25), allocationPlan })];
      const refunds = [made("re_e0", 5_000, 17), made("re_e1", 5_000, 18), made("re_e2", 4_000, 19), made("re_x", 5_000, 21), made("re_x2", 5_000, 22), made("re_x3", 4_000, 23), made("re_y", 7_000, 30)];
      const dashboardRefundAnswers = [answer("re_y", "op-closed"), answer("re_x", null), answer("re_x2", null), answer("re_x3", null)];
      expect(openCardRefundOwedCents({ ...payment(rows, refunds), dashboardRefundAnswers })).toBe(9_000);
    }

    // One named for it is of exactly a slice, so the debt of that slice's cents is not owed again: the larger of three; or the one on its charge.
    const reads = (ids: [string, object][], y: RecordedCardRefundRow) => {
      const debts = ids.map(([, slice]) => slice as ReturnType<typeof debt>);
      const rows = debts.map((slice, index) => operation({ id: `op-${index}`, idempotencyKey: `${index}`, amountCents: slice.amountCents, createdAt: at(8 + index), allocationPlan: [slice] }));
      return [debts, [...debts].reverse()].map((order) => {
        const plan = order.map((slice) => ({ ...slice, countedAtClose: ids[debts.indexOf(slice)]![0] }));
        const on = (index: number) => ({ paymentTransactionId: debts[index]!.paymentTransactionId });
        const refunds = debts.flatMap(({ amountCents }, index) => [made(ids[index]![0], amountCents, 20 + index, on(index)), ...(amountCents === 3_000 ? [] : [made(`re_e${index}`, amountCents, 15 + index, on(index))])]);
        const read = { ...payment([...rows.filter((each) => each.amountCents !== 3_000), row("op-closed", 12, [1], { status: "SUCCEEDED", succeededAt: at(25), allocationPlan: plan })], [...refunds, y]), dashboardRefundAnswers: [answer("re_y", "op-closed"), ...ids.map(([id]) => answer(id, null))] };
        return Object.fromEntries(openCardRefundOwedByOperation(read));
      });
    };
    for (const read of reads([["re_x", debt(7_000)], ["re_x2", debt(5_000)], ["re_x3", debt(3_000)]], made("re_y", 7_000, 30))) expect(read).toEqual({ "op-0": 0, "op-1": 5_000 });
    const charges: [string, object][] = [["re_x", debt(5_000)], ["re_x2", debt(5_000, { paymentTransactionId: "txn-b" })]];
    for (const read of reads(charges, made("re_y", 5_000, 30))) expect(read).toEqual({ "op-0": 0, "op-1": 5_000 });
    for (const read of reads(charges, made("re_y", 5_000, 30, { paymentTransactionId: "txn-b" }))) expect(read).toEqual({ "op-0": 5_000, "op-1": 0 });

    // The newer of two closed rows has nothing unpaid, so the equal refund pays the older one: the debt it leaves is owed. A late one is late once.
    const closedOn = (id: string, day: number, refundId: string) => row(id, day, [7_000], { status: "SUCCEEDED", succeededAt: at(25), allocationPlan: [debt(7_000, { countedAtClose: refundId })] });
    const twoClosed = {
      ...payment([row("op-older", 10, [7_000]), closedOn("op-first", 11, "re_x2"), closedOn("op-newer", 12, "re_x")], [made("re_e", 7_000, 26, { stripeCreatedAt: at(20) }), made("re_x", 7_000, 21), made("re_x2", 7_000, 22), made("re_y", 8_000, 30)]),
      dashboardRefundAnswers: [answer("re_y", "op-newer"), answer("re_x", null), answer("re_x2", null)],
    };
    expect(openCardRefundOwedCents(twoClosed)).toBe(7_000);
    expect([...attributeRecordedRefunds(twoClosed).lateCentsByOperation]).toEqual([["op-first", 7_000]]);

    // One still standing pays the row that counted it, older or newer, and fills no equal slice of the other: $60 of that one is unpaid, so the $30 debt is owed.
    for (const [ofLapsed, ofStanding] of [[12, 11], [11, 12]]) {
      const closedRow = (id: string, day: number, plan: object[]) => row(id, day, [plan.length], { status: "SUCCEEDED", succeededAt: at(25), allocationPlan: [...plan, debt(1_000)] });
      const lapsed = closedRow("op-lapsed", ofLapsed!, [debt(7_000, { countedAtClose: "re_x" }), debt(3_000, { countedAtClose: "re_x2" })]);
      const standing = closedRow("op-standing", ofStanding!, [debt(7_000, { countedAtClose: "re_l" })]);
      const read = {
        ...payment([row("op-older", 10, [3_000]), lapsed, standing], [made("re_e", 3_000, 20), made("re_l", 7_000, 21), made("re_x", 7_000, 22, { status: "failed" }), made("re_x2", 3_000, 23, { status: "failed" }), made("re_y", 4_000, 30)]),
        dashboardRefundAnswers: [answer("re_y", "op-lapsed")],
      };
      expect(openCardRefundOwedCents(read)).toBe(3_000);
      expect(cardRefundSliceFilledBy(read, "re_l")).toMatchObject({ operation: { id: "op-standing" }, sliceIndex: 0 });
    }
  });

  it("MUTATION: one refund of all a failed refund's row still owes on the charge pays every debt on it", () => {
    const owed = (plan: object[], cents: number, over: { row?: Partial<CardRefundOperationRow>; answers?: ReturnType<typeof named>; transaction?: string; more?: RecordedCardRefundRow[] } = {}) =>
      openCardRefundOwedCents({ ...payment([failedLater(plan, over.row)], [...(over.more ?? []), refund({ stripeRefundId: "re_v", amountCents: cents, createdAt: at(40), paymentTransactionId: over.transaction ?? "txn-a" })]), dashboardRefundAnswers: over.answers ?? [] });
    const both = [debt(7_000), debt(2_000)];
    expect(owed(both, 9_000)).toBe(0);
    expect(owed(both, 9_000, { row: { idempotencyKey: buildCardRefundStillOwedRecoveryKey("rec-1") } })).toBe(0);
    // Not one of another amount, of another charge, or that an officer has placed elsewhere.
    expect(owed(both, 8_000)).toBe(9_000);
    expect(owed(both, 10_000)).toBe(9_000);
    expect(owed(both, 9_000, { transaction: "txn-b" })).toBe(9_000);
    expect(owed(both, 9_000, { answers: named("re_v") })).toBe(9_000);
    // Only what is left: not a slice already made, nor one of another charge.
    expect(owed([debt(3_000), debt(7_000), debt(2_000)], 9_000, { more: [refund({ amountCents: 3_000, createdAt: at(35) })] })).toBe(0);
    expect(owed([debt(3_000, { madeRefundId: "re_m" }), ...both], 9_000, { more: [refund({ stripeRefundId: "re_m", amountCents: 3_000, createdAt: at(5) })] })).toBe(0);
    expect(owed([debt(3_000, { madeRefundId: "re_gone" }), ...both], 9_000)).toBe(3_000);
    expect(owed([...both, debt(1_000, { paymentTransactionId: "txn-b" })], 9_000)).toBe(1_000);
    // A row the app sends itself makes a refund for each slice, so one of the sum is not its own.
    expect(owed(both, 9_000, { row: { idempotencyKey: "refund_request_refund_rr1" } })).toBe(9_000);
  });

  it("MUTATION: it pays them all though a smaller one for another debt there was recorded after it, and once only", () => {
    const three = failedLater([debt(7_000), debt(2_000), debt(3_000)]);
    const v = refund({ stripeRefundId: "re_v", amountCents: 9_000, createdAt: at(40) });
    const small = refund({ stripeRefundId: "re_s", amountCents: 3_000, createdAt: at(45) });
    expect(openCardRefundOwedCents(payment([three], [v, small]))).toBe(0);
    expect(openCardRefundOwedCents(payment([three], [small, v]))).toBe(0);
    expect(openCardRefundOwedCents(payment([three, failedLater([debt(7_000), debt(2_000)], { id: "op-raised-2", idempotencyKey: buildCardRefundFailedLaterRecoveryKey("re_y"), createdAt: at(31) })], [v, small]))).toBe(9_000);
  });

  it("MUTATION: such a refund is told as filling each debt it paid, and none another refund had", () => {
    const fills: Array<[string, number, number]> = [];
    const refunds = [refund({ stripeRefundId: "re_m", amountCents: 3_000, createdAt: at(35) }), refund({ stripeRefundId: "re_v", amountCents: 9_000, createdAt: at(40) })];
    attributeRecordedRefunds(payment([failedLater([debt(7_000), debt(3_000), debt(2_000)])], refunds), ({ stripeRefundId }, _row, sliceIndex, cents) => fills.push([stripeRefundId, sliceIndex, cents]));
    expect(fills).toEqual([["re_m", 1, 3_000], ["re_v", 0, 7_000], ["re_v", 2, 2_000]]);
  });

  it("MUTATION: such a refund is spent whole: it pays no older row, and one partly spent pays no row in one sum", () => {
    const older = operation({ id: "op-older", amountCents: 9_000, allocationPlan: [debt(9_000)] });
    const v = refund({ stripeRefundId: "re_v", amountCents: 9_000, createdAt: at(40) });
    expect(openCardRefundOwedCents(payment([older, failedLater([debt(7_000), debt(2_000)])], [v]))).toBe(9_000);
    // $90.00 went on a replaced payment's row first, which had $10.00 left; the $80.00 over is no refund of the $80.00 owed.
    const replaced = operation({ id: "op-replaced", idempotencyKey: "replaced", type: "REFUND_SUPERSEDED_PAYMENT", paymentTransactionId: "txn-a", amountCents: 1_000, createdAt: at(35) });
    expect(openCardRefundOwedCents(payment([failedLater([debt(6_000), debt(2_000)]), replaced], [v]))).toBe(8_000);
  });
});

// #4312 round 8 (F4): the replay marks a re-sent slice with the refund Stripe made for it (`markResentSlices`). A
// marked slice takes its own refund before the newest-row-first matching, so the re-send fills the row that sent it
// and a newer row's unsent slice of the same charge and amount reads as owed - before the mark, the newer row took it.
describe("a re-sent slice marked with its refund fills its own row first (#4312 round 8)", () => {
  const resentSlice = { paymentTransactionId: "txn-a", amountCents: 4_000, stripeKeySuffix: "refused1", failedRefundIds: ["re_failed"] };
  const failed = refund({ stripeRefundId: "re_failed", amountCents: 4_000, status: "failed", createdAt: at(12) });
  const resend = refund({ stripeRefundId: "re_resend", amountCents: 4_000, createdAt: at(30) });
  const owed = (mark: boolean) => {
    const older = operation({ id: "op-older", amountCents: 4_000, createdAt: at(10), allocationPlan: [mark ? { ...resentSlice, madeRefundId: "re_resend" } : resentSlice] });
    const newer = operation({ id: "op-newer", amountCents: 4_000, createdAt: at(20), idempotencyKey: "refund_request_refund_rr2", allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 4_000 }] });
    return Object.fromEntries(openCardRefundOwedByOperation(payment([older, newer], [failed, resend], { refundedAmountCents: 4_000 })));
  };

  it("MUTATION: marked, the re-send is its own row's and the newer row still owes its slice", () => {
    expect(owed(true)).toEqual({ "op-older": 0, "op-newer": 4_000 });
  });

  it("unmarked, as before the mark: the newest row raised before the re-send takes it", () => {
    expect(owed(false)).toEqual({ "op-older": 4_000, "op-newer": 0 });
  });
});

describe("a createdAt tie is attributed the same way whatever order the rows arrive in (#4284)", () => {
  const slice = (cents: number) => [{ paymentTransactionId: "txn-a", amountCents: cents }];
  const reversed = <T>(rows: T[]) => [...rows].reverse();

  it("two rows raised at the same instant: one refund fills the same row in both read orders", () => {
    // Two equal refunds failed later in one ledger write raise two rows with one
    // createdAt. One re-send is recorded, not yet marked. Which row it fills must
    // not depend on the order PostgreSQL returns them: `id` breaks the tie.
    const rows = [
      operation({ id: "op-a", amountCents: 5_000, allocationPlan: slice(5_000), createdAt: at(10) }),
      operation({ id: "op-b", amountCents: 5_000, allocationPlan: slice(5_000), createdAt: at(10) }),
    ];
    const refunds = [refund({ stripeRefundId: "re-tie-resend", amountCents: 5_000, createdAt: at(20) })];
    const owed = (ops: CardRefundOperationRow[]) =>
      Object.fromEntries(openCardRefundOwedByOperation(payment(ops, refunds, { refundedAmountCents: 5_000 })));

    expect(owed(rows)).toEqual({ "op-a": 5_000, "op-b": 0 });
    expect(owed(reversed(rows))).toEqual({ "op-a": 5_000, "op-b": 0 });
  });

  it("the comparators take the earlier first, and on a tie the unique key by code unit, never by locale", () => {
    // Code-unit order puts "B" (0x42) before "a" (0x61); `localeCompare` would not.
    expect(compareCardRefundOperations({ id: "op-z", createdAt: at(1) }, { id: "op-a", createdAt: at(2) })).toBeLessThan(0);
    expect(compareCardRefundOperations({ id: "op-B", createdAt: at(1) }, { id: "op-a", createdAt: at(1) })).toBeLessThan(0);
    expect(compareCardRefundOperations({ id: "op-a", createdAt: at(1) }, { id: "op-B", createdAt: at(1) })).toBeGreaterThan(0);
    expect(compareRecordedCardRefunds({ stripeRefundId: "re_z", createdAt: at(1) }, { stripeRefundId: "re_a", createdAt: at(2) })).toBeLessThan(0);
    expect(compareRecordedCardRefunds({ stripeRefundId: "re_B", createdAt: at(1) }, { stripeRefundId: "re_a", createdAt: at(1) })).toBeLessThan(0);
    expect(compareRecordedCardRefunds({ stripeRefundId: "re_a", createdAt: at(1) }, { stripeRefundId: "re_a", createdAt: at(1) })).toBe(0);
  });

  it("with no open row, tied rows are listed in one order whatever order they arrive in", () => {
    const closed = (id: string) =>
      operation({ id, status: "SUCCEEDED", amountCents: 5_000, allocationPlan: slice(5_000), createdAt: at(10), succeededAt: at(15) });
    const rows = [closed("op-a"), closed("op-b")];
    const ids = (ops: CardRefundOperationRow[]) => cardRefundSlicesByOperation(payment(ops, [])).map(({ operation }) => operation.id);

    expect(ids(rows)).toEqual(["op-a", "op-b"]);
    expect(ids(reversed(rows))).toEqual(["op-a", "op-b"]);
  });

  it("two refunds recorded at the same instant: each fills the same row in both read orders", () => {
    // Two rows each owe 5000 on one charge; two 5000 refunds are recorded in one
    // write. The first in the fixed order goes to the newest row, the second to
    // the older one - by `stripeRefundId`, never by the order they were read.
    const rows = [
      operation({ id: "op-old", amountCents: 5_000, allocationPlan: slice(5_000), createdAt: at(10) }),
      operation({ id: "op-new", amountCents: 5_000, allocationPlan: slice(5_000), createdAt: at(11) }),
    ];
    const refunds = [
      refund({ stripeRefundId: "re-tie-x", amountCents: 5_000, createdAt: at(20) }),
      refund({ stripeRefundId: "re-tie-y", amountCents: 5_000, createdAt: at(20) }),
    ];
    for (const read of [refunds, reversed(refunds)]) {
      const state = payment(rows, read, { refundedAmountCents: 10_000 });
      expect(cardRefundSliceFilledBy(state, "re-tie-x")?.operation.id).toBe("op-new");
      expect(cardRefundSliceFilledBy(state, "re-tie-y")?.operation.id).toBe("op-old");
    }
  });
});

// ALP-1024 (`INV-PAY-118`): what open rows still owe out of each charge - the cash an appeal's card plan leaves alone,
// so it is never planned onto a charge whose refundable cash a door's in-flight refund already holds.
describe("openCardRefundOwedByTransaction: what open rows still owe out of each charge (ALP-1024)", () => {
  it("counts an open row's unsent slices on their charges, never a slice its refund made", () => {
    const row = operation({
      id: "op-door",
      status: "PENDING",
      amountCents: 8_000,
      allocationPlan: [
        { paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_made" },
        { paymentTransactionId: "txn-b", amountCents: 3_000 },
      ],
    });
    const owed = openCardRefundOwedByTransaction(payment([row], [refund({ stripeRefundId: "re_made", amountCents: 5_000 })], { refundedAmountCents: 5_000 }));
    expect(Object.fromEntries(owed)).toEqual({ "txn-b": 3_000 });
  });

  it("counts a refund Stripe failed later on the charge the row owes it from, once", () => {
    const doorRow = operation({ id: "op-door", status: "SUCCEEDED", succeededAt: at(16), amountCents: 5_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000, madeRefundId: "re_a" }] });
    const handed = operation({
      id: "op-failed-later",
      idempotencyKey: "card_refund_failed_later_re_a",
      status: "FAILED",
      amountCents: 5_000,
      createdAt: at(30),
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 5_000 }],
    });
    const failed = refund({ stripeRefundId: "re_a", amountCents: 5_000, status: "failed", createdAt: at(15) });
    expect(Object.fromEntries(openCardRefundOwedByTransaction(payment([doorRow, handed], [failed])))).toEqual({ "txn-a": 5_000 });
  });

  it("review F1: sums every unsent slice on one charge, across rows and within one row", () => {
    // Two open rows owe $10 and $15 out of txn-a; a third row's plan has two slices on txn-b ($20 and $5).
    const cancellation = operation({ id: "op-cancel", status: "PENDING", amountCents: 1_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 1_000 }] });
    const edit = operation({ id: "op-edit", status: "PENDING", createdAt: at(11), amountCents: 1_500, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 1_500 }] });
    const twoSlices = operation({
      id: "op-two",
      status: "FAILED",
      createdAt: at(12),
      amountCents: 2_500,
      allocationPlan: [
        { paymentTransactionId: "txn-b", amountCents: 2_000 },
        { paymentTransactionId: "txn-b", amountCents: 500, stripeKeySuffix: "refused1" },
      ],
    });
    expect(Object.fromEntries(openCardRefundOwedByTransaction(payment([cancellation, edit, twoSlices], [])))).toEqual({ "txn-a": 2_500, "txn-b": 2_500 });
  });

  it("names no charge for a closed row, a plan-less row or a superseded intent's row", () => {
    const closed = operation({ id: "op-closed", status: "SUCCEEDED", succeededAt: at(12), amountCents: 4_000, allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 4_000 }] });
    const planless = operation({ id: "op-planless", status: "PENDING", amountCents: 2_000 });
    const superseded = operation({ id: "op-r", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_x", status: "PENDING", amountCents: 6_000, paymentTransactionId: "txn-s" });
    // A superseded intent's row naming no charge reads as one plan-less slice; INV-PAY-150's hold-back owns it all the same.
    const supersededNoCharge = operation({ id: "op-r2", type: "REFUND_SUPERSEDED_PAYMENT", idempotencyKey: "refund_superseded_payment_pi_y", status: "PENDING", amountCents: 3_000 });
    // A closed row that never stored a plan owes nothing, so has nothing to place.
    const closedPlanless = operation({ id: "op-closed-planless", status: "SUCCEEDED", succeededAt: at(13), amountCents: 7_000 });
    const state = payment([closed, closedPlanless, planless, superseded, supersededNoCharge], []);
    expect(openCardRefundOwedByTransaction(state).size).toBe(0);
    // Review F2: the plan-less row is handed to the caller to place, alone (a superseded intent's row never is).
    expect(openPlanlessCardRefundUnsentCents(state)).toEqual([2_000]);
    // Each is still read by the per-operation figure: the plan-less and the superseded rows owe.
    expect(Object.fromEntries(openCardRefundOwedByOperation(state))).toEqual({ "op-planless": 2_000, "op-r": 6_000, "op-r2": 3_000 });
  });
});
