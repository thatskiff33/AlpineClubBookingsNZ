import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/payment-recovery-alert", () => ({ alertPaymentRecoveryOfficers: vi.fn() }));
import { inlineRefundAfterAttempt, planAfterAttempt } from "@/lib/refused-card-refund-retry";

describe("a refused slice never takes another piece's key (ALP-1203)", () => {
  const a = { paymentTransactionId: "txn_a", amountCents: 1000 };
  const refusal = (slice: typeof a) => ({ status: "failed", slice, refundId: "re_refused" });
  it.each(["failed", "canceled"])("keeps equal halves distinct after a %s answer, inline and on the runner", (status) => {
    const rest = { ...a, cutFrom: [{ ...a, amountCents: 2000, stripeKey: "prefix_txn_a_2000" }] };
    const paid = { ...rest, stripeKeySuffix: "refused1", madeRefundId: "re_hand" };
    const expected = [{ ...rest, stripeKeySuffix: "refused2" }, paid];
    expect(planAfterAttempt([rest, paid], [{ ...refusal(rest), status }])).toEqual(expected);
    const inline = inlineRefundAfterAttempt([rest, paid], { refunds: [
      { status, refundId: "re_refused", paymentIntentId: "pi_a" },
      { status: "succeeded", refundId: "re_hand", paymentIntentId: "pi_a" },
    ] });
    expect(inline.plan).toEqual(expected);
    expect(inline.unmadeCents).toBe(a.amountCents);
  });

  it("reserves old keys, current sibling keys and the fresh keys allocated earlier in the same attempt", () => {
    const former = { ...a, stripeKey: "prefix_txn_a_1000_refused2" };
    const left = { ...a, cutFrom: [former] };
    const right = { ...a, stripeKeySuffix: "refused1" };
    const plan = [left, right];
    const before = structuredClone(plan);
    const expected = [{ ...left, stripeKeySuffix: "refused3" }, { ...right, stripeKeySuffix: "refused4" }];
    expect(planAfterAttempt(plan, plan.map(refusal))).toEqual(expected);
    expect(inlineRefundAfterAttempt(plan, { refunds: plan.map(() => ({ status: "failed", refundId: "re_no", paymentIntentId: "pi_a" })) }).plan).toEqual(expected);
    expect(plan).toEqual(before);
  });

  it("moves beyond a sibling's earlier generations too, including generations above nine", () => {
    const other = { ...a, stripeKeySuffix: "refused10", madeRefundId: "re_hand" };
    const rest = { ...a, stripeKeySuffix: "refused2" };
    expect(planAfterAttempt([rest, other], [refusal(rest)])).toEqual([{ ...rest, stripeKeySuffix: "refused11" }, other]);
  });

});
