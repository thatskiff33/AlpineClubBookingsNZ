/**
 * The paid cancellation's money in one call (#3611): the refund and the restore
 * are the policy's own figures, unchanged; the CANCELLED event's retained figure
 * and the ledger's kept figure come from the same call and differ by exactly the
 * applied credit the tier did not restore (design §5.1).
 */
import { describe, expect, it, vi } from "vitest";

import { cancelRefundableBaseCents } from "@/lib/booking-payment-state";
import { cancelCashHeldBackByCharge, cancelCashHeldBackCents, cancelNotOwnedCents, paidCancellationMoney } from "@/lib/paid-cancellation-money";
import {
  calculateAppliedCreditRestore,
  calculateRefundAmount,
  type CancellationRule,
} from "@/lib/policies/cancellation";

const FIFTY: CancellationRule[] = [{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 0 }];
const FIFTY_FEE: CancellationRule[] = [{ daysBeforeStay: 0, refundPercentage: 50, fixedFeeCents: 2_000 }];

function money(over: {
  amountCents: number;
  refundedAmountCents?: number;
  changeFeeCents?: number;
  creditAppliedCents?: number;
  appliedCreditCents?: number;
  finalPriceCents: number;
  policy?: CancellationRule[];
  restoresToMemberLedger?: boolean;
}) {
  const payment = {
    amountCents: over.amountCents,
    refundedAmountCents: over.refundedAmountCents ?? 0,
    changeFeeCents: over.changeFeeCents ?? 0,
    creditAppliedCents: over.creditAppliedCents ?? 0,
  };
  return {
    payment,
    result: paidCancellationMoney({
      payment,
      openNonCancellationHandBackCents: 0,
      finalPriceCents: over.finalPriceCents,
      appliedCreditCents: over.appliedCreditCents ?? payment.creditAppliedCents,
      restoresToMemberLedger: over.restoresToMemberLedger ?? true,
      // #3809: no edit ran through the give-back, so main's uncapped credit (`INV-PAY-115`).
      capAppliedCredit: false,
      days: 10,
      policy: over.policy ?? FIFTY,
      refundMethod: "card",
    }),
  };
}

describe("paidCancellationMoney", () => {
  it("returns the policy's own refund and restore, unchanged", () => {
    const { payment, result } = money({ amountCents: 15_000, creditAppliedCents: 5_000, finalPriceCents: 20_000, policy: FIFTY_FEE });
    const base = cancelRefundableBaseCents({ ...payment, openNonCancellationHandBackCents: 0, finalPriceCents: 20_000 });
    expect(result.refundableBaseCents).toBe(base);
    expect(result.refundAmountCents).toBe(calculateRefundAmount(base, 10, FIFTY_FEE, "card").refundAmountCents);
    expect(result.creditToRestoreCents).toBe(calculateAppliedCreditRestore(5_000, base, 10, FIFTY_FEE).creditRestoredCents);
  });

  it("the review's B1 example: price $200, $50 credit, $150 card, 50% — the event retains $75, the ledger keeps $100", () => {
    const { result } = money({ amountCents: 15_000, creditAppliedCents: 5_000, finalPriceCents: 20_000 });
    expect(result).toMatchObject({ refundAmountCents: 7_500, creditRestoredCents: 2_500, retainedAmountCents: 7_500, ledgerKeptCents: 10_000 });
    expect(result.ledgerKeptCents).toBe(result.retainedAmountCents + 5_000 - result.creditRestoredCents);
  });

  it("the retained figure is the CANCELLED event's own: paid less refunded, never below zero", () => {
    const { result } = money({ amountCents: 20_000, changeFeeCents: 1_500, finalPriceCents: 18_500 });
    expect(result.retainedAmountCents).toBe(Math.max(result.paidAmountCents - result.refundAmountCents, 0));
  });

  it("reads the credit ACTUALLY applied where the mirror says none (review X1): the ledger keeps it", () => {
    const { result } = money({ amountCents: 20_000, creditAppliedCents: 0, appliedCreditCents: 3_000, finalPriceCents: 20_000 });
    expect(result.creditRestoredCents).toBe(0);
    expect(result.ledgerKeptCents).toBe(result.retainedAmountCents + 3_000);
  });

  it("D1: the policy's own kept figure equals the ledger's whenever nothing outside the policy is held", () => {
    for (const over of [
      { amountCents: 20_000, finalPriceCents: 20_000 },
      { amountCents: 15_000, creditAppliedCents: 5_000, finalPriceCents: 20_000, policy: FIFTY_FEE },
      { amountCents: 21_500, changeFeeCents: 1_500, finalPriceCents: 20_000, policy: FIFTY_FEE },
    ]) {
      const { result } = money(over);
      expect(result.policyKeptCents).toBe(result.ledgerKeptCents);
    }
  });

  it("D1: an edit's kept-back reduction is kept beyond the policy, even at a 100% tier, and named", () => {
    // $200 paid, the price reduced to $150 with $5 refunded, then cancelled at 100%.
    const { result } = money({ amountCents: 20_000, refundedAmountCents: 500, finalPriceCents: 15_000, policy: [{ daysBeforeStay: 0, refundPercentage: 100 }] });
    expect(result).toMatchObject({ refundAmountCents: 15_000, policyKeptCents: 0, ledgerKeptCents: 4_500, paidAboveRefundableCents: 4_500 });
  });

  it("D1: the difference is exactly paid-above-refundable plus applied credit beyond the mirror", () => {
    for (const over of [
      { amountCents: 23_000, finalPriceCents: 20_000 },
      { amountCents: 20_000, creditAppliedCents: 0, appliedCreditCents: 3_000, finalPriceCents: 20_000 },
      { amountCents: 15_000, creditAppliedCents: 5_000, appliedCreditCents: 1_000, finalPriceCents: 20_000, policy: FIFTY_FEE },
    ]) {
      const { result } = money(over);
      expect(result.ledgerKeptCents - result.policyKeptCents).toBe(result.paidAboveRefundableCents + result.appliedCreditBeyondMirrorCents);
    }
  });

  it("predicts the restore's own cap at the applied rows, and no restore without a member ledger", () => {
    expect(money({ amountCents: 15_000, creditAppliedCents: 5_000, appliedCreditCents: 1_000, finalPriceCents: 20_000 }).result.creditRestoredCents).toBe(1_000);
    expect(money({ amountCents: 15_000, creditAppliedCents: 5_000, finalPriceCents: 20_000, restoresToMemberLedger: false }).result.creditRestoredCents).toBe(0);
  });
});

// ALP-1048 (`INV-PAY-117`, `INV-PAY-150`): the payment's cash a cancellation counts as not its own, beside the open
// edit hand-backs: what its card plan leaves alone. The claim and its preview both net it; the realdb proof is
// `door-card-refund-attribution-more.realdb.test.ts`.
describe("cancelCashHeldBackCents (ALP-1048)", () => {
  const heldBack = { superseded: { byTransaction: new Map([["txn-a", 2_000]]), totalCents: 2_000 }, byTransaction: new Map([["txn-a", 2_000], ["txn-b", 5_000]]), owedHeldCents: 5_000 };

  it("nets the superseded hold-back and the card refunds open rows still owe", () => {
    // MUTATION: net the superseded total alone and this reads 2_000.
    expect(cancelCashHeldBackCents(heldBack, { organiserCard: false })).toBe(7_000);
  });

  it("an organiser-paid joiner nets the superseded hold-back alone: its base already counts every child refund owed", () => {
    // MUTATION: net the owed cash here too and this reads 7_000, the joiner's owed refund counted twice.
    expect(cancelCashHeldBackCents(heldBack, { organiserCard: true })).toBe(2_000);
  });

  it.each([true, false])("the same cash by charge, a lost dispute's to set against its own charge (ALP-1371), organiser-paid: %s", (organiserCard) => {
    // MUTATION: hand back every charge's cash for an organiser-paid joiner too and it reads 7_000 beside 2_000.
    const byCharge = cancelCashHeldBackByCharge(heldBack, { organiserCard });
    expect([...byCharge.values()].reduce((sum, cents) => sum + cents, 0)).toBe(cancelCashHeldBackCents(heldBack, { organiserCard }));
  });

  it("a $200.00 payment with $50.00 owed by another door's card refund tiers $150.00, never the cash in flight", () => {
    const payment = { amountCents: 20_000, refundedAmountCents: 0, changeFeeCents: 0, creditAppliedCents: 0 };
    const owed = { superseded: { byTransaction: new Map<string, number>(), totalCents: 0 }, byTransaction: new Map([["txn-a", 5_000]]), owedHeldCents: 5_000 };
    const result = paidCancellationMoney({
      payment,
      openNonCancellationHandBackCents: cancelCashHeldBackCents(owed, { organiserCard: false }),
      finalPriceCents: 20_000,
      appliedCreditCents: 0,
      restoresToMemberLedger: true,
      capAppliedCredit: false,
      days: 10,
      policy: [{ daysBeforeStay: 0, refundPercentage: 100, fixedFeeCents: 0 }],
      refundMethod: "card",
    });
    expect(result.refundableBaseCents).toBe(15_000);
    expect(result.refundAmountCents).toBe(15_000);
    // The owed $50.00 is the other door's to send, never retained by the club.
    expect(result.retainedAmountCents).toBe(0);
  });
});

// ALP-1060 (`INV-SSOT`): the one sum every cancel nets, the open edit hand-backs read from the payment plus the hold-back.
describe("cancelNotOwnedCents (ALP-1060)", () => {
  const heldBack = { superseded: { byTransaction: new Map([["txn-a", 2_000]]), totalCents: 2_000 }, byTransaction: new Map([["txn-a", 2_000], ["txn-b", 5_000]]), owedHeldCents: 5_000 };
  const db = (openCents: number | null) => {
    const aggregate = vi.fn().mockResolvedValue({ _sum: { amountCents: openCents } });
    return { aggregate, db: { manualRefundTask: { aggregate } } as unknown as Parameters<typeof cancelNotOwnedCents>[0] };
  };

  it("adds the payment's open hand-backs to the hold-back, joiner or not", async () => {
    const own = db(3_000);
    // MUTATION: drop either term and these read 7_000 / 3_000, or 3_000 / 2_000.
    expect(await cancelNotOwnedCents(own.db, "pay-1", heldBack, { organiserCard: false })).toBe(10_000);
    expect(own.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ paymentId: "pay-1" }) }));
    expect(await cancelNotOwnedCents(db(3_000).db, "pay-1", heldBack, { organiserCard: true })).toBe(5_000);
  });

  it("no open hand-back leaves the hold-back alone", async () => {
    expect(await cancelNotOwnedCents(db(null).db, "pay-1", heldBack, { organiserCard: false })).toBe(7_000);
  });
});
