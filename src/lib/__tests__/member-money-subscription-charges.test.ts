import { describe, expect, it } from "vitest";
import { buildMemberMoneyBatch, type BuiltBatch, type MemberMoneyPlan } from "@/lib/member-money/internal/plan";
import { completeMemberMoneyBatch, type PostedRevenueLeg } from "@/lib/member-money/internal/components";
import {
  planJoiningFee,
  planSubscriptionCharge,
  planSubscriptionReceipt,
  planSubscriptionReduction,
  subscriptionComponentIdentity,
  type SubscriptionChargeFacts,
} from "@/lib/member-money/internal/subscription-charges";
import { memberMoneyEventKeys } from "@/lib/member-money";
import { allocateByLargestRemainder } from "@/lib/member-money/internal/tax";
import { MEMBER_MONEY_TEST_TAX_ANCHOR, memberMoneyTestContext } from "./support/member-money-fixtures";

/** #4519 (Ledger M7): R18, R19, the receipts and R20 as exact legs, before any database. */
const context = memberMoneyTestContext();
const facts = (cents: number[], overrides: Partial<SubscriptionChargeFacts> = {}): SubscriptionChargeFacts => ({
  chargeId: "charge1", recipientMemberId: "sam", billingBasis: "PER_MEMBER", chargedAmountCents: cents.reduce((sum, c) => sum + c, 0),
  components: cents.map((chargedAmountCents, index) => ({ id: `k${index}`, label: `Part ${index}`, chargedAmountCents })),
  coveredSubscriptionIds: ["sub-sam"], ...overrides,
});
const build = (plan: MemberMoneyPlan) => buildMemberMoneyBatch(context, plan);
const charge = (input: SubscriptionChargeFacts) => build(planSubscriptionCharge(input, { taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR }));
const legs = (batch: BuiltBatch) => batch.lines.map((line) => [line.account, line.side, line.amountCents]);
const net = (batch: BuiltBatch, account: string) => batch.lines.filter((line) => line.account === account)
  .reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);

/** The reduction completed as the store completes it, from the charge's own posted legs. */
function reduce(input: SubscriptionChargeFacts, reduceCents: number) {
  const posted = charge(input);
  return completeMemberMoneyBatch(build(planSubscriptionReduction({
    eventKey: memberMoneyEventKeys.subscriptionCancellation("p1"), chargeId: input.chargeId, reduceCents, debtor: { kind: "MEMBER", memberId: "sam" }, reason: "cancelled",
    components: input.components.map((c) => ({ chargeIdentity: subscriptionComponentIdentity(input.chargeId, c.id), grossCents: c.chargedAmountCents, taxCode: "GST_INCLUSIVE_1500BP" })),
  })), posted.lines.filter((line) => line.account === "SUBSCRIPTION_REVENUE") as PostedRevenueLeg[]);
}

describe("R18: a subscription charge", () => {
  it("charges $115 to the recipient as $100 income and $15 GST", () => {
    expect(legs(charge(facts([11_500])))).toEqual([
      ["MEMBER_RECEIVABLE", "DEBIT", 11_500], ["SUBSCRIPTION_REVENUE", "CREDIT", 10_000], ["GST_PAYABLE", "CREDIT", 1_500],
    ]);
    expect(legs(charge(facts([5_750])))).toEqual([
      ["MEMBER_RECEIVABLE", "DEBIT", 5_750], ["SUBSCRIPTION_REVENUE", "CREDIT", 5_000], ["GST_PAYABLE", "CREDIT", 750],
    ]);
  });

  it("charges a family once, whoever it covers, and names them as evidence", () => {
    const family = charge(facts([34_500], { billingBasis: "PER_FAMILY", coveredSubscriptionIds: ["s3", "s1", "s2"] }));
    expect(legs(family)).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 34_500], ["SUBSCRIPTION_REVENUE", "CREDIT", 30_000], ["GST_PAYABLE", "CREDIT", 4_500]]);
    expect(family.obligations).toMatchObject([{ memberId: "sam", faceCents: 34_500, evidence: { coveredSubscriptionIds: ["s1", "s2", "s3"] } }]);
  });

  it("rounds GST on each component, not on the total", () => {
    // GST in 4 cents is 0.52, so 1 cent each and 3 in all; GST in the 12-cent total would be 2.
    const small = charge(facts([4, 4, 4]));
    expect(small.lines.filter((line) => line.account === "GST_PAYABLE").map((line) => line.amountCents)).toEqual([1, 1, 1]);
    expect(small.lines.filter((line) => line.account === "SUBSCRIPTION_REVENUE").map((line) => line.amountCents)).toEqual([3, 3, 3]);
  });

  it("is an explicit ZERO when nothing is charged, and refuses components that do not add up", () => {
    expect(planSubscriptionCharge(facts([], { billingBasis: "NO_INVOICE" }), { taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR }).kind).toBe("ZERO");
    expect(() => charge(facts([10_000], { chargedAmountCents: 11_500 }))).toThrow(/do not add up/);
  });
});

describe("R19: a joining fee", () => {
  it("charges $23 as $20 income and $3 GST, and an exempt member as ZERO", () => {
    const plan = (feeAmountCents: number | null) => planJoiningFee({ memberId: "sam", feeAmountCents, taxAnchorDate: MEMBER_MONEY_TEST_TAX_ANCHOR });
    expect(legs(build(plan(2_300)))).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 2_300], ["JOINING_FEE_REVENUE", "CREDIT", 2_000], ["GST_PAYABLE", "CREDIT", 300]]);
    expect(plan(null).kind).toBe("ZERO");
    expect(() => plan(0)).toThrow(/positive integer cents/);
  });
});

describe("R07 and R08: a receipt", () => {
  it.each([["BANK", "XERO"], ["CASH", "OFFICER"]] as const)("moves the money into %s and applies nothing itself", (account, origin) => {
    const eventKey = memberMoneyEventKeys.subscriptionManualReceipt("charge1");
    const batch = build(planSubscriptionReceipt({ eventKey, chargeId: "charge1", account, origin, amountCents: 11_500, reason: "paid",
      source: { kind: "SUBSCRIPTION", id: "charge1", version: eventKey }, debtor: { kind: "MEMBER", memberId: "sam" } }));
    expect(legs(batch)).toEqual([[account, "DEBIT", 11_500], ["MEMBER_RECEIVABLE", "CREDIT", 11_500]]);
    expect(batch.applications).toEqual([]);
  });
});

describe("R20: part of a charge let off, in proportion (owner, 31 Dec 2026)", () => {
  it("takes $90 off a $100 fee and $50 levy as $60 and $30, at the split each was posted with", () => {
    const batch = reduce(facts([10_000, 5_000]), 9_000);
    const of = (component: string, account: string) => batch.lines.filter((line) => line.account === account && line.chargeIdentity === `subscription:charge1:${component}`)
      .reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
    expect([of("k0", "SUBSCRIPTION_REVENUE"), of("k0", "GST_PAYABLE")]).toEqual([5_218, 782]);
    expect([of("k1", "SUBSCRIPTION_REVENUE"), of("k1", "GST_PAYABLE")]).toEqual([2_609, 391]);
    expect(net(batch, "MEMBER_RECEIVABLE")).toBe(-9_000);
  });

  it("takes a whole charge out with no remainder leg", () => {
    expect(legs(reduce(facts([11_500]), 11_500))).toEqual([
      ["MEMBER_RECEIVABLE", "CREDIT", 11_500], ["SUBSCRIPTION_REVENUE", "DEBIT", 10_000], ["GST_PAYABLE", "DEBIT", 1_500],
    ]);
  });

  it("shares to the cent, the earliest first on a tie, never more than a part carries", () => {
    expect(allocateByLargestRemainder(10_001, [10_000, 5_000])).toEqual([6_667, 3_334]);
    expect(allocateByLargestRemainder(100, [500, 500, 500])).toEqual([34, 33, 33]);
    expect(allocateByLargestRemainder(5, [1, 1, 3])).toEqual([1, 1, 3]);
    expect(allocateByLargestRemainder(0, [0, 0])).toEqual([0, 0]);
  });

  it.each([0, -1, 11_501, 1.5])("refuses to let off %s cents of $115", (cents) => {
    expect(() => reduce(facts([11_500]), cents)).toThrow(/at most what it still carries/);
  });
});
