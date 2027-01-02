/** The owner's list from the member-money trial run (#4521, Ledger M9 parts 2 and 3): its totals, its words and its exit status. Pure. */
import { describe, expect, it } from "vitest";

import type { TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { formatTrialLocks, formatTrialOutcome, formatTrialSummary, trialNeedsAttention, trialTotals, type MemberMoneyTrial, type TrialOutcome } from "@/lib/member-money-back-post-report";
import { formatCentsPlain } from "@/lib/utils";

const money = (cents: number) => `$${formatCentsPlain(cents)}`;
const ready = (overrides: Partial<Extract<TrialOutcome, { kind: "READY" }>> = {}): TrialOutcome => ({ kind: "READY", bookingId: "b-1", notes: [], acknowledgementsGone: [],
  money: { chargeCents: 24_000, receiptCents: 30_000, cardRefundCents: 6_000, handBackCents: 0, leftOwingCents: 0 }, ...overrides });
const out: TrialOutcome = { kind: "LEFT_OUT", bookingId: "b-2", reason: "CENSUS_WOULD_NOT_PASS", detail: "the census would report a disagreement",
  gaps: [{ identity: "REFUNDED", columnCents: 10_000, ledgerCents: 9_000, deltaCents: 1_000 }], figures: { priceCents: 20_000, payment: { cents: 20_000, status: "PARTIALLY_REFUNDED" }, receivedCents: 20_000, refundedCents: 10_000, creditSpentCents: 0, creditGivenBackCents: 0 } };
const half = { chargeCents: 2_250, receiptCents: 4_500, cardRefundCents: 2_250, handBackCents: 0, leftOwingCents: 0 };
const group: Extract<TrialOutcome, { kind: "GROUP_READY" }> = { kind: "GROUP_READY", settlementId: "s-1", organiserBookingId: "b-3", payments: [{ cents: 9_000, by: "card", which: "current" }], notes: [], acknowledgementsGone: [],
  joiners: [{ bookingId: "j-1", notes: [], money: { ...half, chargeCents: 4_500, cardRefundCents: 0 } }, { bookingId: "j-2", notes: [{ kind: "REFUND_STILL_OWED", cents: 100 }], money: half }] };
const joinerFigures = { priceCents: 4_500, payment: { cents: 4_500, status: "SUCCEEDED" }, receivedCents: 4_500, refundedCents: 0, creditSpentCents: 0, creditGivenBackCents: 0 };
const groupOut: Extract<TrialOutcome, { kind: "GROUP_LEFT_OUT" }> = { kind: "GROUP_LEFT_OUT", settlementId: "s-2", organiserBookingId: "b-6", payments: group.payments, reason: "GROUP_JOINER_LEFT_OUT",
  detail: "joiner j-4's $45.00 place cannot be proved, so all $90.00 of the group is left out. UNPRICED_NIGHT: a night has no price", joiner: { bookingId: "j-4", reason: "UNPRICED_NIGHT" }, gaps: [], figures: [{ bookingId: "j-3", ...joinerFigures }, { bookingId: "j-4", ...joinerFigures }] };
const creditReady: Extract<TrialCreditOutcome, { kind: "CREDIT_READY" }> = { kind: "CREDIT_READY", memberId: "m-1", ledgerCents: 4_000, appCents: 4_000, notes: [{ kind: "GOODWILL_ASSUMED", cents: 10_000 }], money: { givenCents: 10_000, spentCents: 6_000, cameBackCents: 0, takenOffCents: 0 } };
const creditOut: Extract<TrialCreditOutcome, { kind: "CREDIT_LEFT_OUT" }> = { kind: "CREDIT_LEFT_OUT", memberId: "m-2", ledgerCents: 0, appCents: 3_000, notes: [], problems: [], rows: [
  { creditId: "row-7", cents: 8_000, bookingId: "b-a", reason: "booking left out", detail: "b-a is DATE_UNKNOWN", waitsFor: "b-a" }, { creditId: "row-9", cents: -5_000, bookingId: "b-c", reason: "older unposted lot", detail: "it needs row-7, which is left out", waitsFor: null }] };
const noSale: Extract<TrialOutcome, { kind: "NOT_A_SALE" }> = { kind: "NOT_A_SALE", bookingId: "b-4", receivedCents: 0, givenBackCents: 0, awaitingCents: 0, acknowledgementsGone: [] };
const trial = (outcomes: TrialOutcome[], overrides: Partial<MemberMoneyTrial> = {}): MemberMoneyTrial => ({ outcomes, acknowledgementsNotFound: [], locks: [], ...overrides });
const signed = { bookingId: "b-1", identity: "CAPTURED" as const, cents: 500, reference: "signed" };

describe("the owner's list", () => {
  it("says what a ready booking comes to, each note in dollars", () => {
    const onCredit = { chargeCents: 24_000, receiptCents: 30_000, cardRefundCents: 6_000, handBackCents: 0, leftOwingCents: 0, credit: { spentCents: 5_000, givenBackCents: 2_000 } };
    expect(formatTrialOutcome(ready({ notes: [{ kind: "UNAPPLIED_REFUND", cents: 6_000 }], money: onCredit }), money)).toEqual([
      "READY  b-1  charge $240.00, received $300.00, refunded to card $60.00, handed back $0.00, left owing $0.00",
      "    account credit: $50.00 spent, $20.00 given back",
      "    note: $60.00 refund recorded, not matched to a debt",
    ]);
    expect(formatTrialOutcome({ ...group, joiners: [{ bookingId: "j-1", notes: [], money: onCredit }] }, money)[1]).toContain("left owing $0.00; account credit: $50.00 spent, $20.00 given back");
  });

  it("says why one is left out, its dollars, both figures with the gap, and what to do", () => {
    expect(formatTrialOutcome(out, money)).toEqual([
      "LEFT OUT  b-2  CENSUS_WOULD_NOT_PASS: the census would report a disagreement",
      "    booking: price $200.00, payment $200.00 (PARTIALLY_REFUNDED), refunded $100.00",
      "    REFUNDED: the records say $100.00, the trial found $90.00, $10.00 apart",
      "    what to do: Correct it, or sign off the difference",
    ]);
  });

  it("says the account credit on one left out, on its own line and in the total", () => {
    const onCredit = { ...out, figures: { priceCents: 20_000, payment: null, receivedCents: 0, refundedCents: 0, creditSpentCents: 20_000, creditGivenBackCents: 10_000 } } as TrialOutcome;
    expect(formatTrialOutcome(onCredit, money)[1]).toBe("    booking: price $200.00, no payment, refunded $0.00, $200.00 of account credit spent and $100.00 given back as credit");
    expect(formatTrialSummary(trial([onCredit, out]), money)).toContain("Their own records say $200.00 received and $100.00 refunded, $200.00 of account credit spent and $100.00 given back as credit");
  });

  it("says what a paid group comes to: how it was paid, then each joiner's own money", () => {
    expect(formatTrialOutcome({ ...group, notes: [{ kind: "DAY_NOT_PROVED", cents: 9_000 }] }, money)).toEqual([
      "READY  group s-1, organiser's booking b-3: $90.00 by card, 2 joiner(s)",
      "    note: $90.00 received is dated when the app recorded it: nothing stored says which day it arrived",
      "    joiner j-1  charge $45.00, received $45.00, refunded to card $0.00, handed back $0.00, left owing $0.00",
      "    joiner j-2  charge $22.50, received $45.00, refunded to card $22.50, handed back $0.00, left owing $0.00",
      "        note: The club still owes a refund of $1.00",
    ]);
    const twice = [{ cents: 9_000, by: "card", which: "earlier" }, { cents: 4_500, by: "bank transfer", which: "current" }] as const;
    expect(formatTrialOutcome({ ...group, kind: "GROUP_ALREADY_POSTED", payments: [...twice] }, money)[0]).toBe("ALREADY POSTED  group s-1, organiser's booking b-3: $90.00 by card first, given back, then $45.00 by bank transfer, 2 joiner(s)");
    expect(formatTrialOutcome({ ...group, payments: [twice[0], { ...twice[1], which: "not paid yet" }] }, money)[0]).toContain("then $45.00 by bank transfer asked for, not paid yet");
  });

  it("says why a group is left out, and what to do for the joiner and then for the group", () => {
    expect(formatTrialOutcome(groupOut, money)).toEqual([
      "LEFT OUT  group s-2, organiser's booking b-6: $90.00 by card  GROUP_JOINER_LEFT_OUT: joiner j-4's $45.00 place cannot be proved, so all $90.00 of the group is left out. UNPRICED_NIGHT: a night has no price",
      "    what to do for the joiner (UNPRICED_NIGHT): Correct the booking: a night on it has no price",
      "    what to do: Put the joiner right, then run it again: half a group is never posted",
    ]);
    expect(formatTrialOutcome({ ...groupOut, reason: "GROUP_PAID_AGAIN", joiner: null }, money).slice(1)).toEqual(["    what to do: It stays on this list with both payments. Give the list to the club's owner"]);
  });

  it("counts a group's joiners in the ready money, and a group left out with its joiners' dollars", () => {
    const totals = trialTotals([ready(), group, { ...group, kind: "GROUP_ALREADY_POSTED", settlementId: "s-3" }, groupOut, { ...groupOut, settlementId: "s-4", figures: null, reason: "TOOK_TOO_LONG" }]);
    expect(totals).toMatchObject({ bookings: 1, groups: { ready: 1, alreadyPosted: 1, leftOut: 2, joiners: 4 }, readyMoney: { chargeCents: 24_000 + 6_750, receiptCents: 30_000 + 9_000, cardRefundCents: 6_000 + 2_250, refundsStillOwedCents: 100 },
      alreadyPostedMoney: { receiptCents: 9_000 }, leftOutMoney: { receivedCents: 9_000, unread: 1 }, reasons: { GROUP_JOINER_LEFT_OUT: 1, TOOK_TOO_LONG: 1 } });
    expect(formatTrialSummary(trial([group, groupOut]), money)).toContain("Paid groups: 2   ready: 1   already posted: 0   left out: 1   paid for nobody: 0   (not counted above: 2 joiners judged with them, 2 left out with them)");
  });

  it("a paid group with no joiner left has no figures, and says so rather than $0.00", () => {
    const empty: TrialOutcome = { ...groupOut, reason: "GROUP_SHARES_DO_NOT_RECONCILE", joiner: null, figures: [] };
    expect(trialTotals([empty]).leftOutMoney).toMatchObject({ receivedCents: 0, unread: 1 });
    expect(formatTrialSummary(trial([empty]), money)).toContain("(1 not read: its own run failed, or its group has no joiner left)");
  });

  it("a card payment that paid for nobody and went back is one line, with nothing to do", () => {
    const nobody: TrialOutcome = { kind: "GROUP_NOTHING_PAID_FOR", settlementId: "s-5", organiserBookingId: "b-7", payments: [{ cents: 9_000, by: "card", which: "paid for nobody" }] };
    expect(formatTrialOutcome(nobody, money)).toEqual(["NOT A SALE  group s-5, organiser's booking b-7: $90.00 by card that paid for nobody, given back. There is nothing to post"]);
    expect(trialNeedsAttention(trial([nobody]))).toBe(false);
    expect(formatTrialSummary(trial([nobody]), money)).toContain("Paid groups: 1   ready: 0   already posted: 0   left out: 0   paid for nobody: 1");
  });

  it("says nothing of a booking that is no sale unless money moved on it", () => {
    expect(formatTrialOutcome(noSale, money)).toEqual([]);
    expect(formatTrialOutcome({ ...noSale, receivedCents: 2_000, givenBackCents: 500 }, money)).toEqual([expect.stringContaining("$20.00 received and $5.00 given back on a booking that was never confirmed"), expect.stringContaining("whose the $15.00 difference is")]);
    expect(formatTrialOutcome({ ...noSale, receivedCents: 2_000, givenBackCents: 2_000 }, money)).toEqual([expect.stringContaining("$20.00 received and $20.00 given back")]);
    expect(formatTrialOutcome({ ...noSale, awaitingCents: 20_000 }, money)).toEqual([expect.stringContaining("NOT PAID YET  b-4  $200.00 asked for by bank transfer")]);
  });

  it("adds up only what is ready, counts each reason, and says nothing was saved", () => {
    const outcomes = [ready(), ready({ bookingId: "b-5" }), { ...ready(), kind: "ALREADY_POSTED" } as TrialOutcome, out, group, noSale];
    expect(trialTotals(outcomes)).toMatchObject({ bookings: 5, ready: 2, alreadyPosted: 1, notASale: 1, leftOut: 1, reasons: { CENSUS_WOULD_NOT_PASS: 1 }, groups: { ready: 1 },
      leftOutMoney: { receivedCents: 20_000, refundedCents: 10_000, unread: 0 }, alreadyPostedMoney: { chargeCents: 24_000 }, readyMoney: { chargeCents: 54_750, receiptCents: 69_000, cardRefundCents: 14_250 } });
    // One member's $10.00 debt is not hidden by another's $10.00 overpayment.
    const owing = (bookingId: string, leftOwingCents: number) => ready({ bookingId, money: { chargeCents: 0, receiptCents: 0, cardRefundCents: 0, handBackCents: 0, leftOwingCents } });
    expect(trialTotals([owing("a", 1_000), owing("b", -1_000)])).toMatchObject({ readyMoney: { membersOweCents: 1_000, clubHoldsCents: 1_000 } });
    const words = formatTrialSummary(trial(outcomes), money);
    expect(words).toContain("NOTHING WAS SAVED");
    expect(words).toContain("Not a sale: bookings never confirmed, such as requests, waitlist places and ones cancelled unpaid.");
    expect(words).toContain("Their own records say $200.00 received and $100.00 refunded");
    expect(words).toContain("left out, for a person: CENSUS_WOULD_NOT_PASS 1");
    expect(formatTrialSummary(trial([{ ...out, reason: "LOCK_TIMEOUT" } as TrialOutcome]), money)).toContain("left out, run again: LOCK_TIMEOUT 1");
  });

  it("adds up the account credit and the refunds still owed, and the money of bookings that are no sale", () => {
    const onCredit = { chargeCents: 24_000, receiptCents: 30_000, cardRefundCents: 0, handBackCents: 0, leftOwingCents: 0, credit: { spentCents: 5_000, givenBackCents: 2_000 } };
    const words = formatTrialSummary(trial([ready({ notes: [{ kind: "REFUND_STILL_OWED", cents: 6_000 }], money: onCredit }), { ...noSale, receivedCents: 2_000, givenBackCents: 500 }, { ...out, figures: null } as TrialOutcome]), money);
    expect(words).toContain("the club still owes refunds of $60.00");
    expect(words).toContain("account credit: $50.00 spent, $20.00 given back");
    expect(words).toContain("They received $20.00 and gave back $5.00; for a person, where the two differ: 1");
    expect(words).toContain("(1 not read: its own run failed, or its group has no joiner left)");
  });

  it("says what a member's credit came to, why each row is left out, and what to put right first", () => {
    expect(formatTrialOutcome(creditReady, money)).toEqual([
      "CREDIT READY  m-1  given $100.00, spent on bookings $60.00, came back from bookings $0.00, taken off $0.00; credit left $40.00, and the app says $40.00",
      "    note: $100.00 was given before officers chose an account; it is shown as goodwill, the club's rule for old grants",
    ]);
    expect(formatTrialOutcome({ ...creditReady, kind: "CREDIT_ALREADY_POSTED", notes: [] }, money)).toEqual([expect.stringContaining("CREDIT ALREADY POSTED  m-1")]);
    expect(formatTrialOutcome(creditOut, (cents) => (cents < 0 ? `-${money(-cents)}` : money(cents)))).toEqual([
      "CREDIT LEFT OUT  m-2  the trial holds $0.00 of credit, and the app says $30.00: $30.00 apart",
      "    +$80.00  row-7  booking b-a  booking left out: b-a is DATE_UNKNOWN",
      "    -$50.00  row-9  booking b-c  older unposted lot: it needs row-7, which is left out",
      "    what to do: Settle b-a first, then run this again",
      "    what to do: It clears when the older credit it needs does",
    ]);
    expect(formatTrialOutcome({ ...creditOut, rows: [], problems: ["the journal's credit is not the app's balance"] }, money).slice(1)).toEqual(["    the journal's credit is not the app's balance", "    what to do: Give it to a developer"]);
    expect(formatTrialOutcome({ kind: "CREDIT_NOT_TRIED", memberId: "m-3", reason: "TOOK_TOO_LONG", detail: "it did not finish" }, money)).toEqual(["CREDIT LEFT OUT  m-3  TOOK_TOO_LONG: it did not finish", "    what to do: Run it again"]);
  });

  it("adds up members' credit on lines of its own, only what is proved, and says none where there is none", () => {
    const words = formatTrialSummary(trial([ready(), creditReady, creditOut, { kind: "CREDIT_NOT_TRIED", memberId: "m-3", reason: "LOCK_TIMEOUT", detail: "held" }]), money);
    expect(words).toContain("Members with account credit: 3   ready: 1   already posted: 0   left out: 2");
    expect(words).toContain("Ready and already posted credit comes to: given $100.00, spent on bookings $60.00, came back from bookings $0.00, taken off $0.00; credit left $40.00");
    expect(words).toContain("The app says the members left out hold $30.00 of credit, in no figure above (1 not read: their own run failed)");
    expect(words).toContain("  credit rows left out: booking left out 1\n  credit rows left out: older unposted lot 1");
    expect(words).toContain("Bookings: 1 ");
    expect(formatTrialSummary(trial([ready()]), money)).not.toContain("Members with account credit");
  });

  it("says whose figure each one is, in the trial's words and the old back-post's", () => {
    const gap = (identity: string, extra: object = {}) => formatTrialOutcome({ ...out, gaps: [{ identity, columnCents: 100, ledgerCents: 0, deltaCents: 100, ...extra }] } as TrialOutcome, money)[2];
    expect(gap("Card money", { holder: "ledger" })).toBe("    Card money: the ledger holds $1.00, the trial found $0.00, $1.00 apart");
    expect(gap("PRIMARY charge pi_1 (column is the row it would make, ledger is Stripe's record)")).toContain("(the first figure is the row it would make, the second figure is Stripe's record)");
  });

  it("says where each answer is given: on the live site, then a new backup", () => {
    const todo = (reason: string) => formatTrialOutcome({ ...out, reason } as TrialOutcome, money).at(-1)!;
    for (const words of ["LIVE site", "Stuck States", "Money to settle", "XERO_ENABLE_BANK_REFUND_VOID_WRITES", "new backup"]) expect(todo("HAND_BACK_QUESTION")).toContain(words);
    for (const words of ["LIVE site", "member-money:stripe-evidence", "new backup"]) expect(todo("LEGACY_REFUND_UNPROVEN")).toContain(words);
    for (const words of ["stays on this list", "club's owner"]) expect(todo("DATE_UNKNOWN")).toContain(words);
  });

  it("gives the lock times apart, the longest by booking", () => {
    expect(formatTrialLocks([{ of: "a", heldMs: 200 }, { of: "b", heldMs: 800 }, { of: "c", heldMs: 300 }])).toBe(
      "Club-wide lock: held 3 time(s), 1.30 s in all, 0.30 s in the middle, 0.80 s at most (b).");
    expect(formatTrialLocks([])).toBe("Club-wide lock: not taken.");
  });
});

describe("the exit status", () => {
  it.each([
    ["every booking ready or no sale", trial([ready(), noSale]), false],
    ["money in and out of no sale that match", trial([{ ...noSale, receivedCents: 2_000, givenBackCents: 2_000 }]), false],
    ["money in and out of no sale that differ", trial([{ ...noSale, receivedCents: 2_000, givenBackCents: 500 }]), true],
    ["a booking left out", trial([ready(), out]), true],
    ["a paid group ready", trial([group]), false],
    ["a paid group left out", trial([groupOut]), true],
    ["a member's credit ready", trial([creditReady]), false],
    ["a member's credit left out", trial([creditOut]), true],
    ["a member's credit not tried", trial([{ kind: "CREDIT_NOT_TRIED", memberId: "m-3", reason: "TOOK_TOO_LONG", detail: "" }]), true],
    ["a sign-off that matches nothing on its booking", trial([ready({ acknowledgementsGone: [signed] })]), true],
    ["a sign-off for no booking", trial([ready()], { acknowledgementsNotFound: [signed] }), true],
  ])("%s: %#", (_name, result, attention) => {
    expect(trialNeedsAttention(result)).toBe(attention);
  });

  it("names a sign-off to remove, on its booking and for none", () => {
    expect(formatTrialOutcome(ready({ acknowledgementsGone: [signed] }), money)[1]).toContain("SIGN-OFF MATCHES NOTHING: CAPTURED $5.00");
    expect(formatTrialSummary(trial([], { acknowledgementsNotFound: [signed] }), money)).toContain("(no booking b-1)");
  });
});
