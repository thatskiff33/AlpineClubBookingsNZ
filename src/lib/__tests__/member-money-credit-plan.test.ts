/**
 * The member-credit posting plans (#4517, Ledger M5a and M5c; design R09, R10, R11, R22, D4). Pure: each plan is built into a
 * batch here, so a plan the builder would refuse fails this file, not a door. What the store and PostgreSQL then
 * accept (lot caps, the member key, restore links) is `member-money-credit.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { OWN_MONEY_RECEIPT_ACCOUNTS } from "@/lib/admin-credit-grant-account";
import { memberMoneyEventKeys, MemberMoneyPlanError, type MemberMoneyPlan } from "@/lib/member-money";
import {
  CONVERTED_CREDIT_FUNDING_ACCOUNT,
  CREDIT_DEDUCTION_COUNTERPART_ACCOUNT,
  creditDeductionCounterpart,
  CREDIT_RESTORE_LINK_VERSION,
  OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT,
  planCreditApplication,
  planCreditDeduction,
  planCreditGiveBack,
  planCreditGrant,
  planCreditMergeTransfer,
  planCreditOutsideSpend,
  planCreditRestore,
  type CreditApproval,
} from "@/lib/member-money/internal/credit-plan";
import { buildMemberMoneyBatch } from "@/lib/member-money/internal/plan";
import { memberMoneyTestContext } from "./support/member-money-fixtures";

const context = memberMoneyTestContext();
const booking = { bookingId: "b1", lodgeId: "l1" };
const common = { memberId: "m1", origin: "APP" as const, reason: "test" };
const approval: CreditApproval = { requestId: "req-1", requesterId: "officer-1", approverId: "treasurer-1", reason: "goodwill" };
const legs = (plan: MemberMoneyPlan) => buildMemberMoneyBatch(context, plan).lines
  .map(({ account, side, amountCents, creditLotId, bookingId }) => [account, side, amountCents, creditLotId, bookingId]);

function refusal(build: () => unknown): readonly string[] {
  try {
    build();
  } catch (error) {
    if (error instanceof MemberMoneyPlanError) return error.problems;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("R09 and R11 grants", () => {
  it("R09 moves the give-back from the booking's receivable to the new lot", () => {
    const plan = planCreditGrant({ ...common, rule: "R09", memberCreditId: "c1", cents: 4000, booking, from: { account: "MEMBER_RECEIVABLE" } });
    expect(plan.kind).toBe("CREDIT_GRANT");
    expect(plan.eventKey).toBe("credit:c1");
    expect(legs(plan)).toEqual([
      ["MEMBER_RECEIVABLE", "DEBIT", 4000, null, "b1"],
      ["MEMBER_CREDIT", "CREDIT", 4000, "c1", null],
    ]);
  });

  it("R09 from a refund debt debits that debt alone, never the receivable as well", () => {
    const plan = planCreditGrant({ ...common, rule: "R09", memberCreditId: "c1", cents: 4000, booking,
      from: { account: "REFUND_PAYABLE", obligationKey: "refund-obligation|cancellation|b1" } });
    const built = buildMemberMoneyBatch(context, plan).lines;
    expect(built.map((line) => line.account)).toEqual(["REFUND_PAYABLE", "MEMBER_CREDIT"]);
    expect(built[0]).toMatchObject({ side: "DEBIT", obligationKey: "refund-obligation|cancellation|b1", memberId: "m1" });
  });

  it("R11 goodwill debits GOODWILL and carries the approval; own money debits the account it arrived in", () => {
    const goodwill = planCreditGrant({ ...common, origin: "OFFICER", rule: "R11", memberCreditId: "c2", cents: 2500, approval, funding: { kind: "GOODWILL" } });
    expect(legs(goodwill)).toEqual([["GOODWILL", "DEBIT", 2500, null, null], ["MEMBER_CREDIT", "CREDIT", 2500, "c2", null]]);
    expect(goodwill.actorMemberId).toBe("treasurer-1");
    expect(buildMemberMoneyBatch(context, goodwill).lines[1]!.evidence).toMatchObject({ approval });
    const debited = OWN_MONEY_RECEIPT_ACCOUNTS.map((receiptAccount) => legs(planCreditGrant({ ...common, origin: "OFFICER", rule: "R11",
      memberCreditId: "c3", cents: 2500, approval, funding: { kind: "OWN_MONEY", receiptAccount } }))[0]![0]);
    expect(Object.fromEntries(OWN_MONEY_RECEIPT_ACCOUNTS.map((account, index) => [account, debited[index]])))
      .toEqual({ MEMBER_RECEIPTS_BANK: "BANK", STRIPE_BANK: "STRIPE_CLEARING" });
    expect(OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT).toEqual({ MEMBER_RECEIPTS_BANK: "BANK", STRIPE_BANK: "STRIPE_CLEARING" });
  });

  it("no grant posts revenue or GST: there is no income at the grant", () => {
    const fundings = [{ kind: "GOODWILL" as const }, ...OWN_MONEY_RECEIPT_ACCOUNTS.map((receiptAccount) => ({ kind: "OWN_MONEY" as const, receiptAccount }))];
    for (const funding of fundings) {
      const accounts = legs(planCreditGrant({ ...common, origin: "OFFICER", rule: "R11", memberCreditId: "c4", cents: 999, approval, funding })).map(([account]) => account);
      expect(accounts.some((account) => String(account).endsWith("_REVENUE") || account === "GST_PAYABLE")).toBe(false);
    }
  });

  it("accepts an R11 grant a system approved, with no person on it, and refuses a blank reason", () => {
    const granted = planCreditGrant({
      ...common, rule: "R11", memberCreditId: "c-age", cents: 400,
      approval: { system: true, requestId: "adj-1", reason: "age-up credit" },
      funding: { kind: "GOODWILL" }, evidence: { classification: "age-up" },
    });
    expect(granted.actorMemberId).toBeNull();
    expect(buildMemberMoneyBatch(context, granted).lines[0]!.evidence).toMatchObject({
      classification: "age-up", approval: { system: true, requestId: "adj-1", reason: "age-up credit" },
    });
    expect(refusal(() => planCreditGrant({
      ...common, rule: "R11", memberCreditId: "c-blank", cents: 100,
      approval: { system: true, requestId: "adj-1", reason: " " }, funding: { kind: "GOODWILL" },
    }))).toEqual(["an R11 grant a system approved needs its request and the reason"]);
    expect(refusal(() => planCreditGrant({
      ...common, rule: "R11", memberCreditId: "c-open", cents: 100,
      approval: { system: true, requestId: "batch-1", reason: "opening balance" }, funding: { kind: "GOODWILL" },
    }))).toEqual(["a system-approved R11 grant is only an age-up"]);
  });

  it("refuses an R11 grant without its approval or with an unknown receipt account", () => {
    expect(refusal(() => planCreditGrant({ ...common, rule: "R11", memberCreditId: "c5", cents: 100,
      approval: { ...approval, approverId: " " }, funding: { kind: "GOODWILL" } }))).toEqual([
      "an R11 grant needs its approval: the request, its requester, its approver and the reason",
    ]);
    expect(refusal(() => planCreditGrant({ ...common, rule: "R11", memberCreditId: "c5", cents: 100,
      approval: undefined as never, funding: { kind: "GOODWILL" } }))).toHaveLength(1);
    expect(refusal(() => planCreditGrant({ ...common, rule: "R11", memberCreditId: "c5", cents: 100, approval,
      funding: { kind: "OWN_MONEY", receiptAccount: "PETTY_CASH" as never } }))).toEqual([
      "an R11 grant is funded by goodwill, by the member's own money in a known receipt account, or by a converted Xero document",
    ]);
  });
});

describe("R10 application and give-back", () => {
  it("spends each slice in the caller's order, collecting it onto the charge from a receivable leg naming that lot", () => {
    const plan = planCreditApplication({ ...common, memberCreditId: "a1", booking, obligationKey: "booking-charge:b1",
      slices: [{ creditLotId: "lot-b", cents: 300 }, { creditLotId: "lot-a", cents: 700 }] });
    expect(plan.kind).toBe("CREDIT_APPLICATION");
    expect(legs(plan)).toEqual([
      ["MEMBER_CREDIT", "DEBIT", 300, "lot-b", "b1"], ["MEMBER_RECEIVABLE", "CREDIT", 300, "lot-b", "b1"],
      ["MEMBER_CREDIT", "DEBIT", 700, "lot-a", "b1"], ["MEMBER_RECEIVABLE", "CREDIT", 700, "lot-a", "b1"],
    ]);
    expect(buildMemberMoneyBatch(context, plan).applications.map(({ source, amountCents, obligationKey }) => [source, amountCents, obligationKey]))
      .toEqual([[{ line: 1 }, 300, "booking-charge:b1"], [{ line: 3 }, 700, "booking-charge:b1"]]);
  });

  it("refuses an empty, repeated or non-positive slice", () => {
    const apply = (slices: { creditLotId: string; cents: number }[]) => () =>
      planCreditApplication({ ...common, memberCreditId: "a1", booking, obligationKey: "o", slices });
    expect(refusal(apply([]))).toEqual(["a credit application needs at least one lot slice"]);
    expect(refusal(apply([{ creditLotId: "x", cents: 1 }, { creditLotId: "x", cents: 2 }]))).toEqual(["a credit application names lot x twice"]);
    expect(refusal(apply([{ creditLotId: "x", cents: 0 }]))).toEqual(["a credit application needs positive integer cents for each lot"]);
  });

  it("a give-back reverses the named application exactly, and keeps the rest applied by collecting it again", () => {
    const plan = planCreditGiveBack({ ...common, memberCreditId: "g1", booking, releases: [{
      applicationId: "app-1", sourceLineId: "line-1", obligationKey: "booking-charge:b1", creditLotId: "lot-a", applicationCents: 700, keepCents: 200,
    }] });
    expect(legs(plan)).toEqual([
      ["MEMBER_RECEIVABLE", "DEBIT", 700, "lot-a", "b1"], ["MEMBER_CREDIT", "CREDIT", 700, "lot-a", "b1"],
      ["MEMBER_CREDIT", "DEBIT", 200, "lot-a", "b1"], ["MEMBER_RECEIVABLE", "CREDIT", 200, "lot-a", "b1"],
    ]);
    expect(buildMemberMoneyBatch(context, plan).applications.map(({ source, amountCents, reversesApplicationId }) => [source, amountCents, reversesApplicationId]))
      .toEqual([[{ lineId: "line-1" }, 700, "app-1"], [{ line: 3 }, 200, null]]);
    expect(refusal(() => planCreditGiveBack({ ...common, memberCreditId: "g1", booking, releases: [{
      applicationId: "app-1", sourceLineId: "line-1", obligationKey: "o", creditLotId: "lot-a", applicationCents: 700, keepCents: 700,
    }] }))).toEqual(["a credit give-back of application app-1 returns between one cent and all of it"]);
    expect(refusal(() => planCreditGiveBack({ ...common, memberCreditId: "g1", booking, releases: [{
      applicationId: "app-1", sourceLineId: " ", obligationKey: "o", creditLotId: "lot-a", applicationCents: 700, keepCents: 0,
    }] }))).toEqual(["a credit give-back names each application, its source line, its obligation and its lot"]);
    expect(refusal(() => planCreditGiveBack({ ...common, memberCreditId: "g1", booking, releases: [] })))
      .toEqual(["a credit give-back names at least one posted application"]);
  });
});

describe("R10 restore", () => {
  const restore = (restores: { bookingId: string; appliedCreditIds: string[] }) => planCreditRestore({
    ...common, restoreRowId: "r1", booking, cents: 500, restores, to: { account: "MEMBER_RECEIVABLE" } });

  it("is a CREDIT_RESTORE onto its own new lot, linked to each applied row it restores", () => {
    const plan = restore({ bookingId: "b1", appliedCreditIds: ["a1", "a2"] });
    expect(plan.kind).toBe("CREDIT_RESTORE");
    expect(plan.eventKey).toBe("credit-restore:r1");
    expect(legs(plan)).toEqual([["MEMBER_RECEIVABLE", "DEBIT", 500, null, "b1"], ["MEMBER_CREDIT", "CREDIT", 500, "r1", "b1"]]);
    const built = buildMemberMoneyBatch(context, plan);
    expect(built.sources.filter((s) => s.version === CREDIT_RESTORE_LINK_VERSION).map(({ kind, id }) => [kind, id]))
      .toEqual([["CREDIT", "a1"], ["CREDIT", "a2"]]);
    expect(built.lines.map((line) => line.evidence)).toEqual([expect.objectContaining({ tag: "RESTORE" }), expect.objectContaining({ tag: "RESTORE" })]);
  });

  it("refuses a restore that names no applied row, or another booking's", () => {
    expect(refusal(() => restore({ bookingId: "b1", appliedCreditIds: [] }))).toEqual(["a credit restore names the applied credit rows it restores"]);
    expect(refusal(() => planCreditRestore({ ...common, restoreRowId: "r1", booking, cents: 500,
      restores: undefined as never, to: { account: "MEMBER_RECEIVABLE" } }))).toContain("a credit restore names the applied credit rows it restores");
    expect(refusal(() => restore({ bookingId: "b2", appliedCreditIds: ["a1"] }))).toEqual(["a credit restore restores its own booking's applications"]);
    expect(refusal(() => restore({ bookingId: "b1", appliedCreditIds: ["a1", "a1"] }))).toEqual(["a credit restore names an applied credit row twice"]);
  });

  it("into a refund debt debits that debt, never the receivable as well", () => {
    const plan = planCreditRestore({ ...common, restoreRowId: "r1", booking, cents: 500, restores: { bookingId: "b1", appliedCreditIds: ["a1"] },
      to: { account: "REFUND_PAYABLE", obligationKey: "refund-obligation|cancellation|b1" } });
    expect(legs(plan)).toEqual([["REFUND_PAYABLE", "DEBIT", 500, null, "b1"], ["MEMBER_CREDIT", "CREDIT", 500, "r1", "b1"]]);
  });
});

describe("R22 outside spend and keys", () => {
  it("writes the slices down to the external control account", () => {
    expect(legs(planCreditOutsideSpend({ ...common, origin: "XERO", memberCreditId: "s1", slices: [{ creditLotId: "lot-a", cents: 150 }] })))
      .toEqual([["MEMBER_CREDIT", "DEBIT", 150, "lot-a", null], ["EXTERNAL_CONTROL", "CREDIT", 150, null, null]]);
  });

  it("builds the credit keys from checked identities", () => {
    expect([memberMoneyEventKeys.credit("c1"), memberMoneyEventKeys.creditRestore("r1"), memberMoneyEventKeys.mergeCredit("m1", "m2")])
      .toEqual(["credit:c1", "credit-restore:r1", "merge-credit:m1:m2"]);
    expect(() => memberMoneyEventKeys.credit("a:b")).toThrow();
    expect(() => memberMoneyEventKeys.mergeCredit("m1", "")).toThrow();
  });
});

describe("M5c: R11 conversion and deduction, and the merge's credit transfer (#4517)", () => {
  it("funds a converted Xero document's grant from its one constant, never revenue", () => {
    expect(legs(planCreditGrant({ ...common, origin: "OFFICER", rule: "R11", memberCreditId: "conv", cents: 700, approval, funding: { kind: "CONVERTED" } })))
      .toEqual([[CONVERTED_CREDIT_FUNDING_ACCOUNT, "DEBIT", 700, null, null], ["MEMBER_CREDIT", "CREDIT", 700, "conv", null]]);
  });

  it("writes a deduction down from the caller's slices against its counterpart, unbooked, and needs a person's approval", () => {
    const plan = planCreditDeduction({ ...common, origin: "OFFICER", memberCreditId: "d1", approval,
      slices: [{ creditLotId: "lot-b", cents: 200 }, { creditLotId: "lot-a", cents: 50 }] });
    expect(plan).toMatchObject({ kind: "ADJUSTMENT", eventKey: memberMoneyEventKeys.credit("d1"), actorMemberId: "treasurer-1" });
    expect(legs(plan)).toEqual([
      ["MEMBER_CREDIT", "DEBIT", 200, "lot-b", null], [CREDIT_DEDUCTION_COUNTERPART_ACCOUNT, "CREDIT", 200, null, null],
      ["MEMBER_CREDIT", "DEBIT", 50, "lot-a", null], [CREDIT_DEDUCTION_COUNTERPART_ACCOUNT, "CREDIT", 50, null, null],
    ]);
    expect(refusal(() => planCreditDeduction({ ...common, origin: "OFFICER", memberCreditId: "d1", approval: { ...approval, requesterId: "" },
      slices: [{ creditLotId: "lot-a", cents: 1 }] }))).toEqual(["an R11 deduction needs its approval: the request, its requester, its approver and the reason"]);
  });

  it("reverses the identified grant leg of each lot a deduction takes from, never goodwill for a non-goodwill grant (design R11)", () => {
    const plan = planCreditDeduction({ ...common, origin: "OFFICER", memberCreditId: "d2", approval, slices: [
      { creditLotId: "converted", cents: 10, grantDebit: "EXTERNAL_CONTROL" },
      { creditLotId: "goodwill", cents: 20, grantDebit: "GOODWILL" },
      { creditLotId: "own-bank", cents: 30, grantDebit: "BANK" },
      { creditLotId: "own-stripe", cents: 40, grantDebit: "STRIPE_CLEARING" },
      { creditLotId: "cancelled", cents: 50, grantDebit: null },
    ] });
    expect(legs(plan).filter(([, side]) => side === "CREDIT").map(([account, , cents]) => [account, cents])).toEqual([
      ["EXTERNAL_CONTROL", 10], ["GOODWILL", 20], ["EXTERNAL_CONTROL", 30], ["EXTERNAL_CONTROL", 40], [CREDIT_DEDUCTION_COUNTERPART_ACCOUNT, 50],
    ]);
    // Own money is never taken back out of the bank: no cash leaves when credit is deducted.
    expect(creditDeductionCounterpart("BANK")).not.toBe("BANK");
    expect(creditDeductionCounterpart("STRIPE_CLEARING")).not.toBe("STRIPE_CLEARING");
  });

  it("moves each lot's remaining from the merged-away member to the survivor on the same lot, with no booking, once per merge", () => {
    const plan = planCreditMergeTransfer({ fromMemberId: "loser", toMemberId: "winner", actorMemberId: "officer",
      lots: [{ creditLotId: "lot-a", cents: 300 }, { creditLotId: "lot-b", cents: 0 }] });
    if (!plan || plan.kind === "ZERO") throw new Error("expected a transfer");
    expect(plan).toMatchObject({ kind: "TRANSFER", origin: "OFFICER", eventKey: memberMoneyEventKeys.mergeCredit("loser", "winner") });
    expect(buildMemberMoneyBatch(context, plan).lines.map(({ side, memberId, creditLotId, bookingId, amountCents }) => [side, memberId, creditLotId, bookingId, amountCents]))
      .toEqual([["DEBIT", "loser", "lot-a", null, 300], ["CREDIT", "winner", "lot-a", null, 300]]);
    expect(planCreditMergeTransfer({ fromMemberId: "loser", toMemberId: "winner", actorMemberId: "officer", lots: [] })).toBeNull();
    expect(refusal(() => planCreditMergeTransfer({ fromMemberId: "same", toMemberId: "same", actorMemberId: "officer", lots: [] })))
      .toEqual(["a credit merge transfer names two different members and the officer who merged them"]);
  });
});
