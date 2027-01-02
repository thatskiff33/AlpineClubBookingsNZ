// #4117 (`INV-PAY-128`): what an approved refund appeal has still to give back,
// as the refund-requests screen reads it - so "Refunded" is what went back.
import { describe, expect, it, vi } from "vitest";

import { readApprovedAppealEvidence, readApprovedAppealOutcomes, readMemberAppealOutcomes, readMemberRefundAppeals } from "@/lib/refund-appeal-outcome";
import { approvedAppealRefundedCents, memberAppealLines, refundAppealOutstandingLines } from "@/lib/refund-request-card-refund-copy";
import { DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER, NOTHING_LEFT_OWED_MARKER } from "@/lib/card-refund-repair-copy";
import { raisedDebtKey } from "@/lib/card-refund-part-repaid";
import { cardRefundPaidAnotherWayOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";
import { buildCardRefundFailedLaterRecoveryKey, buildCardRefundOwedAfterUndoRecoveryKey, buildCardRefundStillOwedRecoveryKey, buildOrganiserChildAppealRefundKey, buildRefundRequestRefundRecoveryIdempotencyKey } from "@/lib/payment-recovery-keys";

const AT = new Date("2026-06-20T00:00:05.000Z");
const MADE_AT = new Date("2026-06-20T00:00:01.000Z");

function operation(overrides: Record<string, unknown> = {}) {
  return {
    id: "op-1",
    type: "REFUND_BOOKING_MODIFICATION",
    status: "PENDING",
    attempts: 0,
    nextRetryAt: AT as Date | null,
    idempotencyKey: "refund_request_refund_rq-1",
    amountCents: 2_500,
    allocationPlan: [
      { paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: "re_made" },
      { paymentTransactionId: "txn-old", amountCents: 1_000, stripeKeySuffix: "refused1" },
    ],
    paymentTransactionId: null,
    createdAt: AT,
    succeededAt: null as Date | null,
    ...overrides,
  };
}

function db({
  refundRequests = [{ id: "rq-1", approvedAmountCents: 10_000 }] as Array<{ id: string; approvedAmountCents: number | null; createdAt?: Date; reviewedAt?: Date | null }>,
  operations = [operation()],
  amountCents = 10_000,
  refundedAmountCents = 1_500,
  audits = [] as Array<{ targetId: string; metadata: unknown; createdAt?: Date }>,
  tasks = [] as Array<{ occurrenceKey: string; status?: string; dismissalOutcome?: string | null; amountCents: number | null; raisedAmountCents?: number | null }>,
  refunds = [
    { stripeRefundId: "re_made", paymentTransactionId: "txn-new", amountCents: 1_500, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT },
  ] as Array<Record<string, unknown>>,
  answers = [] as Array<{ id: string; paymentRecoveryOperationId: string }>,
  dashboardRefundAnswers = [] as Array<Record<string, unknown>>,
} = {}) {
  return {
    payment: {
      findMany: vi.fn(async () => [
        {
          id: "p-1",
          booking: { refundRequests: refundRequests.map((request) => ({ createdAt: new Date("2026-06-19T00:00:00.000Z"), reviewedAt: null, ...request })) },
          status: "PARTIALLY_REFUNDED",
          amountCents,
          refundedAmountCents,
          dashboardRefundAnswers,
          recoveryOperations: operations,
          refunds,
        },
      ]),
    },
    auditLog: { findMany: vi.fn(async () => audits) },
    manualRefundTask: { findMany: vi.fn(async () => tasks.map((task) => ({ kind: "CANCELLED_BOOKING_HAND_BACK", status: "OPEN", ...task }))) },
    cardRefundDashboardAnswer: { findMany: vi.fn(async () => answers) },
  };
}

const approved = { id: "rq-1", status: "APPROVED", approvedAmountCents: 2_500, booking: { payment: { id: "p-1" } } };

describe("what the records support on an approved appeal", () => {
  const appeal = { ...approved, approvedAmountCents: 10_000 };
  const read = async (store: ReturnType<typeof db>) => (await readMemberAppealOutcomes(store as never, "p-1", [appeal])).get(appeal.id);
  // The door freezes a plan of exactly the row's amount (`plannedAmountCents`), so these rows' plans total theirs.
  const planOf = (amountCents: number) => [{ paymentTransactionId: "txn-new", amountCents }];
  const paidFor = (amountCents: number) => operation({ status: "SUCCEEDED", succeededAt: AT, amountCents, allocationPlan: planOf(amountCents) });
  const paid = paidFor(10_000);
  const failed = (id: string, madeByOperationId: string | null) => operation({
    id, idempotencyKey: buildCardRefundFailedLaterRecoveryKey(id), amountCents: 10_000,
    allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 10_000, madeByOperationId }],
  });
  const retry = failed("retry", paid.id);
  const repaid = { ...retry, status: "SUCCEEDED", succeededAt: AT };
  const again = failed("again", repaid.id);
  it("the census recognises every appeal retry, but not another refund on the same payment", async () => {
    const store = db({ operations: [paid, repaid, again, failed("separate", null)] });
    const { recoveryKeys } = await readApprovedAppealEvidence(store as never, [appeal]);
    expect(recoveryKeys.get(appeal.id)).toEqual([paid.idempotencyKey, repaid.idempotencyKey, again.idempotencyKey]);
  });
  it.each([undefined, null])("before maker tracking only an absent maker permits attribution (%s)", async (maker) => {
    const refundId = ["re", "early"].join("_");
    const slice = { paymentTransactionId: "txn-old", amountCents: 10_000 };
    const original = operation({ ...paid, allocationPlan: [{ ...slice, madeRefundId: refundId }] });
    const successor = operation({ ...failed(refundId, null), allocationPlan: [{ ...slice, madeByOperationId: maker }] });
    const refunds = [{ ...slice, stripeRefundId: refundId, status: "failed", createdAt: AT, stripeCreatedAt: AT }];
    expect(await read(db({ operations: [original, successor], refunds, refundedAmountCents: 0 }))).toMatchObject({
      refundedAmountCents: maker === null ? 10_000 : 0,
    });
  });
  it.each([
    ["failed later", [paid, retry], 0],
    ["paid again", [paid, repaid], 10_000],
    ["failed twice", [again, paid, repaid], 0],
    ["nothing left owed", [paid, repaid, { ...again, status: "SUCCEEDED", succeededAt: AT }], 10_000],
    ["another debt", [paid, failed("other", "other-row"), failed("unknown", null)], 10_000],
  ] as const)("%s", async (_state, operations, refundedAmountCents) => {
    expect(await read(db({ operations: [...operations], refunds: [], refundedAmountCents }))).toMatchObject({ refundedAmountCents, cardPendingAmountCents: 10_000 - refundedAmountCents });
  });
  it("a partial payment another way on the retry leaves only the unpaid rest out", async () => {
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(repaid.id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 7_000, raisedAmountCents: 10_000 }];
    // The first refund failed, so nothing of it stands beside what the close paid.
    expect(await read(db({ operations: [paid, repaid], tasks, refunds: [], refundedAmountCents: 0 }))).toMatchObject({ refundedAmountCents: 7_000, closedUnpaidAmountCents: 3_000 });
  });
  it("a part close on a failed refund carries the rest, even if its next refund fails again", async () => {
    const record = { id: "close", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(repaid.id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 3_000 };
    const rest = operation({ id: "rest", status: "SUCCEEDED", succeededAt: AT, idempotencyKey: buildCardRefundStillOwedRecoveryKey(record.id), amountCents: 7_000, allocationPlan: planOf(7_000) });
    const outstanding = operation({ ...failed("last", rest.id), amountCents: 7_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 7_000, madeByOperationId: rest.id }] });
    const store = db({ operations: [outstanding, rest, repaid, paid], tasks: [record], refunds: [], refundedAmountCents: 3_000 });
    expect(await read(store)).toMatchObject({ refundedAmountCents: 3_000, cardPendingAmountCents: 7_000, closedUnpaidAmountCents: 0 });
  });
  // The records say what a "Paid another way" close paid, so what they show paid decides, not the debts alone.
  describe("closed as paid another way, then read against what was paid", () => {
    const closeOf = (id: string, amountCents: number, raisedAmountCents = 10_000) =>
      ({ id: `close-${id}`, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents, raisedAmountCents });
    const slice = { paymentTransactionId: "txn-old", amountCents: 10_000 };
    const own = operation({ status: "SUCCEEDED", succeededAt: new Date("2026-06-21T00:00:00.000Z"), amountCents: 10_000, allocationPlan: [slice] });
    // `INV-PAY-142`: Stripe had made the refund before the close, and it then failed. Its row is raised held.
    const late = { ...slice, stripeRefundId: ["re", "late"].join("_"), createdAt: new Date("2026-06-22T00:00:00.000Z"), stripeCreatedAt: new Date("2026-06-20T00:00:06.000Z") };
    const held = { ...failed(late.stripeRefundId, own.id), status: "FAILED", attempts: 5, nextRetryAt: null };
    const failedLate = [{ ...late, status: "failed" }];

    it.each([10_000, 30_000])("paid in full by bank: the held row of a refund that then failed is not owed again (payment of %i)", async (amountCents) => {
      const store = db({ amountCents, refundedAmountCents: 10_000, operations: [own, held], tasks: [closeOf(own.id, 10_000)], refunds: failedLate });
      expect(await read(store)).toMatchObject({ refundedAmountCents: 10_000, cardPendingAmountCents: 0, unverifiedAmountCents: 0 });
    });
    it("paid in part and the rest kept: the rest is closed once, and not owed on the held row too", async () => {
      const store = db({ amountCents: 30_000, refundedAmountCents: 6_000, operations: [own, held], tasks: [closeOf(own.id, 6_000)], refunds: failedLate });
      expect(await read(store)).toMatchObject({ refundedAmountCents: 6_000, closedUnpaidAmountCents: 4_000, cardPendingAmountCents: 0, unverifiedAmountCents: 0 });
    });
    it("paid in part and the rest still owed: only the rest is owed, not the held row beside it", async () => {
      const rest = operation({ id: "rest", idempotencyKey: buildCardRefundStillOwedRecoveryKey(`close-${own.id}`), amountCents: 4_000, allocationPlan: [{ ...slice, amountCents: 4_000 }] });
      const store = db({ amountCents: 30_000, refundedAmountCents: 6_000, operations: [own, rest, held], tasks: [closeOf(own.id, 6_000, 6_000)], refunds: failedLate });
      expect(await read(store)).toMatchObject({ refundedAmountCents: 6_000, cardPendingAmountCents: 4_000, closedUnpaidAmountCents: 0, unverifiedAmountCents: 0 });
    });
    it("a part the card had made, not the bank, is owed again once it fails", async () => {
      const row = { ...own, allocationPlan: [{ ...slice, amountCents: 6_000, madeRefundId: late.stripeRefundId }, { paymentTransactionId: "txn-new", amountCents: 4_000, stripeKeySuffix: "refused1" }] };
      const again = operation({ ...held, amountCents: 6_000, allocationPlan: [{ ...slice, amountCents: 6_000, madeByOperationId: own.id }] });
      const store = db({ refundedAmountCents: 4_000, operations: [row, again], tasks: [closeOf(own.id, 4_000, 4_000)], refunds: [{ ...late, amountCents: 6_000, status: "failed" }] });
      expect(await read(store)).toMatchObject({ refundedAmountCents: 4_000, cardPendingAmountCents: 6_000, unverifiedAmountCents: 0 });
    });
    it("a close for what the cap left pays less than its row, so the rest has no refund recorded", async () => {
      const dead = { ...own, status: "FAILED", succeededAt: null, attempts: 5, nextRetryAt: null };
      expect(await read(db({ refundedAmountCents: 4_000, operations: [dead], refunds: [] }))).toMatchObject({ refundedAmountCents: 0, cardPendingAmountCents: 6_000, unverifiedAmountCents: 4_000 });
      const closed = db({ refundedAmountCents: 10_000, operations: [own], tasks: [closeOf(own.id, 6_000, 6_000)], refunds: [] });
      expect(await read(closed)).toMatchObject({ refundedAmountCents: 6_000, cardPendingAmountCents: 0, closedUnpaidAmountCents: 0, unverifiedAmountCents: 4_000 });
    });
    it("what a closed appeal no longer owes is left to the payment's next appeal", async () => {
      const older = operation({ id: "op-2", idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), amountCents: 10_000, allocationPlan: [{ ...slice, paymentTransactionId: "txn-two" }] });
      const store = db({
        amountCents: 20_000, refundedAmountCents: 10_000, operations: [own, held, older], tasks: [closeOf(own.id, 10_000)], refunds: failedLate,
        refundRequests: [appeal, { ...appeal, id: "rq-2", createdAt: new Date("2026-06-18T00:00:00.000Z") }],
      });
      const both = await readMemberAppealOutcomes(store as never, "p-1", [appeal, { ...appeal, id: "rq-2" }]);
      expect(both.get("rq-1")).toMatchObject({ refundedAmountCents: 10_000, cardPendingAmountCents: 0 });
      expect(both.get("rq-2")).toMatchObject({ refundedAmountCents: 0, cardPendingAmountCents: 10_000, unverifiedAmountCents: 0 });
    });
  });
  // ALP-1200 review: SUCCEEDED says a row has nothing more to send, not that it was paid.
  describe("a closed row counts only for what stands behind it", () => {
    const RAISED = new Date("2026-06-20T00:00:06.000Z");
    const PAID = new Date("2026-06-20T06:00:00.000Z");
    const CLOSED = new Date("2026-06-21T00:00:00.000Z");
    const LATER = new Date("2026-06-22T00:00:00.000Z");
    const idOf = (name: string) => ["re", name].join("_");
    const refund = (name: string, amountCents: number, over: Record<string, unknown> = {}) =>
      ({ stripeRefundId: idOf(name), paymentTransactionId: "txn-old", amountCents, status: "succeeded", createdAt: PAID, stripeCreatedAt: PAID, ...over });
    const slice = (amountCents: number, over: Record<string, unknown> = {}) => ({ paymentTransactionId: "txn-old", amountCents, ...over });
    type Row = ReturnType<typeof operation> & { lastError: string | null };
    const row = (over: Record<string, unknown> = {}): Row =>
      ({ lastError: null, ...operation({ status: "SUCCEEDED", createdAt: RAISED, succeededAt: CLOSED, amountCents: 10_000, allocationPlan: [slice(10_000)], ...over }) }) as Row;
    const dead = { status: "FAILED", succeededAt: null, attempts: 5, nextRetryAt: null };
    const laterRow = (name: string, maker: string, over: Record<string, unknown> = {}) =>
      row({ id: `later-${name}`, idempotencyKey: buildCardRefundFailedLaterRecoveryKey(idOf(name)), allocationPlan: [slice(10_000, { madeByOperationId: maker })], ...over });
    const outcome = async (over: Parameters<typeof db>[0], approvedAmountCents = 10_000) => {
      const request = { ...appeal, approvedAmountCents };
      const store = db({ refundRequests: [{ id: appeal.id, approvedAmountCents }], amountCents: 30_000, ...over });
      const { refundedAmountCents, cardPendingAmountCents, closedUnpaidAmountCents, unverifiedAmountCents } = (await readMemberAppealOutcomes(store as never, "p-1", [request])).get(appeal.id)!;
      return { refunded: refundedAmountCents, owed: cardPendingAmountCents, closedUnpaid: closedUnpaidAmountCents, noRecord: unverifiedAmountCents };
    };
    const REFUNDED = { refunded: 10_000, owed: 0, closedUnpaid: 0, noRecord: 0 };
    const NO_RECORD = { refunded: 0, owed: 0, closedUnpaid: 0, noRecord: 10_000 };
    const closeOf = (id: string, amountCents: number, raisedAmountCents: number) =>
      ({ id: `close-${id}`, kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents, raisedAmountCents });

    describe("finding 1: a debt the cap had cut down, then closed", () => {
      const fifty = { amountCents: 5_000, allocationPlan: [slice(5_000)] };
      const byHand = refund("hand", 9_000);
      const capped = { amountCents: 10_000, refundedAmountCents: 9_000, refunds: [byHand] };
      it("$50.00 approved with $10.00 left: $10.00 owed and $40.00 with no record while open; paying that $10.00 refunds only it", async () => {
        expect(await outcome({ ...capped, operations: [row({ ...fifty, ...dead })] }, 5_000)).toEqual({ refunded: 0, owed: 1_000, closedUnpaid: 0, noRecord: 4_000 });
        const closed = { ...capped, refundedAmountCents: 10_000, operations: [row(fifty)], tasks: [closeOf("op-1", 1_000, 1_000)] };
        expect(await outcome(closed, 5_000)).toEqual({ refunded: 1_000, owed: 0, closedUnpaid: 0, noRecord: 4_000 });
      });
      it("its twin, uncapped and paid in full another way, reads the whole $50.00", async () => {
        const closed = { refundedAmountCents: 5_000, refunds: [], operations: [row(fifty)], tasks: [closeOf("op-1", 5_000, 5_000)] };
        expect(await outcome(closed, 5_000)).toEqual({ refunded: 5_000, owed: 0, closedUnpaid: 0, noRecord: 0 });
      });
      it("two appeals of $50.00 with $60.00 left: each reads what its own close paid", async () => {
        const second = { ...appeal, id: "rq-2", approvedAmountCents: 5_000 };
        const older = row({ ...fifty, id: "op-2", idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), createdAt: AT });
        const store = db({
          amountCents: 20_000, refundedAmountCents: 20_000, refunds: [refund("hand", 14_000)], operations: [older, row(fifty)],
          tasks: [closeOf("op-1", 5_000, 5_000), closeOf("op-2", 1_000, 1_000)],
          refundRequests: [{ id: "rq-1", approvedAmountCents: 5_000 }, { id: "rq-2", approvedAmountCents: 5_000, createdAt: new Date("2026-06-18T00:00:00.000Z") }],
        });
        const both = await readMemberAppealOutcomes(store as never, "p-1", [{ ...appeal, approvedAmountCents: 5_000 }, second]);
        expect(both.get("rq-1")).toMatchObject({ refundedAmountCents: 5_000, unverifiedAmountCents: 0 });
        expect(both.get("rq-2")).toMatchObject({ refundedAmountCents: 1_000, unverifiedAmountCents: 4_000 });
      });
      it("closed by a developer's repair with nothing left on the payment: none of it has a record", async () => {
        const closed = { amountCents: 10_000, refundedAmountCents: 10_000, refunds: [refund("hand", 9_900)], operations: [row({ lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER })] };
        expect(await outcome(closed)).toEqual(NO_RECORD);
      });
      it("the same repair on two rows of $50.00, then one $50.00 refund: it pays the newer", async () => {
        const second = { ...appeal, id: "rq-2", approvedAmountCents: 5_000 };
        const repaired = { ...fifty, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER };
        const older = row({ ...repaired, id: "op-2", idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), createdAt: AT });
        const newer = row(repaired);
        const refundRequests = [{ id: "rq-1", approvedAmountCents: 5_000 }, { id: "rq-2", approvedAmountCents: 5_000, createdAt: new Date("2026-06-18T00:00:00.000Z") }];
        for (const [operations, requests] of [[[older, newer], refundRequests], [[newer, older], [...refundRequests].reverse()]] as const) {
          const store = db({ amountCents: 20_000, refundedAmountCents: 5_000, refunds: [refund("one", 5_000, { createdAt: LATER, stripeCreatedAt: LATER })], operations: [...operations], refundRequests: [...requests] });
          const both = await readMemberAppealOutcomes(store as never, "p-1", [{ ...appeal, approvedAmountCents: 5_000 }, second]);
          expect(both.get("rq-1")).toMatchObject({ refundedAmountCents: 5_000, unverifiedAmountCents: 0 });
          expect(both.get("rq-2")).toMatchObject({ refundedAmountCents: 0, unverifiedAmountCents: 5_000 });
        }
      });
      it("the same repair on a row whose first part was made: that part stands", async () => {
        const plan = [slice(6_000, { madeRefundId: idOf("first") }), slice(4_000, { paymentTransactionId: "txn-new" })];
        const closed = { refundedAmountCents: 6_000, refunds: [refund("first", 6_000)], operations: [row({ allocationPlan: plan, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER })] };
        expect(await outcome(closed)).toEqual({ refunded: 6_000, owed: 0, closedUnpaid: 0, noRecord: 4_000 });
      });
    });

    describe("finding 2: the refund behind a close fails", () => {
      const own = row({ allocationPlan: [slice(10_000, { madeRefundId: idOf("first") })], succeededAt: RAISED });
      const settled = laterRow("first", own.id, { createdAt: new Date("2026-06-20T03:00:00.000Z"), lastError: NOTHING_LEFT_OWED_MARKER });
      const first = refund("first", 10_000, { status: "failed", createdAt: RAISED, stripeCreatedAt: RAISED });
      it.each([["fails", "failed", NO_RECORD], ["is canceled", "canceled", NO_RECORD], ["is pending", "pending", REFUNDED], ["stands", "succeeded", REFUNDED]])(
        "\"Nothing left owed\" on a dashboard refund that %s", async (_case, status, expected) => {
          expect(await outcome({ operations: [own, settled], refunds: [first, refund("dashboard", 10_000, { status })], refundedAmountCents: 0 })).toEqual(expected);
        });
      it("and a new refund of exactly that amount, made since, pays it", async () => {
        const again = refund("again", 10_000, { createdAt: LATER, stripeCreatedAt: LATER });
        const refunds = [first, refund("dashboard", 10_000, { status: "failed" }), again];
        expect(await outcome({ operations: [own, settled], refunds, refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        expect(await outcome({ operations: [own, settled], refunds: [...refunds.slice(0, 2), { ...again, amountCents: 9_999 }], refundedAmountCents: 10_000 })).toEqual(NO_RECORD);
        expect(await outcome({ operations: [own, settled], refunds: [...refunds.slice(0, 2), { ...again, paymentTransactionId: "txn-new" }], refundedAmountCents: 10_000 })).toEqual(NO_RECORD);
      });
      it("but not one an officer has said paid none of the debts", async () => {
        const again = refund("again", 10_000, { createdAt: LATER, stripeCreatedAt: LATER });
        const dashboardRefundAnswers = [{ stripeRefundId: again.stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: null }];
        expect(await outcome({ operations: [own, settled], refunds: [first, again], refundedAmountCents: 10_000, dashboardRefundAnswers })).toEqual(NO_RECORD);
      });
      it("nor one another debt has used", async () => {
        const other = row({ id: "other", idempotencyKey: "cancel-row", createdAt: LATER, succeededAt: LATER, allocationPlan: [slice(10_000, { madeRefundId: idOf("again") })] });
        const again = refund("again", 10_000, { createdAt: LATER, stripeCreatedAt: LATER });
        expect(await outcome({ operations: [own, settled, other], refunds: [first, again], refundedAmountCents: 10_000 })).toEqual(NO_RECORD);
      });
      it("one refund stands behind one debt: two closed on nothing read one paid", async () => {
        const closed = row({ allocationPlan: [slice(5_000), slice(5_000)], lastError: NOTHING_LEFT_OWED_MARKER });
        expect(await outcome({ operations: [closed], refunds: [refund("one", 5_000, { createdAt: LATER, stripeCreatedAt: LATER })], refundedAmountCents: 5_000 })).toEqual({ refunded: 5_000, owed: 0, closedUnpaid: 0, noRecord: 5_000 });
      });
      it.each([["marked with it", { madeRefundId: idOf("own") }], ["not marked", {}]])("an ordinary close, its slice %s, whose refund failed with no debt raised for it (before #4104)", async (_case, mark) => {
        const closed = row({ allocationPlan: [slice(10_000, mark)] });
        expect(await outcome({ operations: [closed], refunds: [refund("own", 10_000, { status: "failed" })], refundedAmountCents: 0 })).toEqual(NO_RECORD);
        expect(await outcome({ operations: [closed], refunds: [refund("own", 10_000)], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
      });
      it.each([
        ["of another amount", { amountCents: 9_000 }],
        ["on another charge", { paymentTransactionId: "txn-new" }],
        ["made before the row was raised", { stripeCreatedAt: new Date("2026-06-20T00:00:05.000Z") }],
        ["made after it closed", { stripeCreatedAt: LATER }],
      ])("a failed refund %s is not an ordinary closed row's, so the row keeps its amount", async (_case, over) => {
        expect(await outcome({ operations: [row()], refunds: [refund("else", 10_000, { status: "failed", ...over })], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
      });
      it("nor is one that another row is marked with, or was sent again for", async () => {
        const failed = refund("else", 10_000, { status: "failed" });
        const marked = row({ id: "other", idempotencyKey: "cancel-row", createdAt: AT, allocationPlan: [slice(10_000, { madeRefundId: failed.stripeRefundId })] });
        const sentAgain = row({ id: "other", idempotencyKey: "cancel-row", createdAt: AT, allocationPlan: [slice(10_000, { failedRefundIds: [failed.stripeRefundId] })] });
        for (const other of [marked, sentAgain]) expect(await outcome({ operations: [row(), other], refunds: [failed], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
      });
      it("one failed refund counts against one of two equal debts", async () => {
        const closed = row({ allocationPlan: [slice(5_000), slice(5_000)] });
        expect(await outcome({ operations: [closed], refunds: [refund("one", 5_000, { status: "failed" })], refundedAmountCents: 5_000 })).toEqual({ refunded: 5_000, owed: 0, closedUnpaid: 0, noRecord: 5_000 });
      });
      it("Stripe was asked at the approval, before the row was written, and that refund failed", async () => {
        const refundRequests = [{ id: appeal.id, approvedAmountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }];
        const early = refund("inline", 10_000, { status: "failed", createdAt: MADE_AT, stripeCreatedAt: MADE_AT });
        expect(await outcome({ refundRequests, operations: [row()], refunds: [early], refundedAmountCents: 0 })).toEqual(NO_RECORD);
      });
      it("a debt moved to a row of its own by an undone match is read there, once", async () => {
        const undone = row({ allocationPlan: [slice(10_000, { owedAgain: true })], lastError: NOTHING_LEFT_OWED_MARKER });
        const carried = row({ ...dead, id: "carried", idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("ans9") });
        const read = (next: Row, refunds: Array<Record<string, unknown>>) => outcome({ operations: [undone, next], refunds, refundedAmountCents: 0, answers: [{ id: "ans9", paymentRecoveryOperationId: undone.id }] });
        expect(await read(carried, [])).toEqual({ refunded: 0, owed: 10_000, closedUnpaid: 0, noRecord: 0 });
        expect(await read({ ...carried, status: "SUCCEEDED", succeededAt: LATER }, [refund("carried", 10_000)])).toEqual(REFUNDED);
      });
      it("and its own row's other slice keeps the refund that paid it", async () => {
        const undone = row({ allocationPlan: [slice(5_000, { owedAgain: true }), slice(5_000)], lastError: NOTHING_LEFT_OWED_MARKER });
        const carried = row({ ...dead, id: "carried", createdAt: new Date("2026-06-23T00:00:00.000Z"), amountCents: 5_000, allocationPlan: [slice(5_000)], idempotencyKey: buildCardRefundOwedAfterUndoRecoveryKey("ans9") });
        const refunds = [refund("since", 5_000, { createdAt: LATER, stripeCreatedAt: LATER })];
        expect(await outcome({ operations: [undone, carried], refunds, refundedAmountCents: 5_000, answers: [{ id: "ans9", paymentRecoveryOperationId: undone.id }] })).toEqual({ refunded: 5_000, owed: 5_000, closedUnpaid: 0, noRecord: 0 });
      });
      it("nor one made before the debt was raised", async () => {
        const before = refund("before", 10_000, { createdAt: AT, stripeCreatedAt: AT });
        expect(await outcome({ operations: [row({ lastError: NOTHING_LEFT_OWED_MARKER })], refunds: [before], refundedAmountCents: 10_000 })).toEqual(NO_RECORD);
      });
      it("a developer's repair of a row with one part standing, one failed and raised again, one never sent: each is counted once", async () => {
        const plan = [slice(3_000, { madeRefundId: idOf("late") }), slice(3_000, { madeRefundId: idOf("stands") }), slice(4_000)];
        const again = laterRow("late", "op-1", { ...dead, createdAt: LATER, amountCents: 3_000, allocationPlan: [slice(3_000, { madeByOperationId: "op-1" })] });
        const refunds = [refund("late", 3_000, { status: "failed" }), refund("stands", 3_000)];
        const closed = row({ allocationPlan: plan, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
        expect(await outcome({ operations: [closed, again], refunds, refundedAmountCents: 3_000 })).toEqual({ refunded: 3_000, owed: 3_000, closedUnpaid: 0, noRecord: 4_000 });
      });
      describe("with $60.00 of it made at the approval", () => {
        const inline = {
          refundRequests: [{ id: appeal.id, approvedAmountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }],
          audits: [{ targetId: appeal.id, metadata: null, createdAt: AT }],
        };
        const plan = [slice(6_000), slice(4_000, { paymentTransactionId: "txn-new" })];
        it("an earlier try at that $60.00 which failed is not a missing refund", async () => {
          const refunds = [refund("tried", 6_000, { status: "failed" }), refund("now", 6_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })];
          expect(await outcome({ ...inline, operations: [row({ allocationPlan: plan })], refunds, refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        });
        it("a row with no plan, closed by a developer's repair, has only the other $40.00 with no record", async () => {
          const closed = row({ allocationPlan: null, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
          const refunds = [refund("now", 6_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })];
          expect(await outcome({ ...inline, operations: [closed], refunds, refundedAmountCents: 6_000 })).toEqual({ refunded: 6_000, owed: 0, closedUnpaid: 0, noRecord: 4_000 });
          const byHand = refund("hand", 4_000, { createdAt: LATER, stripeCreatedAt: LATER });
          expect(await outcome({ ...inline, operations: [closed], refunds: [...refunds, byHand], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        });
        it("the same with exactly half made: that half does not stand behind the other", async () => {
          const closed = row({ allocationPlan: null, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
          const refunds = [refund("now", 5_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })];
          expect(await outcome({ ...inline, operations: [closed], refunds, refundedAmountCents: 5_000 })).toEqual({ refunded: 5_000, owed: 0, closedUnpaid: 0, noRecord: 5_000 });
        });
        it("and failed later, raised on a row of its own: a developer's repair of the rest reads $40.00 with no record", async () => {
          const refunds = [refund("now", 6_000, { status: "failed", createdAt: MADE_AT, stripeCreatedAt: MADE_AT })];
          const again = laterRow("now", "op-1", { ...dead, createdAt: LATER, amountCents: 6_000, allocationPlan: [slice(6_000, { madeByOperationId: "op-1" })] });
          expect(await outcome({ ...inline, operations: [row({ allocationPlan: plan, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER }), again], refunds, refundedAmountCents: 0 })).toEqual({ refunded: 0, owed: 6_000, closedUnpaid: 0, noRecord: 4_000 });
        });
      });
    });

    describe("finding 3: a part close on a row that holds the whole plan", () => {
      const refundRequests = [{ id: appeal.id, approvedAmountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }];
      const audits = [{ targetId: appeal.id, metadata: null, createdAt: AT }];
      const atOnce = refund("now", 6_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT });
      const plan = [slice(6_000), slice(4_000, { paymentTransactionId: "txn-new" })];
      const base = { refundRequests, audits, refunds: [atOnce] };
      const rest = (over: Record<string, unknown>) => row({ id: "rest", idempotencyKey: buildCardRefundStillOwedRecoveryKey("close-op-1"), createdAt: CLOSED, amountCents: 6_000, allocationPlan: [slice(6_000)], ...over });
      it("while open, only the $40.00 is owed", async () => {
        expect(await outcome({ ...base, refundedAmountCents: 6_000, operations: [row({ ...dead, allocationPlan: plan })] })).toEqual({ refunded: 6_000, owed: 4_000, closedUnpaid: 0, noRecord: 0 });
      });
      it("the missing $40.00 paid and the club keeps the row's other $60.00: all $100.00 went back", async () => {
        expect(await outcome({ ...base, refundedAmountCents: 10_000, operations: [row({ allocationPlan: plan })], tasks: [closeOf("op-1", 4_000, 10_000)] })).toEqual(REFUNDED);
      });
      it("or the row's other $60.00 is carried as still owed: all $100.00 went back", async () => {
        expect(await outcome({ ...base, refundedAmountCents: 10_000, operations: [row({ allocationPlan: plan }), rest(dead)], tasks: [closeOf("op-1", 4_000, 4_000)] })).toEqual(REFUNDED);
      });
      it("its twin, where nothing was made at once: the $60.00 is closed unpaid, or owed", async () => {
        const none = { ...base, refunds: [], refundedAmountCents: 4_000 };
        expect(await outcome({ ...none, operations: [row({ allocationPlan: plan })], tasks: [closeOf("op-1", 4_000, 10_000)] })).toEqual({ refunded: 4_000, owed: 0, closedUnpaid: 6_000, noRecord: 0 });
        expect(await outcome({ ...none, operations: [row({ allocationPlan: plan }), rest(dead)], tasks: [closeOf("op-1", 4_000, 4_000)] })).toEqual({ refunded: 4_000, owed: 6_000, closedUnpaid: 0, noRecord: 0 });
      });
      it("a carried rest then closed by an ordinary success counts beside the close, with a plan or none", async () => {
        for (const allocationPlan of [[slice(6_000)], null]) {
          expect(await outcome({ refundRequests, audits, refunds: [], refundedAmountCents: 10_000, operations: [row({ allocationPlan: plan }), rest({ succeededAt: LATER, allocationPlan })], tasks: [closeOf("op-1", 4_000, 4_000)] })).toEqual(REFUNDED);
        }
      });
      it("and one whose own refund failed with no debt raised for it does not", async () => {
        const refunds = [refund("rest", 6_000, { status: "failed", createdAt: CLOSED, stripeCreatedAt: CLOSED })];
        expect(await outcome({ refundRequests, audits, refunds, refundedAmountCents: 4_000, operations: [row({ allocationPlan: plan }), rest({ succeededAt: LATER })], tasks: [closeOf("op-1", 4_000, 4_000)] })).toEqual({ refunded: 4_000, owed: 0, closedUnpaid: 0, noRecord: 6_000 });
      });
    });

    describe("finding 4: a row queued with no plan, which closed for less than its amount", () => {
      const short = { allocationPlan: [slice(4_000)] };
      const sent = refund("sent", 4_000);
      it.each([["closed", {}], ["still open", dead]])("the runner planned $40.00 of $100.00: the row, %s, reads $60.00 with no record", async (_case, over) => {
        expect(await outcome({ operations: [row({ ...short, ...over })], refunds: [sent], refundedAmountCents: 4_000 })).toEqual({ refunded: 4_000, owed: 0, closedUnpaid: 0, noRecord: 6_000 });
      });
      it("its twin, where Stripe had made that $60.00 at the approval or an officer refunded exactly it since, reads $100.00", async () => {
        const inline = {
          refundRequests: [{ id: appeal.id, approvedAmountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }],
          audits: [{ targetId: appeal.id, metadata: null, createdAt: AT }],
          operations: [row(short)], refundedAmountCents: 10_000,
        };
        expect(await outcome({ ...inline, refunds: [sent, refund("now", 6_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })] })).toEqual(REFUNDED);
        // No more than the plan leaves out: a larger refund made at the approval is not its part.
        expect(await outcome({ ...inline, refunds: [sent, refund("now", 6_001, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })] })).toEqual({ refunded: 4_000, owed: 0, closedUnpaid: 0, noRecord: 6_000 });
        const since = refund("since", 6_000, { paymentTransactionId: "txn-new", createdAt: LATER, stripeCreatedAt: LATER });
        expect(await outcome({ operations: [row(short)], refunds: [sent, since], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
      });
      it("one older than the row does not pay what its plan leaves out", async () => {
        const before = refund("before", 6_000, { createdAt: AT, stripeCreatedAt: AT });
        expect(await outcome({ operations: [row(short)], refunds: [sent, before], refundedAmountCents: 10_000 })).toEqual({ refunded: 4_000, owed: 0, closedUnpaid: 0, noRecord: 6_000 });
      });
      it("$30.00 planned, its refund not recorded, and $60.00 made at the approval: only the last $10.00 has no record", async () => {
        const inline = {
          refundRequests: [{ id: appeal.id, approvedAmountCents: 10_000, reviewedAt: new Date("2026-06-20T00:00:00.000Z") }],
          audits: [{ targetId: appeal.id, metadata: null, createdAt: AT }],
        };
        const refunds = [refund("now", 6_000, { createdAt: MADE_AT, stripeCreatedAt: MADE_AT })];
        expect(await outcome({ ...inline, operations: [row({ allocationPlan: [slice(3_000)] })], refunds, refundedAmountCents: 9_000 })).toEqual({ refunded: 9_000, owed: 0, closedUnpaid: 0, noRecord: 1_000 });
      });
      it("with no plan stored, closed by a developer's repair: a refund of exactly it since, on any charge, pays it", async () => {
        const closed = row({ allocationPlan: null, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER });
        const since = refund("since", 10_000, { createdAt: LATER, stripeCreatedAt: LATER });
        expect(await outcome({ operations: [closed], refunds: [since], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        expect(await outcome({ operations: [closed], refunds: [{ ...since, amountCents: 9_999 }], refundedAmountCents: 9_999 })).toEqual(NO_RECORD);
      });
      it("with no plan stored, every cent the payment gave back is another refund's: none of it was sent", async () => {
        const used = refund("used", 30_000, { createdAt: AT, stripeCreatedAt: AT });
        expect(await outcome({ operations: [row({ allocationPlan: null })], refunds: [used], refundedAmountCents: 30_000 })).toEqual(NO_RECORD);
      });
      it("its twins, a row closed before plans were kept: its own refunds are recorded, or the payment's total holds money no record explains", async () => {
        const closed = row({ allocationPlan: null });
        expect(await outcome({ operations: [closed], refunds: [refund("a", 7_000), refund("b", 3_000, { paymentTransactionId: "txn-new" })], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        expect(await outcome({ operations: [closed], refunds: [], refundedAmountCents: 10_000 })).toEqual(REFUNDED);
        expect(await outcome({ operations: [closed], refunds: [refund("a", 7_000)], refundedAmountCents: 9_000 })).toEqual({ refunded: 9_000, owed: 0, closedUnpaid: 0, noRecord: 1_000 });
      });
    });

    describe("a group organiser's row, whose refund names no transaction here", () => {
      const organiser = (over: Record<string, unknown> = {}) => row({ idempotencyKey: buildOrganiserChildAppealRefundKey(appeal.id), allocationPlan: null, ...over });
      it("made on the organiser's card, it counts whole", async () => {
        expect(await outcome({ operations: [organiser()], refunds: [refund("group", 10_000, { paymentTransactionId: null })], refundedAmountCents: 0 })).toEqual(REFUNDED);
        expect(await outcome({ operations: [organiser()], refunds: [], refundedAmountCents: 0 })).toEqual(REFUNDED);
      });
      it("closed by a bank payment of the whole amount, it counts whole", async () => {
        expect(await outcome({ operations: [organiser()], refunds: [], refundedAmountCents: 0, tasks: [closeOf("op-1", 10_000, 10_000)] })).toEqual(REFUNDED);
      });
      it("open again after its refund failed, it is owed", async () => {
        expect(await outcome({ operations: [organiser(dead)], refunds: [], refundedAmountCents: 0 })).toEqual({ refunded: 0, owed: 10_000, closedUnpaid: 0, noRecord: 0 });
      });
    });

    it.each([
      ["an ordinary success, its slice not marked", {}, [refund("own", 10_000)]],
      ["an ordinary success with no refund recorded, which proves nothing either way", {}, []],
      ["a slice marked with a refund that is not recorded here", { allocationPlan: [slice(10_000, { madeRefundId: idOf("gone") })] }, []],
      ["\"Nothing left owed\", its slice marked with the dashboard refund that paid it", { allocationPlan: [slice(10_000, { madeRefundId: idOf("own") })], lastError: NOTHING_LEFT_OWED_MARKER }, [refund("own", 10_000)]],
      ["closed with other words in its last error", { lastError: "Something else" }, []],
    ])("really paid: %s", async (_case, over, refunds) => {
      expect(await outcome({ operations: [row(over)], refunds, refundedAmountCents: 10_000 })).toEqual(REFUNDED);
    });
    it("really paid twice: a full close, then the same refund by card as well", async () => {
      const closed = { operations: [row()], tasks: [closeOf("op-1", 10_000, 10_000)], refunds: [refund("own", 10_000)], refundedAmountCents: 20_000 };
      expect(await outcome(closed)).toEqual(REFUNDED);
    });
  });
  it.each([0, 7_000])("the approval planned %i cents and never arranged the rest", async (cardRefundPlannedCents) => {
    const audits = [{ targetId: appeal.id, metadata: { cardRefundPlannedCents, bankTransferCents: 0 } }];
    const store = db({ operations: cardRefundPlannedCents ? [paidFor(cardRefundPlannedCents)] : [], audits });
    expect(await read(store)).toMatchObject({ refundedAmountCents: cardRefundPlannedCents, unverifiedAmountCents: 10_000 - cardRefundPlannedCents });
  });
  it("an older Internet Banking approval with no task proves no bank refund", async () => {
    const store = db({ operations: [] });
    expect(await read(store)).toMatchObject({ refundedAmountCents: 0, unverifiedAmountCents: 10_000 });
    const officer = await readApprovedAppealOutcomes(store as never, [appeal]);
    expect(refundAppealOutstandingLines(officer.get(appeal.id)!, String)).toEqual([
      "10000 of the approved amount has no refund recorded against this appeal. A refund made another way does not show here. Check Stripe, Xero and the bank records before paying it.",
    ]);
  });
  describe("a card refund Stripe made during the approval, which its row does not hold (before ALP-921)", () => {
    const ASKED = new Date("2026-06-19T12:00:00.000Z");
    const CLAIMED = new Date("2026-06-20T00:00:00.500Z");
    const ANSWERED = new Date("2026-06-20T00:00:06.000Z");
    const refundId = (name: string) => ["re", name].join("_");
    const made = (name: string, over: Record<string, unknown> = {}) => ({ stripeRefundId: refundId(name), paymentTransactionId: "txn-old", amountCents: 10_000, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT, ...over });
    const approval = (over: Record<string, unknown> = {}) => ({
      operations: [] as ReturnType<typeof operation>[],
      refundRequests: [{ id: appeal.id, approvedAmountCents: 10_000, createdAt: ASKED, reviewedAt: CLAIMED }],
      audits: [{ targetId: appeal.id, metadata: { bankTransferCents: 0 }, createdAt: ANSWERED }],
      refunds: [made("inline")] as Array<Record<string, unknown>>,
      refundedAmountCents: 10_000,
      ...over,
    });
    const REFUNDED = { refundedAmountCents: 10_000, unverifiedAmountCents: 0 };
    const UNPROVEN = { refundedAmountCents: 0, unverifiedAmountCents: 10_000 };

    it("is this appeal's, whatever its audit says of the parts", async () => {
      expect(await read(db(approval()))).toMatchObject(REFUNDED);
    });
    it("is made in as many parts as Stripe took", async () => {
      const refunds = [made("a", { amountCents: 6_000 }), made("b", { amountCents: 4_000, paymentTransactionId: "txn-new" })];
      expect(await read(db(approval({ refunds })))).toMatchObject(REFUNDED);
    });
    it("with its bank part beside it, each counts once", async () => {
      const tasks = [{ occurrenceKey: "refund-request-hand-back:rq-1", status: "OPEN", amountCents: 7_000 }];
      const audits = [{ targetId: appeal.id, metadata: { bankTransferCents: 7_000 }, createdAt: ANSWERED }];
      const store = db(approval({ audits, refunds: [made("inline", { amountCents: 3_000 })], tasks, refundedAmountCents: 3_000 }));
      expect(await read(store)).toMatchObject({ refundedAmountCents: 3_000, bankOrCashOwedAmountCents: 7_000, unverifiedAmountCents: 0 });
    });
    it("a refund for more than its bank part leaves is not its card part", async () => {
      const tasks = [{ occurrenceKey: "refund-request-hand-back:rq-1", status: "OPEN", amountCents: 7_000 }];
      const audits = [{ targetId: appeal.id, metadata: { bankTransferCents: 7_000 }, createdAt: ANSWERED }];
      expect(await read(db(approval({ audits, tasks, refunds: [made("other", { amountCents: 5_000 })] })))).toMatchObject({ refundedAmountCents: 0, unverifiedAmountCents: 3_000 });
    });
    it.each([
      ["made before the approval", { stripeCreatedAt: new Date("2026-06-19T23:59:59.000Z") }],
      ["made after it", { stripeCreatedAt: new Date("2026-06-20T00:00:07.000Z") }],
      ["for more than was approved", { amountCents: 10_001 }],
      ["that Stripe failed, with no debt raised for it", { status: "failed" }],
    ])("a refund %s proves nothing", async (_case, over) => {
      expect(await read(db(approval({ refunds: [made("inline", over)] })))).toMatchObject(UNPROVEN);
    });
    it.each([
      ["the claim", { refundRequests: [{ id: "rq-1", approvedAmountCents: 10_000, reviewedAt: null }] }],
      ["the audit", { audits: [] }],
    ])("without %s there is no window to read, so nothing is proved", async (_part, over) => {
      expect(await read(db(approval(over)))).toMatchObject(UNPROVEN);
    });
    it("a refund another card refund row made is not this appeal's too", async () => {
      const other = operation({ id: "cancel", idempotencyKey: "cancel-row", status: "SUCCEEDED", succeededAt: ANSWERED, createdAt: CLAIMED, amountCents: 10_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 10_000, madeRefundId: refundId("inline") }] });
      expect(await read(db(approval({ operations: [other] })))).toMatchObject(UNPROVEN);
    });
    it("two appeals never count one refund twice", async () => {
      const second = { ...appeal, id: "rq-2" };
      const store = db(approval({
        refundRequests: [appeal, second].map(({ id }) => ({ id, approvedAmountCents: 10_000, reviewedAt: CLAIMED })),
        audits: [appeal, second].map(({ id }) => ({ targetId: id, metadata: { bankTransferCents: 0 }, createdAt: ANSWERED })),
      }));
      const outcomes = await readMemberAppealOutcomes(store as never, "p-1", [appeal, second]);
      expect([outcomes.get("rq-1"), outcomes.get("rq-2")]).toMatchObject([REFUNDED, UNPROVEN]);
    });
    describe("approved before #846, when Stripe was asked before the claim", () => {
      const EARLIER = { stripeCreatedAt: new Date("2026-06-19T23:59:57.000Z") };
      const early = (refunds: Array<Record<string, unknown>>, metadata: unknown = null) => db(approval({ refunds, audits: [{ targetId: appeal.id, metadata, createdAt: ANSWERED }] }));
      it("refunds since the member asked that are exactly what was approved are this appeal's", async () => {
        expect(await read(early([made("a", { ...EARLIER, amountCents: 6_000 }), made("b", { ...EARLIER, amountCents: 4_000 })]))).toMatchObject(REFUNDED);
      });
      it("a refund made while it waited does not make up what the approval's own refund left", async () => {
        expect(await read(early([made("other", { ...EARLIER, amountCents: 4_000 }), made("own", { amountCents: 6_000 })]))).toMatchObject({ refundedAmountCents: 6_000, unverifiedAmountCents: 4_000 });
      });
      it("the approval's own refund is taken before one made while it waited", async () => {
        const refunds = [made("other", EARLIER), made("own", { status: "failed" })];
        const store = db(approval({ refunds, operations: [failed(refundId("own"), null)], audits: [{ targetId: appeal.id, metadata: null, createdAt: ANSWERED }] }));
        expect((await readApprovedAppealEvidence(store as never, [appeal])).recoveryKeys.get(appeal.id)).toHaveLength(1);
      });
      it.each([
        ["not exactly what was approved", [made("inline", { ...EARLIER, amountCents: 9_000 })], null],
        ["made before the member asked", [made("inline", { stripeCreatedAt: new Date("2026-06-19T11:59:59.000Z") })], null],
        ["from an approval that recorded its parts", [made("inline", EARLIER)], { bankTransferCents: 0 }],
      ])("a refund %s proves nothing", async (_case, refunds, metadata) => {
        expect(await read(early(refunds, metadata))).toMatchObject(UNPROVEN);
      });
    });
    describe("where Stripe made part at once and its row holds the rest", () => {
      const rest = (allocationPlan: unknown) => operation({ status: "SUCCEEDED", succeededAt: new Date("2026-06-20T01:00:00.000Z"), createdAt: ANSWERED, amountCents: 4_000, allocationPlan });
      const parts = [made("now", { amountCents: 6_000 }), made("retry", { amountCents: 4_000, paymentTransactionId: "txn-new", stripeCreatedAt: new Date("2026-06-20T00:30:00.000Z") })];
      it.each([["naming its own slice", [{ paymentTransactionId: "txn-new", amountCents: 4_000 }]], ["with no plan", null]])("%s, both count", async (_shape, plan) => {
        expect(await read(db(approval({ operations: [rest(plan)], refunds: parts })))).toMatchObject(REFUNDED);
      });
      it.each([["no row", null], ["this appeal's row", "op-1"]])("the part made at once, failed later with %s as its maker, is owed under this appeal, then refunded once paid again", async (_case, madeByOperationId) => {
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId }] });
        const own = rest([{ paymentTransactionId: "txn-new", amountCents: 4_000 }]);
        const refunds = [{ ...parts[0], status: "failed" }, parts[1]];
        const store = db(approval({ operations: [own, owed], refunds, refundedAmountCents: 4_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 4_000, cardPendingAmountCents: 6_000, unverifiedAmountCents: 0 });
        expect(await read(db(approval({ operations: [own, { ...owed, status: "SUCCEEDED", succeededAt: AT }], refunds })))).toMatchObject({ ...REFUNDED, cardPendingAmountCents: 0 });
      });
      it("its row closed as paid another way: the part made at once counts while it stands, and is owed once it fails", async () => {
        const own = rest([{ paymentTransactionId: "txn-new", amountCents: 4_000 }]);
        const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey(own.id, { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 4_000, raisedAmountCents: 4_000 }];
        expect(await read(db(approval({ operations: [own], refunds: [parts[0]], tasks })))).toMatchObject(REFUNDED);
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const store = db(approval({ operations: [own, owed], refunds: [{ ...parts[0], status: "failed" }], tasks, refundedAmountCents: 4_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 4_000, cardPendingAmountCents: 6_000, unverifiedAmountCents: 0 });
      });
      it("the part made at once, failed later with another row as its maker, is not this appeal's", async () => {
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: "other-row" }] });
        const store = db(approval({ operations: [rest([{ paymentTransactionId: "txn-new", amountCents: 4_000 }]), owed], refunds: [{ ...parts[0], status: "failed" }, parts[1]], refundedAmountCents: 4_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 4_000, cardPendingAmountCents: 0, unverifiedAmountCents: 6_000 });
      });
      const WHOLE = [{ paymentTransactionId: "txn-old", amountCents: 6_000 }, { paymentTransactionId: "txn-new", amountCents: 4_000 }];
      it.each([["naming both parts", WHOLE], ["with no plan", null]])("a dead row for the whole amount, %s, still owes only the rest", async (_shape, allocationPlan) => {
        const whole = operation({ status: "FAILED", attempts: 5, nextRetryAt: null, createdAt: ANSWERED, amountCents: 10_000, allocationPlan });
        const store = db(approval({ operations: [whole], refunds: [parts[0]], refundedAmountCents: 6_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 6_000, cardPendingAmountCents: 4_000, unverifiedAmountCents: 0 });
      });
      it.each([
        ["stands, the row owes only the rest", "succeeded", 6_000, 4_000],
        ["failed later, the appeal owes each cent once", "failed", 0, 10_000],
      ])("a payment with money to spare: where the part made at once %s", async (_case, status, refundedAmountCents, cardPendingAmountCents) => {
        const whole = operation({ status: "FAILED", attempts: 5, nextRetryAt: null, createdAt: ANSWERED, amountCents: 10_000, allocationPlan: WHOLE });
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const store = db(approval({ operations: status === "failed" ? [whole, owed] : [whole], refunds: [{ ...parts[0], status }], refundedAmountCents }));
        store.payment.findMany.mockResolvedValueOnce([{ ...(await store.payment.findMany())[0], amountCents: 30_000 }]);
        expect(await read(store)).toMatchObject({ refundedAmountCents, cardPendingAmountCents, unverifiedAmountCents: 0 });
      });
      it("two parts failed later, one still retrying: each is said on its own line", async () => {
        const stopped = operation({ ...failed(refundId("now"), "op-1"), amountCents: 6_000, status: "FAILED", attempts: 5, nextRetryAt: null, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: "op-1" }] });
        const retrying = operation({ ...failed(refundId("retry"), "op-1"), amountCents: 4_000, allocationPlan: [{ paymentTransactionId: "txn-new", amountCents: 4_000, madeByOperationId: "op-1" }] });
        const store = db({ operations: [paid, stopped, retrying], refunds: [], refundedAmountCents: 0 });
        const outcome = (await readApprovedAppealOutcomes(store as never, [appeal])).get(appeal.id)!;
        expect(outcome).toMatchObject({ cardRefundState: "retrying", cardRefundOwedCents: 10_000, cardRefundStoppedCents: 6_000 });
        expect(refundAppealOutstandingLines(outcome, String)).toEqual([
          "4000 of the card refund is queued for retry.",
          "6000 of the card refund is still owed, and is not being retried.",
        ]);
      });
      it("a row with nothing left to send is not what is being retried", async () => {
        const stopped = operation({ ...failed(refundId("now"), null), amountCents: 6_000, status: "FAILED", attempts: 5, nextRetryAt: null, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const sent = { ...rest([{ paymentTransactionId: "txn-new", amountCents: 4_000 }]), status: "PENDING", succeededAt: null };
        const store = db(approval({ operations: [sent, stopped], refunds: [{ ...parts[0], status: "failed" }, parts[1]], refundedAmountCents: 4_000 }));
        const outcome = (await readApprovedAppealOutcomes(store as never, [appeal])).get(appeal.id)!;
        expect(outcome).toMatchObject({ cardRefundState: "dead", cardRefundStoppedCents: 0 });
        expect(refundAppealOutstandingLines(outcome, String)).toEqual(["6000 of the card refund is still owed, and is not being retried."]);
      });
      it("what the cap cuts off beyond the part made at once has no refund recorded", async () => {
        const whole = operation({ status: "FAILED", attempts: 5, nextRetryAt: null, createdAt: ANSWERED, amountCents: 10_000, allocationPlan: WHOLE });
        const store = db(approval({ operations: [whole], refunds: [parts[0]], refundedAmountCents: 9_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 6_000, cardPendingAmountCents: 1_000, unverifiedAmountCents: 3_000 });
      });
      it("a part of its whole row made at once, failed later with no maker, is this appeal's debt and counts no money twice", async () => {
        const whole = operation({ status: "SUCCEEDED", succeededAt: AT, createdAt: ANSWERED, amountCents: 10_000, allocationPlan: WHOLE });
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const store = db(approval({ operations: [whole, owed], refunds: [{ ...parts[0], status: "failed" }], refundedAmountCents: 4_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 4_000, cardPendingAmountCents: 6_000, unverifiedAmountCents: 0 });
        expect((await readApprovedAppealEvidence(store as never, [appeal])).recoveryKeys.get(appeal.id)).toEqual([whole.idempotencyKey, owed.idempotencyKey]);
      });
      it.each([["open", "FAILED", 4_000], ["closed", "SUCCEEDED", 7_000]])("a part of its %s row failed later: the balance cap is read against each cent once", async (_state, status, refundedCents) => {
        const whole = operation({ status, attempts: 5, nextRetryAt: null, succeededAt: status === "SUCCEEDED" ? AT : null, createdAt: ANSWERED, amountCents: 10_000, allocationPlan: WHOLE });
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const store = db(approval({ operations: [whole, owed], refunds: [{ ...parts[0], status: "failed" }], refundedAmountCents: refundedCents }));
        expect(await read(store)).toMatchObject(status === "FAILED"
          ? { cardPendingAmountCents: 6_000, unverifiedAmountCents: 4_000 }
          : { refundedAmountCents: 4_000, cardPendingAmountCents: 3_000, unverifiedAmountCents: 3_000 });
      });
      it("a refund the audit's own plan marks, failed later, is this appeal's debt", async () => {
        const plan = [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeRefundId: refundId("now") }, { paymentTransactionId: "txn-new", amountCents: 4_000 }];
        const audits = [{ targetId: appeal.id, metadata: { bankTransferCents: 0, cardRefundQueued: false, cardRefundUnqueued: { attemptedAt: CLAIMED.toISOString(), plan } }, createdAt: ANSWERED }];
        const owed = operation({ ...failed(refundId("now"), null), amountCents: 6_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 6_000, madeByOperationId: null }] });
        const store = db(approval({ audits, operations: [owed], refunds: [{ ...parts[0], status: "failed" }], refundedAmountCents: 0 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 0, cardPendingAmountCents: 6_000, cardUntrackedAmountCents: 4_000, unverifiedAmountCents: 0 });
        const { outcomes, recoveryKeys } = await readApprovedAppealEvidence(store as never, [appeal]);
        expect(recoveryKeys.get(appeal.id)).toEqual([owed.idempotencyKey]);
        expect(refundAppealOutstandingLines(outcomes.get(appeal.id)!, String)).toEqual([
          expect.stringContaining("4000 got no answer from Stripe"),
          "6000 of the card refund failed after Stripe accepted it, and counts in Refunds owed.",
        ]);
      });
      it("a slice of the row's own plan is not counted beside it", async () => {
        const whole = operation({ status: "SUCCEEDED", succeededAt: AT, createdAt: ANSWERED, amountCents: 7_000, allocationPlan: [{ paymentTransactionId: "txn-old", amountCents: 3_000 }, { paymentTransactionId: "txn-new", amountCents: 4_000 }] });
        const store = db(approval({ operations: [whole], refunds: [made("now", { amountCents: 3_000 })], refundedAmountCents: 7_000 }));
        expect(await read(store)).toMatchObject({ refundedAmountCents: 7_000, unverifiedAmountCents: 3_000 });
      });
      it("nor is a refund for more than its row leaves", async () => {
        const row = operation({ status: "SUCCEEDED", succeededAt: AT, createdAt: ANSWERED, amountCents: 7_000, allocationPlan: null });
        expect(await read(db(approval({ operations: [row], refunds: [made("now", { amountCents: 5_000 })] })))).toMatchObject({ refundedAmountCents: 7_000, unverifiedAmountCents: 3_000 });
      });
      it("nor is a refund the audit's own plan already marks", async () => {
        const plan = [{ paymentTransactionId: "txn-old", amountCents: 3_500, madeRefundId: refundId("now") }, { paymentTransactionId: "txn-new", amountCents: 1_000 }];
        const audits = [{ targetId: appeal.id, metadata: { bankTransferCents: 0, cardRefundQueued: false, cardRefundUnqueued: { attemptedAt: CLAIMED.toISOString(), plan } }, createdAt: ANSWERED }];
        const store = db(approval({ audits, refunds: [made("now", { amountCents: 3_000 })], refundedAmountCents: 3_000 }));
        expect(await read(store)).toMatchObject({ unverifiedAmountCents: 5_500 });
      });
    });
    it("failed later, its debt is this appeal's: owed, then refunded once paid again", async () => {
      const owed = failed(refundId("inline"), null);
      const refunds = [made("inline", { status: "failed" })];
      expect(await read(db(approval({ refunds, operations: [owed], refundedAmountCents: 0 })))).toMatchObject({ refundedAmountCents: 0, cardPendingAmountCents: 10_000, unverifiedAmountCents: 0 });
      const paidAgain = db(approval({ refunds, operations: [{ ...owed, status: "SUCCEEDED", succeededAt: AT }] }));
      expect(await read(paidAgain)).toMatchObject({ ...REFUNDED, cardPendingAmountCents: 0 });
      expect((await readApprovedAppealEvidence(paidAgain as never, [appeal])).recoveryKeys.get(appeal.id)).toEqual([owed.idempotencyKey]);
    });
  });
  it.each(["OPEN", "COMPLETED", "DISMISSED"])("a mixed approval counts its %s bank task once", async (status) => {
    const tasks = [{ occurrenceKey: "refund-request-hand-back:rq-1", status, amountCents: 3_000 }];
    const store = db({ operations: [paidFor(7_000)], tasks });
    expect(await read(store)).toMatchObject({ refundedAmountCents: status === "COMPLETED" ? 10_000 : 7_000, unverifiedAmountCents: 0 });
  });
  it("a short plan and a retry are separate parts of the same approval", async () => {
    const audits = [{ targetId: appeal.id, metadata: { cardRefundPlannedCents: 2_500, bankTransferCents: 0 } }];
    expect(await read(db({ audits }))).toMatchObject({ refundedAmountCents: 1_500, cardPendingAmountCents: 1_000, unverifiedAmountCents: 7_500 });
  });
  it("an off-page appeal already uses the payment's last $10", async () => {
    const second = { ...approved, id: "rq-2" };
    const plan = [{ paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: "re_other" }, { paymentTransactionId: "txn-old", amountCents: 1_000, stripeKeySuffix: "refused1" }];
    const other = operation({ id: "op-2", idempotencyKey: buildRefundRequestRefundRecoveryIdempotencyKey(second.id), allocationPlan: plan });
    const refunds = ["re_made", "re_other"].map((stripeRefundId) => ({ stripeRefundId, paymentTransactionId: "txn-new", amountCents: 1_500, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT }));
    const store = db({ operations: [operation(), other], refunds, refundedAmountCents: 9_000, refundRequests: [approved, second] });
    const page = await readApprovedAppealOutcomes(store as never, [second]);
    // The $10 of this appeal the cap cuts off was refunded some other way, not under it.
    expect(page.get(second.id)).toMatchObject({ cardRefundOwedCents: 0, unverifiedAmountCents: 1_000 });
    expect(approvedAppealRefundedCents(2_500, page.get(second.id)!)).toBe(1_500);
    expect(page.has(approved.id)).toBe(false);
    expect(store.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({
      booking: { select: { refundRequests: expect.objectContaining({ where: { status: "APPROVED" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }) } },
    }) }));
  });
});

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
    targetId: "rq-1",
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
      cardRefundStoppedCents: 0,
      cardRefundRefusedCents: 1_000,
      cardRefundUnansweredCents: 1_000,
      handBackOwedCents: 0,
      handBackDismissedCents: 0,
      handBackDeclinedCents: 0,
      cardRefundClosedUnpaidCents: 0,
      unverifiedAmountCents: 0,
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
      expect(await outcomeOf(db({ operations: [], audits: [{ targetId: "rq-1", metadata }] }))).toMatchObject({ cardRefundState: "made", cardRefundOwedCents: 0 });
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
    // The first close owed the $15 slice, so no card refund had made it.
    const first = { ...closedRow, allocationPlan: [{ paymentTransactionId: "txn-new", amountCents: 1_500, stripeKeySuffix: "refused1" }, closedRow.allocationPlan[1]] };
    const outcome = await outcomeOf(db({ operations: [first, paid], answers, tasks: [close("op-1", 1_300, 1_500), close("op-ans1", 600, 1_000)], refunds: [], refundedAmountCents: 1_900 }));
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
    const store = db({ operations: [operation(), second], refundedAmountCents: 9_000, refundRequests: [approved, { ...approved, id: "rq-2" }] });
    const outcomes = await readApprovedAppealOutcomes(store as never, [approved, { id: "rq-2", status: "APPROVED", booking: { payment: { id: "p-1" } } }]);
    const total = (outcomes.get("rq-1")?.cardRefundOwedCents ?? 0) + (outcomes.get("rq-2")?.cardRefundOwedCents ?? 0);
    // $10.00 left on the payment, though the two rows owe $20.00 between them.
    expect(total).toBe(1_000);
    expect(outcomes.get("rq-1")?.cardRefundOwedCents).toBe(1_000);
    expect(outcomes.get("rq-2")?.cardRefundOwedCents).toBe(0);
  });
});

// `INV-PAY-190`: one hand-made refund had paid two card refunds, failed, and one row owes both again.
describe("a failed refund that had paid more than this appeal", () => {
  const FIRST = { ...approved, approvedAmountCents: 8_000 };
  const SECOND = { ...approved, id: "rq-2", approvedAmountCents: 2_000 };
  const refundId = ["re", "hand"].join("_");
  const owes = (amountCents: number, over: object = {}) => ({ paymentTransactionId: "txn-old", amountCents, ...over });
  const closed = (id: string, idempotencyKey: string, amountCents: number) => operation({ id, idempotencyKey, status: "SUCCEEDED", succeededAt: AT, amountCents, allocationPlan: [owes(amountCents, { madeRefundId: refundId })] });
  const first = closed("op-1", buildRefundRequestRefundRecoveryIdempotencyKey("rq-1"), 8_000);
  const raised = (over: object = {}) => operation({
    id: "both", idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refundId), amountCents: 10_000,
    allocationPlan: [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2" })], ...over,
  });
  const carried = (index: number) => ({ carriedDebt: raisedDebtKey(raised().idempotencyKey, raised().allocationPlan[index] as never) });
  const gone = { stripeRefundId: refundId, paymentTransactionId: "txn-old", amountCents: 10_000, status: "failed", createdAt: AT, stripeCreatedAt: AT };
  const again = (amountCents: number) => ({ ...gone, stripeRefundId: ["re", "again"].join("_"), amountCents, status: "succeeded" });
  const read = async (appeals: Array<typeof FIRST>, over: Parameters<typeof db>[0]) => {
    const outcomes = await readMemberAppealOutcomes(db({ amountCents: 30_000, refundedAmountCents: 0, refunds: [gone], refundRequests: appeals, ...over }) as never, "p-1", appeals);
    return appeals.map(({ id }) => { const { refundedAmountCents, cardPendingAmountCents, closedUnpaidAmountCents } = outcomes.get(id)!; return [refundedAmountCents, cardPendingAmountCents, closedUnpaidAmountCents]; });
  };

  it.each([["an edit's", "payment_recovery_modification_refund_mod-1"], ["another appeal's", buildRefundRequestRefundRecoveryIdempotencyKey("rq-2")]])("MUTATION: reads only its own debt beside %s", async (_whose, key) => {
    const second = closed("op-2", key, 2_000);
    const appeals = key.includes("rq-2") ? [FIRST, SECOND] : [FIRST];
    const each = (one: number[], two: number[]) => (appeals.length === 2 ? [one, two] : [one]);
    expect(await read(appeals, { operations: [first, second, raised()] })).toEqual(each([0, 8_000, 0], [0, 2_000, 0]));
    // The other debt was paid again: this appeal still owes all of its own.
    const paidOther = raised({ allocationPlan: [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2", madeRefundId: again(0).stripeRefundId })] });
    expect(await read(appeals, { operations: [first, second, paidOther], refunds: [gone, again(2_000)], refundedAmountCents: 2_000 })).toEqual(each([0, 8_000, 0], [2_000, 0, 0]));
    expect(await read(appeals, { operations: [first, second, raised({ status: "SUCCEEDED", succeededAt: AT })], refunds: [gone, again(10_000)], refundedAmountCents: 10_000 })).toEqual(each([8_000, 0, 0], [2_000, 0, 0]));
  });

  it("MUTATION: a part close pays the row's debts in order, and the rest is each appeal's own", async () => {
    const operations = [first, closed("op-2", buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), 2_000), raised({ status: "SUCCEEDED", succeededAt: AT })];
    const close = { id: "close", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 5_000 };
    expect(await read([FIRST, SECOND], { operations, tasks: [{ ...close, raisedAmountCents: 10_000 }] })).toEqual([[5_000, 0, 3_000], [0, 0, 2_000]]);
    const rest = operation({ id: "rest", idempotencyKey: buildCardRefundStillOwedRecoveryKey("close"), amountCents: 5_000, allocationPlan: [owes(3_000, carried(0)), owes(2_000, carried(1))] });
    expect(await read([FIRST, SECOND], { operations: [...operations, rest], tasks: [{ ...close, raisedAmountCents: 5_000 }] })).toEqual([[5_000, 3_000, 0], [0, 2_000, 0]]);
    // The rest closed too, with $10.00 of it paid: the first's again, and none of the second's.
    const ended = operation({ ...rest, status: "SUCCEEDED", succeededAt: AT });
    const last = { ...close, id: "last", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("rest", { xeroRefundNote: "now" }), amountCents: 1_000, raisedAmountCents: 5_000 };
    expect(await read([FIRST, SECOND], { operations: [...operations, ended], tasks: [{ ...close, raisedAmountCents: 5_000 }, last] })).toEqual([[6_000, 0, 2_000], [0, 0, 2_000]]);
  });

  it("MUTATION: what the card had paid again before a part close is the debt's it was paid on", async () => {
    const plan = [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2", madeRefundId: again(0).stripeRefundId })];
    const operations = [first, closed("op-2", buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), 2_000), raised({ status: "SUCCEEDED", succeededAt: AT, allocationPlan: plan })];
    const close = { occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 8_000 };
    expect(await read([FIRST, SECOND], { operations, tasks: [close], refunds: [gone, again(2_000)], refundedAmountCents: 2_000 })).toEqual([[3_000, 0, 5_000], [2_000, 0, 0]]);
  });

  // Each debt is told by its own refund, not by where it stands on the row.
  const byCard = (name: string, amountCents: number, status = "succeeded") => ({ ...again(amountCents), stripeRefundId: ["re", name].join("_"), status });
  const both = [first, closed("op-2", buildRefundRequestRefundRecoveryIdempotencyKey("rq-2"), 2_000)];
  const ended = { status: "SUCCEEDED", succeededAt: AT };
  const paidBoth = raised({ ...ended, allocationPlan: [owes(8_000, { madeByOperationId: "op-1", madeRefundId: byCard("one", 0).stripeRefundId }), owes(2_000, { madeByOperationId: "op-2", madeRefundId: byCard("two", 0).stripeRefundId })] });
  const raisedAgain = (name: string, amountCents: number, over: object = {}) => operation({
    id: `again-${name}`, idempotencyKey: buildCardRefundFailedLaterRecoveryKey(byCard(name, 0).stripeRefundId), amountCents, allocationPlan: [owes(amountCents, { madeByOperationId: "both" })], ...over,
  });

  it.each([["one", 8_000, [0, 8_000, 0], [2_000, 0, 0]], ["two", 2_000, [8_000, 0, 0], [0, 2_000, 0]]] as const)("MUTATION: both paid again and refund %s failed too: only its debt is owed", async (name, cents, one, two) => {
    const refunds = [gone, byCard("one", 8_000, name === "one" ? "failed" : "succeeded"), byCard("two", 2_000, name === "two" ? "failed" : "succeeded")];
    const again = raisedAgain(name, cents);
    const over = { operations: [...both, paidBoth, again], refunds, refundedAmountCents: 10_000 - cents };
    expect(await read([FIRST, SECOND], over)).toEqual([one, two]);
    // Nor is its new row one of the other appeal's (what the booking ledger's census reads).
    const { recoveryKeys } = await readApprovedAppealEvidence(db({ amountCents: 30_000, refundRequests: [FIRST, SECOND], ...over }) as never, [FIRST, SECOND]);
    expect(["rq-1", "rq-2"].filter((id) => recoveryKeys.get(id)?.includes(again.idempotencyKey))).toEqual([name === "one" ? "rq-1" : "rq-2"]);
  });

  it("MUTATION: a bank payment of the debt that failed again is only that appeal's", async () => {
    const refunds = [gone, byCard("one", 8_000, "failed"), byCard("two", 2_000)];
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("again-one", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 8_000 }];
    expect(await read([FIRST, SECOND], { operations: [...both, paidBoth, raisedAgain("one", 8_000, ended)], refunds, tasks, refundedAmountCents: 2_000 })).toEqual([[3_000, 0, 5_000], [2_000, 0, 0]]);
  });

  it("MUTATION: a bank payment of what is left on the row is not counted on the debt that failed again", async () => {
    const plan = [owes(8_000, { madeByOperationId: "op-1", madeRefundId: byCard("one", 0).stripeRefundId }), owes(2_000, { madeByOperationId: "op-2" })];
    const refunds = [gone, byCard("one", 8_000, "failed")];
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 1_500, raisedAmountCents: 2_000 }];
    expect(await read([FIRST, SECOND], { operations: [...both, raised({ ...ended, allocationPlan: plan }), raisedAgain("one", 8_000)], refunds, tasks })).toEqual([[0, 8_000, 0], [1_500, 0, 500]]);
  });

  it("MUTATION: what the closed row is taken to have paid, with no refund to show for it, is not counted on the debt that failed again", async () => {
    const plan = [owes(8_000, { madeByOperationId: "op-1", madeRefundId: byCard("one", 0).stripeRefundId }), owes(2_000, { madeByOperationId: "op-2" })];
    const refunds = [gone, byCard("one", 8_000, "failed")];
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("again-one", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 8_000 }];
    expect(await read([FIRST, SECOND], { operations: [...both, raised({ ...ended, allocationPlan: plan }), raisedAgain("one", 8_000, ended)], refunds, tasks })).toEqual([[3_000, 0, 5_000], [2_000, 0, 0]]);
  });

  it.each([["first", 8_000, 2_000], ["second", 2_000, 8_000]] as const)("MUTATION: a refund counted on the %s when the bank paid the other: what it paid follows what became of it, and the bank paid the other still", async (which, cents, paid) => {
    const before = new Date(AT.getTime() - 1_000);
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: paid, raisedAmountCents: paid }];
    const asked = byCard("asked", cents);
    const allocationPlan = [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2" })].map((slice) => ({ ...slice, ...(slice.amountCents === cents ? { countedAtClose: asked.stripeRefundId } : {}) }));
    const told = (status: string, answer: object) => read([FIRST, SECOND], {
      operations: [...both, raised({ ...ended, createdAt: before, allocationPlan })], refunds: [gone, { ...asked, status, stripeCreatedAt: before, createdAt: before }], tasks, refundedAmountCents: status === "failed" ? 0 : cents,
      dashboardRefundAnswers: [{ stripeRefundId: asked.stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: null, sliceIndex: null, ...answer }],
    });
    const question = { answered: false, source: "automatic" };
    const [byBoth, byBank] = [[[8_000, 0, 0], [2_000, 0, 0]], which === "first" ? [[0, 0, 0], [2_000, 0, 0]] : [[8_000, 0, 0], [0, 0, 0]]];
    expect(await told("succeeded", question)).toEqual(byBoth);
    expect(await told("succeeded", { paymentRecoveryOperationId: "both" })).toEqual(byBoth);
    expect(await told("failed", question)).toEqual(byBank);
    expect(await told("succeeded", {})).toEqual(byBank);
    expect(await told("succeeded", { paymentRecoveryOperationId: "op-other" })).toEqual(byBank);
  });

  it.each([["first", 8_000, 2_000], ["second", 2_000, 8_000]] as const)("MUTATION: that refund failed and an officer had named the row for another: the %s's debt is paid back by it, or owed on its own row once it fails too", async (which, cents, paid) => {
    const [before, after] = [new Date(AT.getTime() - 1_000), new Date(AT.getTime() + 1_000)];
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: paid, raisedAmountCents: paid }];
    const counted = { ...byCard("asked", cents, "failed"), stripeCreatedAt: before, createdAt: before };
    const allocationPlan = [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2" })].map((slice) => ({ ...slice, ...(slice.amountCents === cents ? { countedAtClose: counted.stripeRefundId } : {}) }));
    const closedRow = raised({ ...ended, createdAt: before, allocationPlan });
    const told = (status: string, amountCents: number, later: Array<ReturnType<typeof operation>> = []) => read([FIRST, SECOND], {
      operations: [...both, closedRow, ...later], refunds: [gone, counted, { ...byCard("named", amountCents, status), stripeCreatedAt: after, createdAt: after }], tasks, refundedAmountCents: status === "failed" ? 0 : amountCents,
      dashboardRefundAnswers: status === "failed" ? [] : [{ stripeRefundId: byCard("named", 0).stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: "both", sliceIndex: null }],
    });
    const mine = (debt: number[]) => (which === "first" ? [debt, [2_000, 0, 0]] : [[8_000, 0, 0], debt]);
    expect(await told("succeeded", cents)).toEqual(mine([cents, 0, 0]));
    // It paid all but $5.00, which the row raised for the first refund owes.
    expect(await told("succeeded", cents - 500, [raisedAgain("asked", 500)])).toEqual(mine([cents - 500, 500, 0]));
    expect(await told("failed", cents, [raisedAgain("named", cents)])).toEqual(mine([0, cents, 0]));
  });

  it("MUTATION: the same on an appeal's own row, and a refund of just the cents nobody paid of it still counts on the older appeal's", async () => {
    const [before, made, after] = [-2_000, -1_000, 1_000].map((ms) => new Date(AT.getTime() + ms)) as [Date, Date, Date];
    const old = operation({ ...first, status: "FAILED", succeededAt: null, attempts: 5, nextRetryAt: null, createdAt: before, allocationPlan: [owes(8_000)] });
    const counted = { ...byCard("asked", 9_500, "failed"), stripeCreatedAt: made, createdAt: made };
    const own = operation({ ...both[1], amountCents: 10_000, createdAt: before, allocationPlan: [owes(9_500, { countedAtClose: counted.stripeRefundId }), owes(500)] });
    const appeals = [FIRST, { ...SECOND, approvedAmountCents: 10_000 }];
    const told = (named: object, over: object = {}, later: Array<ReturnType<typeof operation>> = []) => read(appeals, {
      operations: [old, own, ...later], refundedAmountCents: 9_500,
      refunds: [counted, { ...byCard("older", 8_000), stripeCreatedAt: made, createdAt: made }, { ...byCard("named", 1_500), stripeCreatedAt: after, createdAt: after, ...named }],
      tasks: [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-2", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 500, raisedAmountCents: 500 }],
      dashboardRefundAnswers: [{ stripeRefundId: byCard("named", 0).stripeRefundId, answered: true, source: "officer", paymentRecoveryOperationId: "op-2", sliceIndex: null }], ...over,
    });
    expect(await told({})).toEqual([[8_000, 0, 0], [2_000, 0, 0]]);
    expect(await told({ amountCents: 9_500 })).toEqual([[8_000, 0, 0], [10_000, 0, 0]]);
    const raisedForIt = operation({ ...raisedAgain("named", 9_500), allocationPlan: [owes(9_500, { madeByOperationId: "op-2" })] });
    expect(await told({ amountCents: 9_500, status: "failed" }, { dashboardRefundAnswers: [], refundedAmountCents: 8_000 }, [raisedForIt])).toEqual([[8_000, 0, 0], [500, 9_500, 0]]);
    // It paid $80.00 of it, the older one's very cents, and failed too: the older one is still paid.
    const inPart = [raisedAgain("asked", 1_500), raisedAgain("named", 8_000)].map((row) => operation({ ...row, allocationPlan: [owes(row.amountCents, { madeByOperationId: "op-2" })] }));
    expect(await told({ amountCents: 8_000, status: "failed" }, { dashboardRefundAnswers: [], refundedAmountCents: 8_000 }, inPart)).toEqual([[8_000, 0, 0], [500, 9_500, 0]]);
  });

  it.each([["first", false], ["second", true]] as const)("MUTATION: the bank paid neither of two debts, whose refunds failed, and one named for both failed too: each is owed, the appeal's own %s on the row", async (_place, turned) => {
    const [before, after] = [new Date(AT.getTime() - 1_000), new Date(AT.getTime() + 1_000)];
    const counted = [byCard("a", 8_000, "failed"), byCard("b", 2_000, "failed")].map((each) => ({ ...each, stripeCreatedAt: before, createdAt: before }));
    const plan = [owes(8_000, { madeByOperationId: "op-1", countedAtClose: counted[0]!.stripeRefundId }), owes(2_000, { madeByOperationId: "op-2", countedAtClose: counted[1]!.stripeRefundId })];
    if (turned) plan.reverse();
    const closedRow = raised({ ...ended, createdAt: before, allocationPlan: [...plan, owes(700, { madeByOperationId: "op-other" })], amountCents: 10_700 });
    const debts = plan.map((slice) => owes(slice.amountCents, { madeByOperationId: "both", carriedDebt: raisedDebtKey(closedRow.idempotencyKey, slice) }));
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 700, raisedAmountCents: 700 }];
    expect(await read([FIRST, SECOND], {
      operations: [...both, closedRow, raisedAgain("named", 10_000, { allocationPlan: debts })],
      refunds: [gone, ...counted, { ...byCard("named", 10_000, "failed"), stripeCreatedAt: after, createdAt: after }], tasks, dashboardRefundAnswers: [],
    })).toEqual([[0, 8_000, 0], [0, 2_000, 0]]);
  });

  it("MUTATION: a refund only a third approval's audit asked for paid none of the row the bank closed", async () => {
    const earlier = (seconds: number) => new Date(AT.getTime() - seconds * 1_000);
    const plan = [owes(8_000)];
    const audits = [{ targetId: "rq-3", createdAt: AT, metadata: { bankTransferCents: 0, cardRefundQueued: false, cardRefundUnqueued: { attemptedAt: earlier(5).toISOString(), plan } } }];
    const tasks = [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 8_500, raisedAmountCents: 10_000 }];
    const refunds = [gone, { ...byCard("third", 8_000), stripeCreatedAt: earlier(2), createdAt: earlier(2) }];
    expect(await read([FIRST, SECOND, { ...FIRST, id: "rq-3" }], { operations: [...both, raised({ ...ended, createdAt: earlier(9) })], refunds, tasks, audits, refundedAmountCents: 8_000 })).toEqual([[8_000, 0, 0], [500, 0, 1_500], [8_000, 0, 0]]);
  });

  // The row closed with $10.00 of the first's debt paid by bank and the rest left owed, on a row of its own: $70.00 and $20.00.
  describe("on what a part close left owed", () => {
    const partClose = { id: "close", kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("both", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 1_000, raisedAmountCents: 1_000 };
    const restOwing = (firstBy: string | null, secondBy: string | null, over: object = {}) => operation({
      id: "rest", idempotencyKey: buildCardRefundStillOwedRecoveryKey("close"), amountCents: 9_000, attempts: 5, nextRetryAt: null,
      allocationPlan: [[7_000, 0, firstBy], [2_000, 1, secondBy]].map(([cents, index, by]) => owes(cents as number, { ...carried(index as number), ...(by ? { madeRefundId: byCard(by as string, 0).stripeRefundId } : {}) })), ...over,
    });
    const onRest = (rest: ReturnType<typeof operation>, over: { refunds?: object[]; later?: Array<ReturnType<typeof operation>>; tasks?: object[]; back?: number } = {}) => ({
      operations: [...both, raised(ended), rest, ...(over.later ?? [])], tasks: [partClose, ...(over.tasks ?? [])], refunds: [gone, ...(over.refunds ?? [])], refundedAmountCents: over.back ?? 0,
    }) as Parameters<typeof db>[0];

    it("MUTATION: a refund of the second's debt is the second's, while the rest is owed and once a bank payment closes it", async () => {
      const refunds = [byCard("two", 2_000)];
      expect(await read([FIRST, SECOND], onRest(restOwing(null, "two"), { refunds, back: 2_000 }))).toEqual([[1_000, 7_000, 0], [2_000, 0, 0]]);
      const last = { occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("rest", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 3_000, raisedAmountCents: 7_000 };
      expect(await read([FIRST, SECOND], onRest(restOwing(null, "two", ended), { refunds, back: 2_000, tasks: [last] }))).toEqual([[4_000, 0, 4_000], [2_000, 0, 0]]);
    });

    it("MUTATION: one this app first recorded after the bank payment takes none of it for the second's debt, marked or not, nor once it has failed", async () => {
      const [made, recorded] = [new Date(AT.getTime() - 1_000), new Date(AT.getTime() + 1_000)];
      const late = (status: string) => ({ ...byCard("one", 8_000, status), stripeCreatedAt: made, createdAt: recorded });
      const rest = restOwing(null, null, { amountCents: 2_000, allocationPlan: [owes(2_000, carried(1))] });
      const marked = [owes(8_000, { madeByOperationId: "op-1", madeRefundId: late("").stripeRefundId }), owes(2_000, { madeByOperationId: "op-2" })];
      const by = (plan: object, status: string, later: Array<ReturnType<typeof operation>> = []) => ({
        operations: [...both, raised({ ...ended, createdAt: made, ...plan }), rest, ...later], refunds: [gone, late(status)], refundedAmountCents: status === "failed" ? 0 : 8_000,
        tasks: [{ ...partClose, amountCents: 8_000, raisedAmountCents: 8_000 }],
      }) as Parameters<typeof db>[0];
      for (const plan of [{}, { allocationPlan: marked }]) expect((await read([FIRST, SECOND], by(plan, "succeeded")))[1]).toEqual([0, 2_000, 0]);
      expect(await read([FIRST, SECOND], by({ allocationPlan: marked }, "failed", [raisedAgain("one", 8_000)]))).toEqual([[8_000, 0, 0], [0, 2_000, 0]]);
    });

    it("MUTATION: nor does one of the second's debt take any of that bank payment off the first's", async () => {
      const [made, recorded] = [new Date(AT.getTime() - 1_000), new Date(AT.getTime() + 1_000)];
      const plan = [owes(8_000, { madeByOperationId: "op-1" }), owes(2_000, { madeByOperationId: "op-2", madeRefundId: byCard("two", 0).stripeRefundId })];
      const rest = restOwing(null, null, { amountCents: 2_000, allocationPlan: [owes(2_000, carried(1))] });
      const [one] = await read([FIRST, SECOND], {
        operations: [...both, raised({ ...ended, createdAt: made, allocationPlan: plan }), rest],
        refunds: [gone, { ...byCard("two", 2_000), stripeCreatedAt: made, createdAt: recorded }], refundedAmountCents: 2_000, tasks: [{ ...partClose, amountCents: 8_000, raisedAmountCents: 8_000 }],
      });
      expect(one).toEqual([8_000, 0, 0]);
    });

    it("MUTATION: one that counts there by its amount, not marked yet, is the debt's it fills", async () => {
      expect(await read([FIRST, SECOND], onRest(restOwing(null, null), { refunds: [byCard("two", 2_000)], back: 2_000 }))).toEqual([[1_000, 7_000, 0], [2_000, 0, 0]]);
    });

    it.each([["one", 7_000, [1_000, 7_000, 0], [2_000, 0, 0]], ["two", 2_000, [8_000, 0, 0], [0, 2_000, 0]]] as const)("MUTATION: both paid by card and refund %s failed too: only its debt is owed, under its own appeal", async (name, cents, one, two) => {
      const refunds = [byCard("one", 7_000, name === "one" ? "failed" : "succeeded"), byCard("two", 2_000, name === "two" ? "failed" : "succeeded")];
      const again = raisedAgain(name, cents, { allocationPlan: [owes(cents, { madeByOperationId: "rest" })] });
      const over = onRest(restOwing("one", "two", ended), { refunds, later: [again], back: 9_000 - cents });
      expect(await read([FIRST, SECOND], over)).toEqual([one, two]);
      const { recoveryKeys } = await readApprovedAppealEvidence(db({ amountCents: 30_000, refundRequests: [FIRST, SECOND], ...over }) as never, [FIRST, SECOND]);
      expect(["rq-1", "rq-2"].filter((id) => recoveryKeys.get(id)?.includes(again.idempotencyKey))).toEqual([name === "one" ? "rq-1" : "rq-2"]);
    });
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
      expect.objectContaining({ where: { occurrenceKey: { in: ["refund-request-hand-back:rq-1"] } } }),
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

// ALP-1192 (`INV-PAY-118`): the member reads the officers' outcome. Each case is an $80.00 bank part beside $120.00 by
// card. MUTATION: a rule removed from `memberAppealOutcome` or `memberAppealLines` fails its own case here.
describe("what has become of an approved appeal, as the member's own screens read it", () => {
  const amount = (cents: number) => `$${cents / 100}`;
  const APPEAL = { id: "rq-1", status: "APPROVED", approvedAmountCents: 20_000 };
  const task = (overrides: object) => ({ occurrenceKey: "refund-request-hand-back:rq-1", amountCents: 8_000, ...overrides });
  const cardMade = operation({ status: "SUCCEEDED", amountCents: 12_000, allocationPlan: [{ paymentTransactionId: "txn-new", amountCents: 12_000, madeRefundId: "re_made" }], succeededAt: AT });
  const CARD_REFUND = [{ stripeRefundId: "re_made", paymentTransactionId: "txn-new", amountCents: 12_000, status: "succeeded", createdAt: MADE_AT, stripeCreatedAt: MADE_AT }];
  async function read(store: ReturnType<typeof db>, appeal: typeof APPEAL = APPEAL) {
    const outcome = (await readMemberAppealOutcomes(store as never, "p-1", [appeal])).get("rq-1")!;
    return { outcome, ...memberAppealLines(outcome, amount) };
  }
  const NOTHING_LEFT = { unverifiedAmountCents: 0, cardPendingAmountCents: 0, cardUntrackedAmountCents: 0, bankOrCashOwedAmountCents: 0, closedUnpaidAmountCents: 0, declinedAmountCents: 0 };

  it.each([
    ["owed", [task({ status: "OPEN" })], { refundedAmountCents: 0, bankOrCashOwedAmountCents: 8_000 }, ["$80 is still to be refunded by bank transfer or in cash."], []],
    ["paid", [task({ status: "COMPLETED" })], { refundedAmountCents: 8_000 }, [], []],
    ["raised in error", [task({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR" })], { refundedAmountCents: 0, closedUnpaidAmountCents: 8_000 }, [], ["$80 is not being paid under this appeal: the club checked this refund and closed it."]],
    ["dismissed before the club said why", [task({ status: "DISMISSED", dismissalOutcome: null })], { refundedAmountCents: 0, closedUnpaidAmountCents: 8_000 }, [], ["$80 is not being paid under this appeal: the club checked this refund and closed it."]],
    ["declined", [task({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" })], { refundedAmountCents: 0, declinedAmountCents: 8_000 }, [], ["$80 was not refunded because the person it was owed to declined it."]],
  ])("bank or cash only, %s", async (_state, tasks, expected, stillToPay, notRefunded) => {
    expect(await read(db({ operations: [], refunds: [], refundedAmountCents: 0, tasks }), { ...APPEAL, approvedAmountCents: 8_000 }))
      .toEqual({ outcome: { ...NOTHING_LEFT, ...expected }, stillToPay, notRefunded });
  });

  it("card only: refunded once made, and what Stripe has not made is not confirmed yet", async () => {
    const card = { ...APPEAL, approvedAmountCents: 2_500 };
    expect(await read(db({ operations: [operation({ status: "SUCCEEDED", succeededAt: AT })] }), card)).toEqual({ outcome: { ...NOTHING_LEFT, refundedAmountCents: 2_500 }, stillToPay: [], notRefunded: [] });
    // Retrying and stopped read the same to the member: nothing here promises when, or names Stripe.
    for (const row of [operation(), operation({ status: "FAILED", attempts: 5, nextRetryAt: null })]) {
      expect(await read(db({ operations: [row] }), card)).toEqual({
        outcome: { ...NOTHING_LEFT, refundedAmountCents: 1_500, cardPendingAmountCents: 1_000 },
        stillToPay: ["$10 of the card refund has not been confirmed as made yet."],
        notRefunded: [],
      });
    }
  });

  // The audit row alone records it, so a refund paid another way never clears it: the member is told so, as the officers
  // are. MUTATION: the caveat on every unconfirmed card refund fails the case above; on none, this one.
  const untracked = () => db({
    operations: [],
    audits: [{ targetId: "rq-1", metadata: { cardRefundQueued: false, cardRefundUnqueued: { attemptedAt: "2026-06-20T00:00:00.000Z", plan: [
      { paymentTransactionId: "txn-new", amountCents: 1_500, madeRefundId: ["re", "made"].join("_") },
      { paymentTransactionId: "txn-old", amountCents: 1_000 },
    ] } } }],
  });
  it("an old card refund whose retry row was never written: a refund made another way does not show", async () => {
    const card = { ...APPEAL, approvedAmountCents: 2_500 };
    expect(await read(untracked(), card)).toEqual({
      outcome: { ...NOTHING_LEFT, refundedAmountCents: 1_500, cardUntrackedAmountCents: 1_000 },
      stillToPay: ["$10 of the card refund has not been confirmed as made yet. A refund made another way does not show here."],
      notRefunded: [],
    });
    expect(refundAppealOutstandingLines((await outcomeOf(untracked()))!, amount).join(" ")).toContain("A refund made another way does not show here: check and record it.");
  });

  it("card plus bank: each part says what happened to it", async () => {
    const both = { operations: [cardMade], refunds: CARD_REFUND, refundedAmountCents: 12_000 };
    expect(await read(db({ ...both, tasks: [task({ status: "OPEN" })] }))).toEqual({
      outcome: { ...NOTHING_LEFT, refundedAmountCents: 12_000, bankOrCashOwedAmountCents: 8_000 },
      stillToPay: ["$80 is still to be refunded by bank transfer or in cash."],
      notRefunded: [],
    });
    expect(await read(db({ tasks: [task({ status: "OPEN" })] }), { ...APPEAL, approvedAmountCents: 10_500 })).toMatchObject({
      outcome: { refundedAmountCents: 1_500, cardPendingAmountCents: 1_000, bankOrCashOwedAmountCents: 8_000 },
      stillToPay: ["$10 of the card refund has not been confirmed as made yet.", "$80 is still to be refunded by bank transfer or in cash."],
    });
  });

  it("a card refund closed as paid another way for less: the unpaid rest is not being paid under this appeal", async () => {
    const store = db({
      operations: [operation({ status: "SUCCEEDED", succeededAt: AT })],
      tasks: [{ occurrenceKey: cardRefundPaidAnotherWayOccurrenceKey("op-1", { xeroRefundNote: "now" }), status: "COMPLETED", amountCents: 400, raisedAmountCents: 1_000 }],
    });
    expect(await read(store, { ...APPEAL, approvedAmountCents: 2_500 })).toEqual({
      outcome: { ...NOTHING_LEFT, refundedAmountCents: 1_900, closedUnpaidAmountCents: 600 },
      stillToPay: [],
      notRefunded: ["$6 is not being paid under this appeal: the club checked this refund and closed it."],
    });
  });

  it("agrees with the officers' Refunded in every state, and names nobody", async () => {
    const stores = [
      db(),
      untracked(),
      db({ operations: [], refunds: [], tasks: [task({ status: "OPEN" })] }),
      db({ operations: [], refunds: [], tasks: [task({ status: "DISMISSED", dismissalOutcome: "CLUB_KEEPS" }), task({ status: "DISMISSED", dismissalOutcome: "RAISED_IN_ERROR", amountCents: 700 })] }),
    ];
    for (const store of stores) {
      const { outcome, stillToPay, notRefunded } = await read(store);
      const officer = await readApprovedAppealOutcomes(store as never, [{ ...approved, ...APPEAL }]);
      expect(outcome.refundedAmountCents).toBe(approvedAppealRefundedCents(20_000, officer.get(APPEAL.id)!));
      expect(Object.values(outcome).reduce((sum, cents) => sum + cents, 0)).toBe(20_000);
      expect([...stillToPay, ...notRefunded].join(" ")).not.toMatch(/\b(you|your|Stripe)\b/i);
    }
  });

  it("the list carries each outcome beside the request as it was approved, newest first", async () => {
    const row = { id: "rq-1", status: "APPROVED", approvedAmountCents: 2_500, booking: { payment: { id: "p-1" } } };
    const older = { ...row, id: "rq-0", status: "REJECTED", approvedAmountCents: null };
    const store = { ...db(), refundRequest: { findMany: vi.fn(async () => [row, older]) } };
    expect(await readMemberRefundAppeals(store as never, "b-1")).toEqual([
      { id: "rq-1", status: "APPROVED", approvedAmountCents: 2_500, ...NOTHING_LEFT, refundedAmountCents: 1_500, cardPendingAmountCents: 1_000 },
      { id: "rq-0", status: "REJECTED", approvedAmountCents: null, ...NOTHING_LEFT, refundedAmountCents: 0 },
    ]);
    expect(store.refundRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { bookingId: "b-1" }, orderBy: { createdAt: "desc" } }));
  });

  // MUTATION: reading each appeal by itself says $10.00 is still to come on both, with $10.00 left on the payment.
  it("the list's appeals share what is left on the payment", async () => {
    const second = operation({ id: "op-2", idempotencyKey: "refund_request_refund_rq-2", allocationPlan: [{ paymentTransactionId: "txn-two", amountCents: 1_000 }], amountCents: 1_000 });
    const row = { id: "rq-1", status: "APPROVED", approvedAmountCents: 2_500, booking: { payment: { id: "p-1" } } };
    const store = { ...db({ operations: [operation(), second], refundedAmountCents: 9_000, refundRequests: [approved, { ...approved, id: "rq-2" }] }), refundRequest: { findMany: vi.fn(async () => [row, { ...row, id: "rq-2", approvedAmountCents: 1_000 }]) } };
    expect((await readMemberRefundAppeals(store as never, "b-1")).map((appeal) => appeal.cardPendingAmountCents)).toEqual([1_000, 0]);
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
