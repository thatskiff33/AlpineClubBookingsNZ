// #5535 (`INV-PAY-176`): a refund an officer has said did not pay a debt is not
// counted against that debt by its amount and time.
import { describe, expect, it } from "vitest";

import { refundsPlacedByMarkOnly, type CardRefundLiveAnswerRow } from "@/lib/card-refund-live-answers";
import { openCardRefundOwedByOperation, openCardRefundOwedCents, type CardRefundOperationRow, type CardRefundOwedPaymentRow } from "@/lib/open-card-refund-owed";

const at = (minute: number) => new Date(Date.UTC(2026, 5, 20, 0, minute));

const debt = (over: Partial<CardRefundOperationRow> = {}): CardRefundOperationRow => ({
  id: "op-debt",
  type: "REFUND_BOOKING_MODIFICATION",
  status: "PENDING",
  idempotencyKey: "refund_request_refund_rr1",
  amountCents: 8_000,
  allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 8_000 }],
  paymentTransactionId: null,
  createdAt: at(10),
  succeededAt: null,
  ...over,
});

const answer = (over: Partial<CardRefundLiveAnswerRow>): CardRefundLiveAnswerRow => ({
  stripeRefundId: "re_dash",
  answered: false,
  source: "undo",
  paymentRecoveryOperationId: null,
  sliceIndex: null,
  ...over,
});

const owedWith = (dashboardRefundAnswers: CardRefundLiveAnswerRow[], recoveryOperations = [debt()]): CardRefundOwedPaymentRow => ({
  status: "PARTIALLY_REFUNDED",
  amountCents: 30_000,
  refundedAmountCents: 8_000,
  recoveryOperations,
  refunds: [{ stripeRefundId: "re_dash", paymentTransactionId: "txn-a", amountCents: 8_000, status: "succeeded", createdAt: at(20) }],
  dashboardRefundAnswers,
});

describe("a dashboard refund an officer has answered about", () => {
  it("MUTATION: one whose match was undone leaves the open debt owed", () => {
    expect(openCardRefundOwedCents(owedWith([answer({})]))).toBe(8_000);
  });

  it("MUTATION: one recorded as paying none of the debts leaves the open debt owed", () => {
    expect(openCardRefundOwedCents(owedWith([answer({ answered: true, source: "officer" })]))).toBe(8_000);
  });

  it.each([
    ["no answer at all", []],
    ["a question the app raised itself", [answer({ source: "automatic" })]],
    ["another refund's Undo", [answer({ stripeRefundId: "re_other" })]],
  ])("%s: the refund still counts by its amount and time", (_case, answers) => {
    expect(openCardRefundOwedCents(owedWith(answers))).toBe(0);
  });

  it("a mark still wins: the debt it is marked on is paid, whatever another answer says", () => {
    const marked = debt({ allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 8_000, madeRefundId: "re_dash" }] });
    expect(openCardRefundOwedCents(owedWith([answer({})], [marked]))).toBe(0);
  });

  it("MUTATION: a closed debt whose match was undone takes no other refund, so an equal one still pays the open debt it was made for", () => {
    const closed = debt({
      id: "op-closed", idempotencyKey: "refund_request_refund_rr2", status: "SUCCEEDED", createdAt: at(15), succeededAt: at(30),
      allocationPlan: [{ paymentTransactionId: "txn-a", amountCents: 8_000, owedAgain: true }],
    });
    const payment = owedWith([answer({})], [debt(), closed]);
    const own = { stripeRefundId: "re_own", paymentTransactionId: "txn-a", amountCents: 8_000, status: "succeeded", createdAt: at(25) };
    expect(openCardRefundOwedByOperation({ ...payment, refundedAmountCents: 16_000, refunds: [...payment.refunds, own] }).get("op-debt") ?? 0).toBe(0);
  });

  it("a superseded capture's slice is filled as before: its refund is not one officers answer about", () => {
    const superseded = debt({ id: "op-sup", type: "REFUND_SUPERSEDED_PAYMENT", allocationPlan: null, paymentTransactionId: "txn-a", idempotencyKey: "payment_recovery_refund_txn-a_pi_a" });
    expect(openCardRefundOwedByOperation(owedWith([answer({})], [superseded])).get("op-sup") ?? 0).toBe(0);
  });
});

it("names only the refunds an officer has said paid nothing here", () => {
  expect([
    ...refundsPlacedByMarkOnly([
      answer({ stripeRefundId: "undone" }),
      answer({ stripeRefundId: "none", answered: true, source: "officer" }),
      answer({ stripeRefundId: "asked", source: "automatic" }),
      answer({ stripeRefundId: "matched", answered: true, source: "automatic", paymentRecoveryOperationId: "op-debt", sliceIndex: 0 }),
      answer({ stripeRefundId: "named", answered: true, source: "officer", paymentRecoveryOperationId: "op-debt" }),
    ]),
  ]).toEqual(["undone", "none", "named"]);
});
