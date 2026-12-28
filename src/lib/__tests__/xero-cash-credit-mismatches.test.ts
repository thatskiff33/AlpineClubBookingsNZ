import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { backedCentsXeroHolds, conversionRoom, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import { OVERLAP_MARK_WHEN_TEXT } from "@/lib/admin-credit-grant-account";
import { deductByNameThenPutBack, markLimitMessage, namedDeductionLimitMessage } from "@/lib/xero-cash-credit-duplicate-limits";
import { xeroCashCreditMismatches, type XeroCashCreditMismatchDocument } from "@/lib/xero-cash-credit-mismatches";
import { planAdminCreditDeduction } from "@/lib/admin-credit-deduction-plan";
import { earlierGrant, earlierGrants } from "./support/earlier-grants";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

// #5204 (owner decision 3, 17 Nov 2026): the finance queue's flags for an
// overpayment the app and Xero disagree about, in both directions.
const REFRESHED = new Date("2026-07-01T00:00:00.000Z");
const document = (remainingCents: number, overrides: Partial<XeroCashCreditMismatchDocument> = {}): XeroCashCreditMismatchDocument => ({
  kind: "OVERPAYMENT", xeroContactId: "contact-1", remainingCents, syncedAt: REFRESHED, ...overrides,
});
const backing = (overrides: Partial<XeroCashCreditBacking> = {}): XeroCashCreditBacking => ({
  freeCentsByMember: new Map([["m1", 3_000]]), unallocatedHeldCents: 0, deductedCents: 0, expectedInXeroCents: 0, lastSliceChangeAt: null, returningCents: 0, earlierGrants: [], overlapMarks: [],
  appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false, ...overrides,
});
/** The approved grant a duplicate part names, so finance can deduct it, or mark it as sorted in Xero (#5682). */
const duplicateFrom = (amountCents: number, markableCents = amountCents) => ({
  requestId: "grant", memberId: "m1", grantedOn: "2026-06-20", amountCents, duplicateCents: markableCents, markableCents, markLimitReason: null,
  deductible: { memberId: "m1", cents: markableCents }, deductionLimitReason: null, waitingDeductionCents: 0,
});
const grantedCents = (b: XeroCashCreditBacking) => b.earlierGrants.reduce((sum, grant) => sum + grant.amountCents, 0);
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
    const fresh = backing({ freeCentsByMember: new Map(), earlierGrants: earlierGrants(30_000) });
    const [flag] = xeroCashCreditMismatches(document(30_000), fresh, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 30_000 });
    expect(flag!.message).toMatch(/may be the same money/);
    expect(flag!.parts).toEqual([{ cents: 30_000, message: expect.stringMatching(/Held back from conversion.*First convert anything the page still offers for this overpayment and have it approved: once the held part is resolved in Xero, the app holds back that much of the rest instead\. Then, .*do not convert it.*apply this part of the overpayment by hand in Xero/) }]);
    // Never more than was granted.
    expect(kinds(document(5_000), backing({ freeCentsByMember: new Map(), earlierGrants: earlierGrants(1_000) }))).toEqual([["EARLIER_OWN_MONEY_GRANT", 1_000]]);
  });

  // #5204 delta review A: a grant approved, or still pending, around a conversion of the same money.
  it("flags a grant beside converted credit, though Xero's balance equals the app's", () => {
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: earlierGrants(30_000) }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 30_000 });
    expect(flag!.parts).toEqual([{ cents: 30_000, message: expect.stringMatching(/this much credit converted from this overpayment is also in the app.*use "Deduct the duplicate" once/), grants: [duplicateFrom(30_000)] }]);
  });

  // #5204 second delta review, item 2: a part-conversion beside an earlier grant.
  it("after a part-conversion, words the hold-back's share apart and gives no deduct advice when the hold-back covers the grant", () => {
    // A $300 overpayment, an earlier $100 own-money grant, room $200, $200 converted: the member holds $300 for $300 paid.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(10_000) }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/Held back from conversion/) }]);
    expect(JSON.stringify(flag)).not.toMatch(/deduct this|deduct the/);
  });

  it("after a full conversion beside an earlier grant, gives the whole grant as a possible duplicate to deduct", () => {
    // $300 converted in full, a $100 grant counted since: nothing held back, so all $100 may be held twice.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: earlierGrants(10_000) }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/use "Deduct the duplicate" once/), grants: [duplicateFrom(10_000)] }]);
  });

  it("never advises a deduction for a grant whose approver confirmed it was different money from this document (#5527)", () => {
    // $300 converted in full, then a $300 receipt grant approved with the approver's confirmation naming this document.
    const confirmed = backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: [earlierGrant(30_000, { confirmedDifferent: true })] });
    expect(xeroCashCreditMismatches(document(30_000), confirmed, contacts)).toEqual([]);
    // An unconfirmed grant beside it is still a possible duplicate.
    const [flag] = xeroCashCreditMismatches(document(30_000), { ...confirmed, earlierGrants: [...confirmed.earlierGrants, earlierGrant(10_000)] }, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
  });

  it("splits a grant larger than the hold-back into the covered part and the possible duplicate", () => {
    // $300 overpayment, $200 converted, $100 held back, $250 granted: $100 covered, $150 may be held twice.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(25_000) }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 25_000 });
    expect(flag!.parts!.map((part) => part.cents)).toEqual([10_000, 15_000]);
  });

  // PR #5641 review A: a request still waiting for approval is held back, but it is not money the member has.
  it("words a pending request's hold-back apart: reject it, then convert, never 'already has'", () => {
    // A $300 overpayment and a $100 own-money request still pending: $200 can be converted.
    const asked = { earlierGrants: earlierGrants(10_000, 10_000) };
    expect(conversionRoom(30_000, backing({ freeCentsByMember: new Map(), ...asked }))).toMatchObject({ cents: 20_000, limitedBy: "EARLIER_OWN_MONEY_GRANT" });
    // $200 converted: the member holds $200 of the $300 they paid, and the request holds $100 back.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), ...asked }), contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000 });
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/request still waiting for approval; the member does not have this money yet\. A "Member's own money" request made before officers chose where money arrived can no longer be approved: reject it\. If it was for this overpayment, convert what the page then offers\. If it was for other money, ask for it again choosing the account it arrived in/) }]);
    expect(JSON.stringify(flag!.parts)).not.toMatch(/already has|deduct/);
  });

  it("gives approved and pending grants in one hold-back their own parts and cents", () => {
    // $300 not converted; $100 approved and $50 pending since: $100 and $50 held back, each worded for its status.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map(), earlierGrants: earlierGrants(15_000, 5_000) }), contacts);
    expect(flag).toMatchObject({ cents: 15_000 });
    expect(flag!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant\..*already has this money/) },
      { cents: 5_000, message: expect.stringMatching(/^Held back from conversion by a request still waiting for approval/) },
    ]);
    // $200 converted, $250 counted of which $100 pending: $100 held back, $150 beyond it. The pending $100 is
    // counted first as the duplicate (it can only be rejected), so the approved $150 fills the hold-back and $50
    // of it is the duplicate to deduct; the parts' totals are as before.
    const [mixed] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(25_000, 10_000) }), contacts);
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
    const before = backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(20_000, 10_000) });
    const [flag] = xeroCashCreditMismatches(document(30_000), before, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 20_000 });
    expect(flag!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant\..*do not convert it/) },
      { cents: 10_000, message: expect.stringMatching(/from a request still waiting for approval.*so reject it: if it is for this overpayment, that money is already in the app; if it is for other money, ask for it again choosing the account it arrived in/) },
    ]);
    // No part asks for a deduction, whichever money the request is for: the officer rejects it either way.
    expect(JSON.stringify(flag!.parts)).not.toMatch(/use "Deduct the duplicate" once/);
    // Request for this payment, or for a double card charge (recorded in Xero, outside the app's credit): rejected
    // in both readings, so the member holds $200 converted plus the $100 grant, the $300 they paid.
    const after = { ...before, earlierGrants: earlierGrants(10_000) };
    const [left] = xeroCashCreditMismatches(document(30_000), after, contacts);
    expect(left!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant/) }]);
    expect(backedCentsXeroHolds(after) + grantedCents(after)).toBe(30_000);
    expect(conversionRoom(30_000, after).cents).toBe(0);
  });

  it("tells the officer to reject a pending request beyond the hold-back, never to deduct for it", () => {
    // Converted in full, then a $100 request counted (after a contact re-link, say): it cannot be approved.
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: earlierGrants(10_000, 10_000) }), contacts);
    expect(flag!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/request still waiting for approval.*can no longer be approved, so reject it/) }]);
    expect(JSON.stringify(flag!.parts)).not.toMatch(/deduct/);
  });

  // PR #5641 delta review, item 2: a deduction is counted against the grant's excess first.
  it("counts a deduction against an earlier grant's excess before calling it the app holding less, and judges neither mid-return", () => {
    // 3,000 converted, 1,000 of it deducted; Xero still holds all 3,000; a 1,500 grant since. The deduction
    // removed 1,000 of the 1,500 excess: those cents are now held back, and only 500 may still be held twice.
    const deducted = backing({ freeCentsByMember: new Map([["m1", 2_000]]), deductedCents: 1_000, earlierGrants: earlierGrants(1_500) });
    const [flag] = xeroCashCreditMismatches(document(3_000), deducted, contacts);
    expect(flag).toMatchObject({ kind: "EARLIER_OWN_MONEY_GRANT", cents: 1_500 });
    expect(flag!.parts).toEqual([
      { cents: 1_000, message: expect.stringMatching(/^Held back from conversion to cover an approved grant/) },
      { cents: 500, message: expect.stringMatching(/^More than the hold-back covers, from an approved grant/), grants: [duplicateFrom(1_500, 500)] },
    ]);
    expect(kinds(document(3_000), { ...deducted, earlierGrants: earlierGrants(9_000) })).toEqual([["EARLIER_OWN_MONEY_GRANT", 3_000]]);
    expect(kinds(document(3_000), { ...deducted, returningCents: 500 })).toEqual([]);
  });

  it("clears the deduct advice once the duplicate is deducted, without offering those cents to convert again", () => {
    const holds = (b: XeroCashCreditBacking) => backedCentsXeroHolds(b) + grantedCents(b);
    // $300 converted, then a $100 approved grant counted (after a re-link, say): deduct $100.
    const counted = backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: earlierGrants(10_000) });
    expect(xeroCashCreditMismatches(document(30_000), counted, contacts)[0]!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/use "Deduct the duplicate" once/), grants: [duplicateFrom(10_000)] }]);
    // The grant's own credit was already spent, so the deduction reaches the converted credit: a deduction takes
    // other credit first and converted credit last. While the grant's credit is unspent it would take that instead
    // (a correction of the grant's note), leave the converted credit alone, and this entry would stay (#5682).
    const lot = { memberCreditId: "lot", xeroCashCreditId: "P", remainingCents: 30_000 };
    expect(planAdminCreditDeduction(10_000, 30_000, { lots: [lot], returningCents: 0 }, [])).toMatchObject({ lines: [], cashLines: [{ xeroCashCreditId: "P", amountCents: 10_000 }] });
    const grantLot = { memberCreditId: "grant", xeroCreditNoteId: "note-1", remainingCents: 10_000, totalCents: 10_000, hasSlices: false, writtenDownCents: 0, sharesNote: false };
    expect(planAdminCreditDeduction(10_000, 40_000, { lots: [lot], returningCents: 0 }, [grantLot])).toMatchObject({ lines: [{ memberCreditId: "grant", mode: "VOID" }], cashLines: [] });
    // $100 deducted from the converted credit: no deduct advice, no "convert it again", no room; the member holds
    // the $300 they paid.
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

  // PR #5641 fifth review, item D: the flag's hold-back is the cap's, read from the one room rule.
  it("covers exactly what the conversion's cap holds back, across the walked cases", () => {
    const cases: Array<[number, Partial<XeroCashCreditBacking>]> = [
      [30_000, { freeCentsByMember: new Map(), earlierGrants: earlierGrants(30_000) }],
      [30_000, { freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(10_000, 10_000) }],
      [30_000, { freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(25_000, 10_000) }],
      [30_000, { freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(10_000), deductedCents: 10_000 }],
      [30_000, { freeCentsByMember: new Map([["m1", 15_000]]), earlierGrants: earlierGrants(10_000), deductedCents: 15_000 }],
      [3_000, { freeCentsByMember: new Map([["m1", 2_000]]), earlierGrants: earlierGrants(9_000), deductedCents: 1_000 }],
      [20_000, { freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(10_000) }],
      [30_000, { freeCentsByMember: new Map([["m1", 10_000]]), deductedCents: 20_000 }],
    ];
    for (const [remaining, over] of cases) {
      const b = backing(over);
      const room = conversionRoom(remaining, b);
      const parts = xeroCashCreditMismatches(document(remaining), b, contacts).flatMap((m) => m.parts ?? []);
      const heldBack = parts.filter((part) => part.message.startsWith("Held back from conversion")).reduce((t, part) => t + part.cents, 0);
      expect(heldBack, JSON.stringify([remaining, over.earlierGrants, over.deductedCents])).toBe(room.unconvertedCents - room.cents);
    }
  });

  // PR #5641 fifth review, item B: resolving the held-back part in Xero turns it into the "more than" part.
  it("warns that a held-back part resolved in Xero then reads as more than the hold-back covers, and must not be deducted", () => {
    // A $300 overpayment, a $100 grant for it, $200 converted: $100 held back, to be resolved in Xero.
    const granted = backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: earlierGrants(10_000) });
    expect(xeroCashCreditMismatches(document(30_000), granted, contacts)[0]!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/resolve this part of the overpayment in Xero\. Once it is resolved there, this entry may ask for a deduction instead: unless the member now has the money twice, do not deduct for it, mark it as sorted in Xero\./) },
    ]);
    // Finance resolves it: Xero holds $200. The member rightly holds $200 + $100, yet the entry now reads as
    // more than the hold-back covers; its advice says not to deduct again in that case.
    const [after] = xeroCashCreditMismatches(document(20_000), granted, contacts);
    expect(after!.parts).toEqual([
      { cents: 10_000, message: expect.stringMatching(/^More than the hold-back covers, from an approved grant.*First check the member's credit history\. If finance already resolved the overlap in Xero and the member does not have the money twice, do not deduct: mark it as sorted in Xero, and a second officer approves that\..*Otherwise, if the grant was for this overpayment, use "Deduct the duplicate" once/), grants: [duplicateFrom(10_000)] },
    ]);
    expect(backedCentsXeroHolds(granted) + grantedCents(granted)).toBe(30_000);
  });

  // PR #5641 fifth review, item A, and #5682: what a deduction takes, and what to do about one already made.
  it("says the deduction it offers takes only this document's credit, and never to deduct again for one already made", () => {
    const [flag] = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember: new Map([["m1", 30_000]]), earlierGrants: earlierGrants(10_000) }), contacts);
    expect(flag!.parts![0]!.message).toMatch(/takes only credit converted from this overpayment, never the member's other credit, and a second officer approves it\. Finance then resolves the same amount in Xero, without paying it to the member\./);
    expect(flag!.parts![0]!.message).toMatch(/If an ordinary deduction already took it off the member's other credit, do not deduct it again either: mark it as sorted in Xero, giving that deduction as the reason, and if it came off another overpayment or prepayment, resolve the amount on that one in Xero, without paying it to the member or using it for something they owe\./);
  });

  // ALP-1205: an officer works out how much of the member's credit to put back from these words alone.
  it("says what to put back as one sum, the sum first, and the guide gives the same rules with every step", () => {
    expect(deductByNameThenPutBack("overpayment")).toBe(
      'use "Deduct the duplicate" for anything the page still asks for. Once that is approved, work out what to put back. '
      + "Put back = every deduction for this duplicate, less the duplicate, less anything already put back. "
      + "The duplicate = the approved grants for this money + what was converted from this overpayment + any of it paid back to the member or used by hand in Xero for something they owe, less this overpayment's total. "
      + "It is never more than the converted, paid back and used amounts together. "
      + "Count credit only once if it was deducted and then converted again, or if the app took it off for a refund, a fee or a booking and finance then settled that in Xero. "
      + "If a grant was for money on more than one document, first convert what was never converted there and the page now offers, then do one sum for those documents together. "
      + "If the answer is below zero, deduct that much with an ordinary deduction. "
      + "Otherwise put it back as Goodwill credit, except what an ordinary deduction took from another overpayment or prepayment and the page offers to convert again there. "
      + 'The steps are under "When one document needs both" in the Xero guide.',
    );
    const guide = readFileSync("docs/guides/xero.md", "utf8");
    const section = guide.slice(guide.indexOf("#### When one document needs both\n"), guide.indexOf("#### Marking an overlap as sorted in Xero\n")).replace(/\s+/g, " ");
    for (const rule of [
      "It is never more than the converted, paid back and used amounts together",
      "Count credit only once if it was deducted and then converted again, or if the app took it off for a refund, a fee or a booking and finance then settled that in Xero.",
      "If a grant was for money on more than one document, first convert what was never converted there and the page now offers, then do one sum for those documents together.",
      "If the answer is below zero, deduct that much with an ordinary deduction.",
      "first convert again there what the page offers, up to what the deduction took from there and never more than the amount to put back. If the page says to convert once something finishes, wait for that.",
      "finance also resolves that much on that one, without paying it to the member.",
    ]) expect(section).toContain(rule);
  });

  // $300 converted, a spent $200 grant and an ordinary $100 deduction off that same credit: the member still has $100 twice.
  it("calls a mark right for an ordinary deduction only when it came off the member's other credit", () => {
    expect(OVERLAP_MARK_WHEN_TEXT).toMatch(/, or an ordinary deduction already took the duplicate off the member's other credit\. If they still have it twice, deduct the credit instead/);
  });

  it("every refusal and entry that needs it says to deduct by name first and then gives that one sum", () => {
    const told = deductByNameThenPutBack("prepayment");
    expect(namedDeductionLimitMessage("MARK_STILL_IN_XERO", "prepayment")).toContain(`withdraw it, then ${told}`);
    expect(markLimitMessage("prepayment")).toContain(`do not mark it: ${told}`);
  });

  // ALP-1205: $300 converted, a $100 grant. Every figure is an example.
  describe("a deduction naming the duplicate (INV-PAY-187)", () => {
    const named = (amountCents: number, pending = false) => ({ requestId: `named-${amountCents}`, amountCents, pending, document: { id: "document", kind: "OVERPAYMENT" as const, documentDate: null, totalCents: 30_000, remainingCents: 30_000 } });
    const answered = earlierGrant(10_000, { adviceCents: 0, namedHereCents: 10_000, namedDeductions: [named(10_000)] });
    const after = (over: Partial<XeroCashCreditBacking> = {}) => backing({ freeCentsByMember: new Map([["m1", 20_000]]), deductedCents: 10_000, expectedInXeroCents: 30_000, earlierGrants: [answered], ...over });

    it("once made, asks finance only to resolve that amount in Xero, and nothing at all once they have", () => {
      expect(xeroCashCreditMismatches(document(30_000), after(), contacts)).toEqual([expect.objectContaining({
        kind: "EARLIER_OWN_MONEY_GRANT", cents: 10_000,
        parts: [{ cents: 10_000, message: expect.stringMatching(/^Already deducted in the app as a duplicate\. Do not convert it or deduct it again, and do not pay it to the member, who still has it as the grant\. First convert anything the page still offers for this overpayment and have it approved: once this part is resolved in Xero, the page offers less\. Finance then only has to resolve this amount of the overpayment in Xero/) }],
      })]);
      expect(conversionRoom(30_000, after()).cents).toBe(0);
      expect(xeroCashCreditMismatches(document(20_000), after(), contacts)).toEqual([]);
      expect(conversionRoom(20_000, after()).cents).toBe(0);
      // Half resolved: the other half is still asked for.
      expect(kinds(document(25_000), after())).toEqual([["EARLIER_OWN_MONEY_GRANT", 5_000]]);
    });

    it("lists what is held back beside it as a part of its own", () => {
      // $400 paid, a $200 grant, $100 of it named: $100 still held back.
      const part = after({ expectedInXeroCents: 40_000, earlierGrants: [earlierGrant(20_000, { adviceCents: 10_000, namedHereCents: 10_000, namedDeductions: [named(10_000)] })] });
      expect(xeroCashCreditMismatches(document(40_000), part, contacts)[0]!.parts!.map((p) => [p.cents, p.message.split(" ").slice(0, 2).join(" ")])).toEqual([[10_000, "Already deducted"], [10_000, "Held back"]]);
    });

    it("offers it on the member with the most of the document's credit, for no more than they hold, and says what already waits", () => {
      const offered = (freeCentsByMember: Map<string, number>, grant = earlierGrant(10_000)) => {
        const found = xeroCashCreditMismatches(document(30_000), backing({ freeCentsByMember, earlierGrants: [grant] }), contacts).find((m) => m.kind === "EARLIER_OWN_MONEY_GRANT");
        return found?.parts?.flatMap((p) => p.grants ?? []).map((g) => [g.deductible, g.waitingDeductionCents]);
      };
      expect(offered(new Map([["m2", 6_000], ["m1", 24_000]]))).toEqual([[{ memberId: "m1", cents: 10_000 }, 0]]);
      expect(offered(new Map([["m2", 4_000], ["m1", 4_000]]), earlierGrant(30_000))).toEqual([[{ memberId: "m1", cents: 4_000 }, 0]]);
      expect(offered(new Map([["m1", 30_000]]), earlierGrant(10_000, { namedDeductions: [named(10_000, true)] }))).toEqual([[{ memberId: "m1", cents: 10_000 }, 10_000]]);
      // All of it held on bookings: there is nothing to take.
      const held = backing({ freeCentsByMember: new Map([["m1", 0]]), unallocatedHeldCents: 30_000, expectedInXeroCents: 30_000, earlierGrants: earlierGrants(10_000) });
      expect(xeroCashCreditMismatches(document(30_000), held, contacts)[0]!.parts![0]!.grants![0]!.deductible).toBeNull();
    });
  });

  it("counts a grant net of what was deducted from its own credit, which clears the advice and frees exactly that room (#5682)", () => {
    // $300 converted, a $100 grant, $40 of it deducted from its own credit: $60 may still be held twice.
    const netOf = (deductedCents: number, reservedCents = 0) => earlierGrant(10_000, { roomCents: 10_000 - deductedCents, adviceCents: 10_000 - deductedCents - reservedCents });
    const converted = (cents: number, grant: ReturnType<typeof netOf>) => backing({ freeCentsByMember: new Map([["m1", cents]]), earlierGrants: [grant] });
    expect(kinds(document(30_000), converted(30_000, netOf(4_000)))).toEqual([["EARLIER_OWN_MONEY_GRANT", 6_000]]);
    expect(kinds(document(30_000), converted(30_000, netOf(10_000)))).toEqual([]);
    // With $200 converted, the grant's deduction frees exactly $100 to convert.
    expect(conversionRoom(30_000, converted(20_000, netOf(0))).cents).toBe(0);
    expect(conversionRoom(30_000, converted(20_000, netOf(10_000)))).toEqual({ cents: 10_000, limitedBy: "ALREADY_CREDIT", balanceCents: 30_000, unconvertedCents: 10_000 });
    // A deduction whose Xero correction is still queued ends the advice, and frees no room until it completes.
    expect(kinds(document(30_000), converted(30_000, netOf(0, 10_000)))).toEqual([]);
    expect(conversionRoom(30_000, converted(20_000, netOf(0, 10_000))).cents).toBe(0);
  });

  // INV-PAY-187: $300 paid, a $100 grant, $200 converted, and finance took the $100 held back off the overpayment in Xero.
  it("ends the advice for the cents finance marked as sorted in Xero, once approved, and never touches the hold-back (#5682)", () => {
    const mark = (amountCents: number, pending = false) => ({ requestId: `mark-${amountCents}`, amountCents, pending, document: { id: "document", kind: "OVERPAYMENT" as const, documentDate: null, totalCents: 30_000, remainingCents: 10_000 } });
    const settled = (grant: Partial<ReturnType<typeof earlierGrant>>) => backing({ freeCentsByMember: new Map([["m1", 20_000]]), earlierGrants: [earlierGrant(10_000, grant)] });
    expect(kinds(document(20_000), settled({}))).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000]]);
    expect(kinds(document(20_000), settled({ marks: [mark(10_000, true)] }))).toEqual([["EARLIER_OWN_MONEY_GRANT", 10_000]]);
    expect(kinds(document(20_000), settled({ marks: [mark(4_000)] }))).toEqual([["EARLIER_OWN_MONEY_GRANT", 6_000]]);
    expect(kinds(document(20_000), settled({ marks: [mark(4_000), mark(6_000)] }))).toEqual([]);
    // Deducted from the grant's own credit since: the mark has nothing left to do, and never counts below nothing.
    expect(kinds(document(20_000), settled({ marks: [mark(10_000)], roomCents: 0, adviceCents: 0 }))).toEqual([]);
    // A mark on one grant leaves another grant's advice alone.
    const both = { ...settled({}), earlierGrants: [earlierGrant(10_000, { marks: [mark(10_000)] }), earlierGrant(5_000, { requestId: "other" })] };
    const [flag] = xeroCashCreditMismatches(document(20_000), both, contacts);
    expect(flag!.parts).toEqual([{ cents: 5_000, message: expect.stringMatching(/use "Deduct the duplicate" once/), grants: [{ ...duplicateFrom(5_000), requestId: "other" }] }]);
    // Xero's balance back at $300: the $100 is held back again by itself, with no advice to deduct, and no room.
    const back = settled({ marks: [mark(10_000)] });
    expect(xeroCashCreditMismatches(document(30_000), back, contacts)[0]!.parts).toEqual([{ cents: 10_000, message: expect.stringMatching(/^Held back from conversion/) }]);
    expect(conversionRoom(30_000, back)).toEqual(conversionRoom(30_000, settled({})));
    expect(conversionRoom(20_000, back).cents).toBe(0);
  });
});

// #5527: the app's own receipts for a member's own money.
describe("xeroCashCreditMismatches: the app's receipts", () => {
  const receipt = (overrides: Partial<XeroCashCreditMismatchDocument> = {}) => document(3_000, {
    id: "receipt", totalCents: 3_000, documentDate: new Date("2026-05-01T00:00:00.000Z"), appReceiptMemberCreditId: "lot", bankReconciled: false, ...overrides,
  });

  it("flags a receipt still not matched to its bank line 30 days after its date, and never one Xero has not said of", () => {
    const flagged = (doc: XeroCashCreditMismatchDocument, today: string) =>
      xeroCashCreditMismatches(doc, backing({ appReceipt: true }), contacts, today as never).map((m) => m.kind);
    expect(flagged(receipt(), "2026-05-31")).toEqual(["RECEIPT_UNMATCHED"]);
    expect(flagged(receipt(), "2026-05-30")).toEqual([]);
    expect(flagged(receipt({ bankReconciled: null }), "2026-07-01")).toEqual([]);
    expect(flagged(receipt({ bankReconciled: true }), "2026-07-01")).toEqual([]);
  });

  it("says all of a deduction Xero still holds is for finance, and never to convert the receipt again", () => {
    const [flag] = xeroCashCreditMismatches(receipt({ bankReconciled: true }), backing({ appReceipt: true, deductedCents: 1_000, freeCentsByMember: new Map([["m1", 2_000]]) }), contacts);
    expect(flag).toMatchObject({ kind: "APP_HOLDS_LESS", cents: 1_000 });
    expect(flag!.message).toMatch(/cannot be converted to credit again/);
  });

  it("flags a like overpayment as possibly the receipt recorded twice, without advising a deduction", () => {
    const [flag] = xeroCashCreditMismatches(document(3_000), backing({ possibleReceiptDuplicate: true, freeCentsByMember: new Map() }), contacts);
    expect(flag).toMatchObject({ kind: "POSSIBLE_RECEIPT_DUPLICATE", cents: 3_000 });
    expect(flag!.message).toMatch(/Do not deduct/);
  });
});

