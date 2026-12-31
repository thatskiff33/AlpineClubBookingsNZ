/**
 * The cancel's money, and its preview, with part of the refund on hold
 * (ALP-1230, `INV-PAY-195`): the held part is exactly what the policy would have
 * paid of it, and the fee and the applied credit are the whole refund's.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { previewWithHeldRefund } from "@/lib/cancel-preview-answer";
import { moneyWithHeldRefund, paidCancellationMoney } from "@/lib/paid-cancellation-money";
import { calculateCancellationPreview } from "@/lib/policies/booking-route-decisions";
import { requireCalendarDate } from "@/lib/club-time";

const policyOf = (percent: number, feeCents = 0) => [{ daysBeforeStay: 0, refundPercentage: percent, creditRefundPercentage: percent, fixedFeeCents: feeCents, creditFixedFeeCents: feeCents }] as never;
/** $400 paid, $200 of it refunded, on a booking still worth $200. */
const size = (percent: number, { feeCents = 0, creditCents = 0 } = {}) => (leftAloneCents: number) =>
  paidCancellationMoney({
    payment: { amountCents: 40_000, refundedAmountCents: 20_000, changeFeeCents: 0, creditAppliedCents: creditCents },
    openNonCancellationHandBackCents: leftAloneCents, finalPriceCents: 20_000 + creditCents, appliedCreditCents: creditCents, restoresToMemberLedger: true,
    days: 10, policy: policyOf(percent, feeCents), refundMethod: "credit", capAppliedCredit: false,
  });
const held = (heldCents: number, waitingCents = 0) => ({ spokenForCents: waitingCents, heldCents, leftAloneIfSecondCents: heldCents, waiting: waitingCents ? { cents: waitingCents } : null });

describe("the cancel's money", () => {
  it.each([[100, 20_000], [50, 10_000], [0, 0]])("MUTATION: at %i%% holds exactly what the policy would have paid", (percent, newlyHeldCents) => {
    const answer = moneyWithHeldRefund(held(20_000), size(percent));
    expect(answer.newlyHeldCents).toBe(newlyHeldCents);
    expect(answer.money.refundAmountCents).toBe(0);
  });

  it("pays the part nothing holds, and the two make the policy's whole refund", () => {
    const { money, newlyHeldCents } = moneyWithHeldRefund(held(5_000), size(50));
    expect([money.refundAmountCents, newlyHeldCents]).toEqual([7_500, 2_500]);
  });

  it("MUTATION: a fixed fee is charged once, and applied credit comes back as it would with nothing held", () => {
    const whole = size(100, { feeCents: 3_000, creditCents: 10_000 })(0);
    const { money, newlyHeldCents } = moneyWithHeldRefund(held(20_000), size(100, { feeCents: 3_000, creditCents: 10_000 }));
    expect(newlyHeldCents).toBe(whole.refundAmountCents);
    expect(newlyHeldCents).toBe(17_000);
    expect(money.creditToRestoreCents).toBe(whole.creditToRestoreCents);
  });

  it("MUTATION: the held part is never kept: no fee, and no GST on one, is posted for money the policy owes", () => {
    const whole = size(50)(0);
    const { money, newlyHeldCents } = moneyWithHeldRefund(held(20_000), size(50));
    expect(newlyHeldCents).toBe(10_000);
    expect(money).toEqual({ ...whole, refundAmountCents: whole.refundAmountCents - 10_000 });
    expect([money.ledgerKeptCents, money.policyKeptCents, money.retainedAmountCents]).toEqual([10_000, 10_000, 10_000]);
  });

  it("MUTATION: a request already waiting keeps its amount, and only the rest is newly held", () => {
    expect(moneyWithHeldRefund(held(20_000, 10_000), size(50)).newlyHeldCents).toBe(5_000);
    // Nothing more held: what it promises is left alone and the rest is paid.
    const { money, newlyHeldCents } = moneyWithHeldRefund(held(10_000, 10_000), size(100));
    expect([money.refundAmountCents, newlyHeldCents]).toEqual([10_000, 0]);
  });

  it("MUTATION: where an officer's task pays it all, says what of it a second refund would leave owed", () => {
    const officer = { spokenForCents: 0, heldCents: 0, leftAloneIfSecondCents: 5_000 };
    expect(moneyWithHeldRefund(officer, size(100))).toMatchObject({ money: { refundAmountCents: 20_000 }, newlyHeldCents: 0, owedIfSecondCents: 15_000 });
    expect(moneyWithHeldRefund(null, size(100)).owedIfSecondCents).toBe(20_000);
  });
});

describe("the cancel's preview", () => {
  const preview = (percent: number) => (leftAloneCents: number) =>
    calculateCancellationPreview({
      payment: { amountCents: 40_000, refundedAmountCents: 20_000, changeFeeCents: 0, creditAppliedCents: 0 }, openNonCancellationHandBackCents: leftAloneCents,
      finalPriceCents: 20_000, checkIn: new Date("2027-08-01T00:00:00.000Z"), policyRules: policyOf(percent), todayAtClub: requireCalendarDate("2026-07-01"), capAppliedCredit: false,
    });

  it("MUTATION: promises what the cancel pays and says what it holds, never as kept", () => {
    const { preview: shown, heldForCheckCents } = previewWithHeldRefund(held(20_000), "credit", preview(100));
    expect(shown).toMatchObject({ refundAmountCents: 0, creditRefundAmountCents: 0, keptAmountCents: 0 });
    expect(heldForCheckCents).toBe(20_000);
  });

  it("says what is already on hold, added to what the cancel would add", () => {
    expect(previewWithHeldRefund(held(20_000, 10_000), "credit", preview(100)).heldForCheckCents).toBe(20_000);
    expect(previewWithHeldRefund(held(10_000, 10_000), "credit", preview(100)).heldForCheckCents).toBe(10_000);
    expect(previewWithHeldRefund(null, "credit", preview(100))).toEqual({ preview: preview(100)(0), heldForCheckCents: 0 });
  });
});
