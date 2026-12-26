/**
 * #5355 (`INV-PAY-175`, owner decisions of 14 and 15 Nov 2026 on #4516): which reasons a task's Dismiss offers
 * (`handBackDismissReasons`), the one rule the queue payload and the doors ask, per sub-kind. The doors' locks and
 * writes are `manual-refund-task.test.ts` and, on PostgreSQL, `hand-back-dismiss-reasons.realdb.test.ts`.
 */
import { describe, expect, it, vi } from "vitest";

import { HAND_BACK_DISMISS_NO_AMOUNT } from "@/lib/manual-refund-task-dismiss-reason-copy";
import { handBackDismissReasons, journalHandBackDismissal, NO_HAND_BACK_DISPUTES, type PaymentHandBackTask } from "@/lib/manual-refund-task-hand-back-journal";

// The rule is pure, but its module imports the journal doors, which import the Prisma client: never built here.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const task = (facts: Partial<PaymentHandBackTask>): PaymentHandBackTask => ({
  id: "task-1", paymentId: "payment-1", status: "OPEN", createdAt: new Date("2026-06-01T00:00:00.000Z"), amountCents: 8_000, raisedAmountCents: 8_000,
  kind: "CANCELLED_BOOKING_HAND_BACK", occurrenceKey: null, partPaymentReviewPaymentId: null, reason: "Booking b cancelled", ...facts,
});
const ALL = ["paid-another-way", "club-keeps", "raised-in-error", "not-now"];

describe("handBackDismissReasons (#5355)", () => {
  it.each([
    ["a cash cancellation's hand-back", {}, false, ALL],
    ["a legacy row with no kind", { kind: null }, false, ALL],
    ["a card shortfall's bank part", { occurrenceKey: "cancel-card-shortfall:b" }, false, ALL],
    // Q3: no "club keeps it" on an edit's refund.
    ["an edit hand-back on a live booking", { occurrenceKey: "edit-refund-hand-back:mod-1" }, false, ["paid-another-way", "raised-in-error", "not-now"]],
    // #5740 (owner decision, 26 Dec 2026): the member may decline an appeal's bank part, which cancels it.
    ["an appeal's bank part", { occurrenceKey: "refund-request-hand-back:req-1" }, true, ALL],
    ["an appeal's bank part with no amount", { occurrenceKey: "refund-request-hand-back:req-1", amountCents: null, raisedAmountCents: null }, true, ["paid-another-way", "raised-in-error", "not-now"]],
    // INV-PAY-117: the cancellation counted it as going back, so it is paid or left open.
    ["an edit hand-back on a cancelled booking", { occurrenceKey: "edit-refund-hand-back:mod-1" }, true, ["paid-another-way", "not-now"]],
    ["a hand-back with no amount to keep", { amountCents: null, raisedAmountCents: null }, false, ["paid-another-way", "raised-in-error", "not-now"]],
  ])("%s offers its reasons", (_label, facts, cancelled, expected) => {
    expect(handBackDismissReasons(task(facts), NO_HAND_BACK_DISPUTES, cancelled)).toEqual(expected);
  });

  it.each([
    // Owner decision, 15 Nov 2026: a part to check keeps its plain Dismiss.
    ["a card shortfall's part to check", { occurrenceKey: "cancel-card-shortfall:b:check" }],
    ["a part-payment review", { partPaymentReviewPaymentId: "payment-1", amountCents: null, raisedAmountCents: null }],
    ["a group organiser's hand-back", { occurrenceKey: "group-organiser-hand-back:settle-1" }],
    ["organiser-extra raced cash", { occurrenceKey: "edit-refund-hand-back:organiser-extra-mod-1" }],
    ["a late capture held for the treasurer", { kind: "DELETED_BOOKING_LATE_CAPTURE" }],
  ])("%s asks no reason: it keeps its own Dismiss", (_label, facts) => {
    expect(handBackDismissReasons(task(facts), NO_HAND_BACK_DISPUTES, true)).toEqual([]);
  });

  it("INV-PAY-157 unchanged: a disputed card payment's hand-back follows its dispute rules, never the four-way reasons", () => {
    const disputes = [{ stripeDisputeId: "dp_1", status: "LOST" as const, amountCents: 8_000, paymentId: "payment-1" }];
    expect(handBackDismissReasons(task({}), { disputes, paymentTasks: [] }, true)).toEqual([]);
    // A dispute on another payment (a group settlement's) is not this task's: it asks the reasons.
    expect(handBackDismissReasons(task({}), { disputes: [{ ...disputes[0]!, paymentId: null }], paymentTasks: [] }, true)).toEqual(ALL);
  });

  it("a disputed card payment's hand-back with no amount recorded is refused: the dispute rules have nothing to set a loss against", () => {
    const disputes = [{ stripeDisputeId: "dp_1", status: "LOST" as const, amountCents: 8_000, paymentId: "payment-1" }];
    const noAmount = task({ amountCents: null, raisedAmountCents: null });
    expect(journalHandBackDismissal(noAmount, { disputes, paymentTasks: [] })).toMatchObject({ refusal: HAND_BACK_DISMISS_NO_AMOUNT, withdraws: false, asksReason: false, reduction: null });
    expect(handBackDismissReasons(noAmount, { disputes, paymentTasks: [] }, true)).toEqual([]);
    // CONTROL: with no dispute on its payment it asks the reasons, less "club keeps" (nothing to keep).
    expect(journalHandBackDismissal(noAmount, NO_HAND_BACK_DISPUTES)).toMatchObject({ refusal: null, asksReason: true });
  });
});
