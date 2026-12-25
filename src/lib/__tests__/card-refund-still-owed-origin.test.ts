/**
 * #4516 review M4: a "still owed" rest (`card_refund_still_owed_<record>`) is read as the row it was first owed on,
 * by every reader that decides something from that row: which late capture it refunds (`INV-PAY-110`'s Xero
 * routing), and whether a cancellation's card part is still moving (the shortfall guard). The Xero card-note cover
 * has its own witness in `card-refund-paid-another-way-xero.test.ts`; the debt the runner reserves against, in
 * `member-money-refunds.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/late-capture-xero-receipt", () => ({
  findLateCapturePaymentIntents: async (intents: readonly string[]) => new Set(intents.filter((intent) => intent.startsWith("pi_late"))),
  readPaidAnotherWayLateCaptureXeroReceipt: vi.fn(),
}));
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => undefined, isStripeTransaction: () => true }));
vi.mock("@/lib/manual-booking-payment-error", () => ({
  ManualBookingPaymentError: class ManualBookingPaymentError extends Error {
    constructor(message: string, readonly status: number) { super(message); }
  },
}));
vi.mock("@/lib/capacity-race-refunded-total-correction", () => ({
  CAPACITY_RACE_XERO_SENTENCE: {},
  capacityRaceChargeForHandBack: vi.fn(),
  capacityRaceNothingToAllocateMessage: vi.fn(),
  noteMayCover: vi.fn(),
}));

import { CARD_SHORTFALL_CARD_STOPPED_MESSAGE, cardShortfallSettlement } from "@/lib/cancel-card-refund-shortfall-settle";
import { cardRefundCameOffRowIds, cardRefundStillOwedChain, cardRefundStillOwedOrigin, undoneMatchRowIds } from "@/lib/card-refund-still-owed-origin";
import { lateCaptureIntentOfCardRefundOperation } from "@/lib/late-capture-paid-another-way";
import { cancelCardShortfallOccurrenceKey } from "@/lib/manual-refund-task-settlement-rules";

type Op = { id: string; type: string; idempotencyKey: string; bookingId: string; paymentId: string; paymentIntentId: string; amountCents: number;
  status?: string; attempts?: number; nextRetryAt?: Date | null; lastError?: string | null };
const HAND_BACK = "CANCELLED_BOOKING_HAND_BACK";

/** Recovery rows and their "Paid another way" close records, as the database holds them. */
function store(operations: Op[], records: Array<{ id: string; occurrenceKey: string; kind?: string }>, answers: Record<string, string | null> = {}) {
  return {
    cardRefundDashboardAnswer: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.flatMap((id) => (id in answers ? [{ id, paymentRecoveryOperationId: answers[id] }] : [])),
    },
    manualRefundTask: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        records.filter((r) => where.id.in.includes(r.id)).map((r) => ({ id: r.id, kind: r.kind ?? HAND_BACK, occurrenceKey: r.occurrenceKey })),
    },
    paymentRecoveryOperation: {
      findUnique: async ({ where }: { where: { id: string } }) => operations.find((o) => o.id === where.id) ?? null,
      findMany: async () => operations,
    },
    paymentTransaction: { findMany: async () => [] },
  };
}
const op = (id: string, idempotencyKey: string, extra: Partial<Op> = {}): Op =>
  ({ id, type: "REFUND_BOOKING_MODIFICATION", idempotencyKey, bookingId: "b-1", paymentId: "p-1", paymentIntentId: "pi_1", amountCents: 5_000, ...extra });
const closed = (recordId: string, operationId: string) => ({ id: recordId, occurrenceKey: `card-refund-paid-another-way:${operationId}:no-xero-note` });

describe("the row a still-owed rest was first owed on", () => {
  it("is followed back through each close; any other row has none; a missing link or a record of another kind names none", async () => {
    const operations = [op("op-1", "booking_cancel_refund_recovery_b-1"), op("op-2", "card_refund_still_owed_rec-1")];
    const records = [closed("rec-1", "op-1"), closed("rec-2", "op-2"), { ...closed("rec-3", "op-1"), kind: "EDIT_FINANCIAL_REVIEW" }];
    const db = store(operations, records) as never;
    expect((await cardRefundStillOwedOrigin(db, "card_refund_still_owed_rec-1"))?.id).toBe("op-1");
    expect((await cardRefundStillOwedOrigin(db, "card_refund_still_owed_rec-2"))?.id).toBe("op-1");
    expect(await cardRefundStillOwedOrigin(db, "booking_cancel_refund_recovery_b-1")).toBeNull();
    expect(await cardRefundStillOwedOrigin(db, "card_refund_still_owed_missing")).toBeNull();
    expect(await cardRefundStillOwedOrigin(db, "card_refund_still_owed_rec-3")).toBeNull();
  });

  // #5535 review (F8): a limit on the links left the journal with no debt to settle once officers passed it.
  it("MUTATION: is found however many times the debt moved, and a chain that comes back on itself names none", async () => {
    const operations = [op("loop", "card_refund_still_owed_rec-loop")];
    const looped = store(operations, [closed("rec-loop", "loop")]) as never;
    expect(await cardRefundStillOwedOrigin(looped, "card_refund_still_owed_rec-loop")).toBeNull();
    const many = Array.from({ length: 45 }, (_, index) => op(`op-${index}`, index === 0 ? "booking_cancel_refund_recovery_b-1" : `card_refund_still_owed_answer-a${index - 1}`));
    const db = store(many, [], Object.fromEntries(many.map((each, index) => [`a${index}`, each.id]))) as never;
    const chain = await cardRefundStillOwedChain(db, "card_refund_still_owed_answer-a44");
    expect([chain?.origin.id, chain?.rows.length]).toEqual(["op-0", 45]);
    expect(await undoneMatchRowIds(db, many, "op-44")).toHaveLength(44);
    const loop = [op("op-a", "card_refund_still_owed_answer-b"), op("op-b", "card_refund_still_owed_answer-a")];
    expect(await undoneMatchRowIds(store(loop, [], { a: "op-a", b: "op-b" }) as never, loop, "op-a")).toEqual(["op-b", "op-a"]);
  });

  // #5535: a match undone after its row closed owes the debt on a row keyed by the undone answer.
  it("MUTATION: is followed through an undone answer to the row it had paid, mixed with part closes either way round", async () => {
    const operations = [
      op("op-1", "booking_cancel_refund_recovery_b-1"),
      op("op-2", "card_refund_still_owed_answer-ans1"),
      op("op-3", "card_refund_still_owed_rec1"),
      op("op-4", "card_refund_still_owed_rec2"),
    ];
    const db = store(operations, [closed("rec1", "op-2"), closed("rec2", "op-1")], { ans1: "op-1", ans2: "op-3", ans3: "op-4", none: null }) as never;
    const chain = async (key: string) => {
      const found = await cardRefundStillOwedChain(db, key);
      return found && [found.origin.id, found.by];
    };
    expect(await chain("card_refund_still_owed_answer-ans1")).toEqual(["op-1", "undone-answer"]);
    // Undone, part closed, then undone again: `by` says what first took the debt off the origin.
    expect(await chain("card_refund_still_owed_answer-ans2")).toEqual(["op-1", "undone-answer"]);
    expect(await chain("card_refund_still_owed_answer-ans3")).toEqual(["op-1", "part-close"]);
    // Every row it came off, nearest first: a refund can fail on any of them.
    expect((await cardRefundStillOwedChain(db, "card_refund_still_owed_answer-ans2"))?.rows.map((row) => row.id)).toEqual(["op-3", "op-2", "op-1"]);
    expect(await cardRefundCameOffRowIds(db, "card_refund_still_owed_answer-ans2")).toEqual(["op-3", "op-2", "op-1"]);
    expect(await cardRefundCameOffRowIds(db, "card_refund_still_owed_answer-gone")).toEqual([]);
    // A row that came off nothing is known by its key alone: no read, so a list of matches costs none.
    expect(await cardRefundCameOffRowIds({} as never, "booking_cancel_refund_recovery_b-1")).toEqual([]);
    expect(await chain("card_refund_still_owed_answer-none")).toBeNull();
    expect(await chain("card_refund_still_owed_answer-gone")).toBeNull();
    expect(await chain("card_refund_still_owed_answer-")).toBeNull();
  });
});

describe("the rows an undone match's debt came off (#5535 review)", () => {
  it("MUTATION: follows each undone answer and stops at a part close, whose rest no bank transfer paid", async () => {
    const operations = [
      op("op-1", "booking_cancel_refund_recovery_b-1"),
      op("op-2", "card_refund_still_owed_answer-ans1"),
      op("op-3", "card_refund_still_owed_answer-ans2"),
      op("op-4", "card_refund_still_owed_rec1"),
      op("op-5", "card_refund_still_owed_answer-ans3"),
    ];
    const db = store(operations, [closed("rec1", "op-1")], { ans1: "op-1", ans2: "op-2", ans3: "op-4" }) as never;
    expect(await undoneMatchRowIds(db, operations, "op-3")).toEqual(["op-2", "op-1"]);
    expect(await undoneMatchRowIds(db, operations, "op-5")).toEqual(["op-4"]);
    expect(await undoneMatchRowIds(db, operations, "op-4")).toEqual([]);
    expect(await undoneMatchRowIds(db, operations, "op-1")).toEqual([]);
  });
});

describe("a still-owed rest of a late capture's refund keeps INV-PAY-110's routing (review M4a)", () => {
  it("MUTATION: names the capture its origin refunds: an approval row's, or a failed-later row's on a late capture", async () => {
    const approval = op("op-approval", "late_capture_approval_refund_recovery_pi_late_1");
    const failedLater = op("op-failed", "card_refund_failed_later_re_9", { paymentIntentId: "pi_late_2" });
    const ordinary = op("op-cancel", "booking_cancel_refund_recovery_b-1");
    const db = store([approval, failedLater, ordinary], [closed("rec-a", "op-approval"), closed("rec-f", "op-failed"), closed("rec-c", "op-cancel")]) as never;
    expect(await lateCaptureIntentOfCardRefundOperation({ idempotencyKey: "card_refund_still_owed_rec-a", paymentIntentId: "pi_late_1" }, db)).toBe("pi_late_1");
    expect(await lateCaptureIntentOfCardRefundOperation({ idempotencyKey: "card_refund_still_owed_rec-f", paymentIntentId: "pi_late_2" }, db)).toBe("pi_late_2");
    expect(await lateCaptureIntentOfCardRefundOperation({ idempotencyKey: "card_refund_still_owed_rec-c", paymentIntentId: "pi_1" }, db)).toBeNull();
    // #5535: so does the debt of a match undone after the approval's row closed.
    const undone = store([approval], [], { ans1: "op-approval" }) as never;
    expect(await lateCaptureIntentOfCardRefundOperation({ idempotencyKey: "card_refund_still_owed_answer-ans1", paymentIntentId: "pi_late_1" }, undone)).toBe("pi_late_1");
  });
});

describe("a cancellation's card shortfall waits on a still-owed rest of its card part (review M4c)", () => {
  const task = { id: "task-1", kind: HAND_BACK, occurrenceKey: cancelCardShortfallOccurrenceKey("b-1", "bank"), bookingId: "b-1", paymentId: "p-1", booking: { memberId: "m-1" } };
  const settle = (db: unknown) => cardShortfallSettlement(task, db as never, { amountCents: 1_000, actingMemberId: "officer", format: {} as never });
  const dead = { status: "PENDING", attempts: 5, nextRetryAt: null, lastError: "Still owed after the treasurer paid part of a card refund another way (#4516)." };

  it("MUTATION: the rest of the cancel's own row, still owed, is a card refund stopped: the settle refuses", async () => {
    const cancel = op("op-cancel", "booking_cancel_refund_recovery_b-1", { status: "SUCCEEDED", attempts: 1 });
    const rest = op("op-rest", "card_refund_still_owed_rec-1", dead);
    await expect(settle(store([cancel, rest], [closed("rec-1", "op-cancel")]))).rejects.toThrow(CARD_SHORTFALL_CARD_STOPPED_MESSAGE);
    // #5535: so is the debt of the match an officer undid after the cancel's row closed.
    const again = op("op-again", "card_refund_still_owed_answer-ans1", dead);
    await expect(settle(store([cancel, again], [], { ans1: "op-cancel" }))).rejects.toThrow(CARD_SHORTFALL_CARD_STOPPED_MESSAGE);
  });

  it("the rest of another door's row (an appeal's) is not the cancel's card part: the settle goes ahead", async () => {
    const appeal = op("op-appeal", "refund_request_refund_req-1", { status: "SUCCEEDED", attempts: 1 });
    const rest = op("op-rest", "card_refund_still_owed_rec-1", dead);
    await expect(settle(store([appeal, rest], [closed("rec-1", "op-appeal")]))).resolves.toEqual({ preferTransactionIds: [] }); // ALP-1033: and its allocation leaves that rest's cash alone (any answer but null does)
  });
});
