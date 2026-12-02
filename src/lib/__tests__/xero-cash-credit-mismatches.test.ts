import { describe, expect, it, vi } from "vitest";
import { backedCentsXeroHolds, conversionRoom, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { xeroCashCreditMismatches, type XeroCashCreditMismatchDocument } from "@/lib/xero-cash-credit-mismatches";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

// #5204 (owner decision 3, 17 Nov 2026): the finance queue's flags for an
// overpayment the app and Xero disagree about, in both directions.
const REFRESHED = new Date("2026-07-01T00:00:00.000Z");
const document = (remainingCents: number, overrides: Partial<XeroCashCreditMismatchDocument> = {}): XeroCashCreditMismatchDocument => ({
  kind: "OVERPAYMENT", xeroContactId: "contact-1", remainingCents, syncedAt: REFRESHED, ...overrides,
});
const backing = (overrides: Partial<XeroCashCreditBacking> = {}): XeroCashCreditBacking => ({
  freeCentsByMember: new Map([["m1", 3_000]]), unallocatedHeldCents: 0, deductedCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierOwnMoneyGrantCents: 0, earlierPendingOwnMoneyGrantCents: 0, ...overrides,
});
const contacts = new Map([["m1", "contact-1"], ["m2", "contact-2"]]);
const kinds = (doc: XeroCashCreditMismatchDocument, b: XeroCashCreditBacking) =>
  xeroCashCreditMismatches(doc, b, contacts).map((m) => [m.kind, m.cents]);

describe("xeroCashCreditMismatches", () => {
  it("flags nothing while Xero holds exactly the app's credit, or more that was never converted", () => {
    expect(kinds(document(3_000), backing())).toEqual([]);
    expect(kinds(document(9_000), backing())).toEqual([]);
  });

  it("flags a deduction while Xero still holds the deducted money, and clears once Xero no longer does", () => {
    expect(kinds(document(5_000), backing({ deductedCents: 2_000 }))).toEqual([["APP_HOLDS_LESS", 2_000]]);
    // Part of the document was never converted: only the deducted cents are out of step.
    expect(kinds(document(9_000), backing({ deductedCents: 2_000 }))).toEqual([["APP_HOLDS_LESS", 2_000]]);
    // Refunded in Xero, or converted again: resolved.
    expect(kinds(document(3_000), backing({ deductedCents: 2_000 }))).toEqual([]);
  });

  it("flags Xero holding less than the app, including a document Xero shows used up", () => {
    expect(kinds(document(1_000), backing())).toEqual([["XERO_HOLDS_LESS", 2_000]]);
    const [zero] = xeroCashCreditMismatches(document(0), backing({ unallocatedHeldCents: 500 }), contacts);
    expect(zero).toMatchObject({ kind: "XERO_HOLDS_LESS", cents: 3_500 });
    expect(zero!.message).toMatch(/nothing left on this overpayment/);
  });

  it("waits for a refresh taken after a booking's allocation last changed before judging balances", () => {
    const stale = document(0, { syncedAt: new Date("2026-06-30T00:00:00.000Z") });
    expect(kinds(stale, backing({ lastSliceChangeAt: REFRESHED, deductedCents: 1_000 }))).toEqual([]);
    expect(kinds(document(0), backing({ lastSliceChangeAt: new Date("2026-06-30T00:00:00.000Z") }))).toEqual([["XERO_HOLDS_LESS", 3_000]]);
  });

  it("flags backed credit a merge moved to a member on another Xero contact", () => {
    const moved = backing({ freeCentsByMember: new Map([["m1", 1_000], ["m2", 2_000], ["m3", 400]]) });
    expect(kinds(document(3_400), moved)).toEqual([["CREDIT_ON_OTHER_CONTACT", 2_400]]);
  });

  // #5204 (named acceptance item, 22 Nov 2026): money that already has ordinary credit is flagged, not credited twice.
  it("flags the unconverted balance an earlier own-money grant may already have given the member", () => {
    const fresh = backing({ freeCentsByMember: new Map(), earlierOwnMoneyGrantCents: 30_000 });
    const [flag] = xeroCashCreditMismatches(document(30_000), fresh, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 30_000 });
    expect(flag!.message).toMatch(/may be the same money/);
    expect(flag!.parts).toEqual([{ cents: 30_000, message: expect.stringMatching(/Held back from conversion.*do not convert it.*apply this part of the overpayment by hand in Xero/) }]);
    // Never more than was granted.
    expect(kinds(document(5_000), backing({ freeCentsByMember: new Map(), earlierOwnMoneyGrantCents: 1_000 }))).toEqual([["EARLIER_OWN_MONEY_GRANT", 1_000]]);
  });

  // #5204 delta review A: a grant approved, or still pending, around a conversion of the same money.
  it("flags a grant beside converted credit, though Xero's balance equals the app's", () => {
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierOwnMoneyGrantCents: 30_000 }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 30_000 });
    expect(flag!.parts).toEqual([{ cents: 30_000, message: expect.stringMatching(/this much credit converted from this overpayment is also in the app.*deduct this amount/) }]);
  });

  // #5204 second delta review, item 2: a part-conversion beside an earlier grant.
  it("after a part-conversion, words the hold-back's share apart and gives no deduct advice when the hold-back covers the grant", () => {
    // A $300 overpayment, an earlier $100 own-money grant, room $200, $200 converted: the member holds $300 for $300 paid.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierOwnMoneyGrantCents: 10_000 }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/Held back from conversion/) }]);
    expect(JSON.stringify(flag)).not.toMatch(/deduct this|deduct the/);
  });

  it("after a full conversion beside an earlier grant, gives the whole grant as a possible duplicate to deduct", () => {
    // $300 converted in full, a $100 grant counted since: nothing held back, so all $100 may be held twice.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierOwnMoneyGrantCents: 10_000 }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/deduct this amount/) }]);
  });

  it("splits a grant larger than the hold-back into the covered part and the possible duplicate", () => {
    // $300 overpayment, $200 converted, $100 held back, $250 granted: $100 covered, $150 may be held twice.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierOwnMoneyGrantCents: 25_000 }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 25_000 });
    expect(flag!.parts!.map((part) => part.cents)).toEqual([10_000, 15_000]);
  });

  // PR #5641 review A: a request still waiting for approval is held back, but it is not money the member has.
  it("words a pending request's hold-back apart: reject it, then convert, never 'already has'", () => {
    // A $300 overpayment and a $100 own-money request still pending: $200 can be converted.
    const asked = { earlierOwnMoneyGrantCents: 10_000, earlierPendingOwnMoneyGrantCents: 10_000 };
    expect(conversionRoom(30_000, backing({ freeCentsByMember: new Map(), ...asked }))).toMatchObject({ cents: 20_000, limitedBy: "EARLIER_OWN_MONEY_GRANT" });
    // $200 converted: the member holds $200 of the $300 they paid, and the request holds $100 back.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), ...asked }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/request still waiting for approval; the member does not have this money yet\. If the request is for this overpayment, reject it, then convert what the page then offers\. If it is for other money and the app refuses to approve it, reject it, record that money directly in Xero, then convert what the page then offers/) }]);
    expect(JSON.stringify(flag!.parts)).not.toMatch(/already has|deduct/);
  });

  it("gives approved and pending grants in one hold-back their own parts and cents", () => {
    // $300 not converted; $100 approved and $50 pending since: $100 and $50 held back, each worded for its status.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map(), earlierOwnMoneyGrantCents: 15_000, earlierPendingOwnMoneyGrantCents: 5_000 }), contacts);
    expect(flag).toMatchObject({ cents: 15_000 });
    expect(flag!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant\..*already has this money/) },
      { cents: 5_000, message: expect.stringMatching(/^Held back from conversion by a request still waiting for approval/) },
    ]);
    // $200 converted, $250 counted of which $100 pending: $100 held back, $150 beyond it. The pending $100 is
    // counted first as the duplicate (it can only be rejected), so the approved $150 fills the hold-back and $50
    // of it is the duplicate to deduct; the parts' totals are as before.
    const [mixed] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierOwnMoneyGrantCents: 25_000, earlierPendingOwnMoneyGrantCents: 10_000 }), contacts);
    expect(mixed!.parts!.map((part) => [part.cents, part.message.slice(0, 60)])).toEqual([
      [10_000, expect.stringMatching(/^Held back from conversion to cover an approved grant/)],
      [5_000, expect.stringMatching(/^More than the hold-back covers, from an approved grant/)],
      [10_000, expect.stringMatching(/^More than the hold-back covers, from a request still waiting/)],
    ]);
  });

  // PR #5641 delta review, item 1: a pending request is counted first as the duplicate, so following the advice
  // never deducts money the member paid.
  it("never advises a deduction that leaves the member short when a pending request sits beside an approved grant", () => {
    // $300 paid, $200 converted, a $100 approved grant for this payment, and a $100 request still pending.
    const before = backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierOwnMoneyGrantCents: 20_000, earlierPendingOwnMoneyGrantCents: 10_000 });
    const [flag] = xeroCashCreditMismatches(document(30_000), before, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 20_000 });
    expect(flag!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant\..*do not convert it/) },
      { cents: 10_000, message: expect.stringMatching(/from a request still waiting for approval.*so reject it: if it is for this overpayment, that money is already in the app; if it is for other money, finance records it directly in Xero\./) },
    ]);
    // No part asks for a deduction, whichever money the request is for: the officer rejects it either way.
    expect(JSON.stringify(flag!.parts)).not.toMatch(/deduct/);
    // Request for this payment, or for a double card charge (recorded in Xero, outside the app's credit): rejected
    // in both readings, so the member holds $200 converted plus the $100 grant, the $300 they paid.
    const after = { ...before, earlierPendingOwnMoneyGrantCents: 0, earlierOwnMoneyGrantCents: 10_000 };
    const [left] = xeroCashCreditMismatches(document(30_000), after, contacts);
    expect(left!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant/) }]);
    expect(backedCentsXeroHolds(after) + after.earlierOwnMoneyGrantCents).toBe(30_000);
    expect(conversionRoom(30_000, after).cents).toBe(0);
  });

  it("tells the officer to reject a pending request beyond the hold-back, never to deduct for it", () => {
    // Converted in full, then a $100 request counted (after a contact re-link, say): it cannot be approved.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierOwnMoneyGrantCents: 10_000, earlierPendingOwnMoneyGrantCents: 10_000 }), contacts);
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/request still waiting for approval.*cannot be approved while credit converted from this overpayment exists, so reject it/) }]);
    expect(JSON.stringify(flag!.parts)).not.toMatch(/deduct/);
  });

  // PR #5641 delta review, item 2: a deduction is counted against the grant's excess first.
  it("counts a deduction against an earlier grant's excess before calling it the app holding less, and judges neither mid-return", () => {
    // 3,000 converted, 1,000 of it deducted; Xero still holds all 3,000; a 1,500 grant since. The deduction
    // removed 1,000 of the 1,500 excess: those cents are now held back, and only 500 may still be held twice.
    const deducted = backing({ freeCentsByMember: new Map([["m1", 2_000]]), deductedCents: 1_000, earlierOwnMoneyGrantCents: 1_500 });
    const [flag] = xeroCashCreditMismatches(document(3_000), deducted, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 1_500 });
    expect(flag!.parts!.map((part) => part.cents)).toEqual([1_000, 500]);
    expect(kinds(document(3_000), { ...deducted, earlierOwnMoneyGrantCents: 9_000 })).toEqual([["EARLIER_OWN_MONEY_GRANT", 3_000]]);
    expect(kinds(document(3_000), { ...deducted, returningCents: 500 })).toEqual([]);
  });

  it("clears the deduct advice once the duplicate is deducted, without offering those cents to convert again", () => {
    const holds = (b: XeroCashCreditBacking) => backedCentsXeroHolds(b) + b.earlierOwnMoneyGrantCents;
    // $300 converted, then a $100 approved grant counted (after a re-link, say): deduct $100.
    const counted = backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierOwnMoneyGrantCents: 10_000 });
    expect(xeroCashCreditMismatches(document(30_000), counted, contacts)[0]!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/deduct this amount/) }]);
    // $100 deducted: no deduct advice, no "convert it again", no room; the member holds the $300 they paid.
    const deducted = { ...counted, freeCentsByMember: new Map([["m1", 20_000]]), deductedCents: 10_000 };
    const [flag, ...rest] = xeroCashCreditMismatches(document(30_000), deducted, contacts);
    expect(rest).toEqual([]);
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant/) }]);
    expect(conversionRoom(30_000, deducted).cents).toBe(0);
    expect(holds(deducted)).toBe(30_000);
    // $50 more deducted: that much is the app holding less, and exactly that much can be converted again.
    const further = { ...counted, freeCentsByMember: new Map([["m1", 15_000]]), deductedCents: 15_000 };
    expect(kinds(document(30_000), further)).toEqual([["APP_HOLDS_LESS", 5_000], ["EARLIER_OWN_MONEY_GRANT", 10_000]]);
    expect(conversionRoom(30_000, further)).toMatchObject({ cents: 5_000, limitedBy: "EARLIER_OWN_MONEY_GRANT" });
    expect(holds(further) + 5_000).toBe(30_000);
    // Owner decision 3, unchanged: $300 converted, no grant, $200 deducted.
    const noGrant = backing({ freeCentsByMember: new Map([["m1", 10_000]]), deductedCents: 20_000 });
    expect(kinds(document(30_000), noGrant)).toEqual([["APP_HOLDS_LESS", 20_000]]);
    expect(conversionRoom(30_000, noGrant).cents).toBe(20_000);
  });
});
