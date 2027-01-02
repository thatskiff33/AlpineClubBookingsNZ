/** The owner's list of old subscription bills and joining fees from the member-money trial run (#4521, Ledger M9 part 4a): its words, its totals and its exit status. Pure. */
import { describe, expect, it } from "vitest";

import { TRIAL_ADVICE } from "@/lib/member-money-back-post-report";
import {
  formatMembershipOutcome, formatMembershipSummary, MEMBERSHIP_REFUSALS, membershipAdvice, membershipNeedsAttention, membershipTotals,
  type MembershipOutcome, type MembershipTrial,
} from "@/lib/member-money-back-post-subscriptions-report";
import { formatCentsPlain } from "@/lib/utils";

const money = (cents: number) => `$${formatCentsPlain(cents)}`;
const sams: MembershipOutcome = { kind: "SEASON_READY", seasonYear: 2025, chargeIds: ["c-1", "c-2"], notes: [],
  money: { billedCents: 20_700, receivedCents: 5_000, takenOffCents: 15_700, owingCents: 0, heldCents: 0 } };
const held: MembershipOutcome = { kind: "SEASON_ALREADY_POSTED", seasonYear: 2026, chargeIds: ["c-3"], notes: [{ kind: "CASH_HELD", cents: 11_500 }],
  money: { billedCents: 11_500, receivedCents: 11_500, takenOffCents: 11_500, owingCents: 0, heldCents: 11_500 } };
const notHeld: MembershipOutcome = { kind: "SEASON_LEFT_OUT", seasonYear: 2025, chargeIds: ["c-4"], reason: "AMOUNT_NOT_HELD", detail: "bill c-4: paid in Xero, amount not held: its invoice inv-4 is in Xero and no --read-xero file was given", billedCents: 11_500 };
const failed: MembershipOutcome = { kind: "SEASON_LEFT_OUT", seasonYear: 2025, chargeIds: ["c-5"], reason: "LOCK_TIMEOUT", detail: "another writer held these records too long", billedCents: 9_200 };
const waits: MembershipOutcome = { kind: "SEASON_ROW_WAITS", seasonYear: 2025, subscriptionId: "row-1", why: "BILLED_ONLY_IN_XERO", xeroInvoiceIds: ["inv-7", "inv-8"] };
const byHand: MembershipOutcome = { kind: "SEASON_ROW_WAITS", seasonYear: 2024, subscriptionId: "row-2", why: "MARKED_PAID_BY_HAND", xeroInvoiceIds: [] };
const fee: MembershipOutcome = { kind: "FEE_READY", memberId: "m-1", invoiceId: "inv-5", notes: [], money: { billedCents: 7_500, receivedCents: 7_500, takenOffCents: 0, owingCents: 0, heldCents: 0 } };
const feeOut: MembershipOutcome = { kind: "FEE_LEFT_OUT", memberId: "m-2", invoiceId: "inv-9", reason: "NO_STORED_AMOUNT", detail: "the link to its invoice inv-9 does not say what the fee was, and no fee is priced again", feeCents: null };
const trial = (outcomes: MembershipOutcome[], invoicesReadAt: MembershipTrial["invoicesReadAt"] = { oldest: "2026-12-31T22:00:00.000Z", newest: "2027-01-02T03:04:05.000Z" }): MembershipTrial => ({ outcomes, invoicesReadAt, locks: [] });

describe("the owner's list of old subscription bills and joining fees", () => {
  it("says what a family's season comes to, in dollars, and names its bills", () => {
    expect(formatMembershipOutcome(sams, money)).toEqual(["SUBSCRIPTION READY  2025  bills c-1, c-2  billed $207.00, received $50.00, taken off $157.00, left owing $0.00"]);
    expect(formatMembershipOutcome(held, money)).toEqual([
      "SUBSCRIPTION ALREADY POSTED  2026  bill c-3  billed $115.00, received $115.00, taken off $115.00, left owing $0.00, held $115.00",
      "    note: The club holds $115.00 received on it that pays nothing",
    ]);
  });

  it("says why one is left out, what its own rows bill, and what to do", () => {
    expect(formatMembershipOutcome(notHeld, money)).toEqual([
      "SUBSCRIPTION LEFT OUT  2025  bill c-4  AMOUNT_NOT_HELD: bill c-4: paid in Xero, amount not held: its invoice inv-4 is in Xero and no --read-xero file was given",
      "    its bills not yet in the journal are for $115.00",
      "    what to do: On the LIVE site, run pnpm run member-money:read-old-invoices, carry its file to the copy, and run this again with --read-xero <file>",
    ]);
    expect(formatMembershipOutcome(failed, money)).toEqual([
      "SUBSCRIPTION LEFT OUT  2025  bill c-5  LOCK_TIMEOUT: another writer held these records too long",
      "    its bills not yet in the journal are for $92.00",
      `    what to do: ${TRIAL_ADVICE.LOCK_TIMEOUT.advice}`,
    ]);
    expect(formatMembershipOutcome(feeOut, money)).toEqual([
      "JOINING FEE LEFT OUT  member m-2  NO_STORED_AMOUNT: the link to its invoice inv-9 does not say what the fee was, and no fee is priced again",
      "    no record says what the fee was",
      "    what to do: It stays on this list, because no fee is priced again. Give the list to the club's owner",
    ]);
  });

  it("names a season row waiting for part 4b, and a ready joining fee", () => {
    expect(formatMembershipOutcome(waits, money)).toEqual(["SUBSCRIPTION WAITS  2025  season row row-1  WAITS_FOR_4B: on a Xero invoice that no bill in the app names: inv-7, inv-8"]);
    expect(formatMembershipOutcome(byHand, money)).toEqual(["SUBSCRIPTION WAITS  2024  season row row-2  WAITS_FOR_4B: marked paid by hand, with no bill and no Xero invoice"]);
    expect(formatMembershipOutcome(fee, money)).toEqual(["JOINING FEE READY  member m-1  billed $75.00, received $75.00, taken off $0.00, left owing $0.00"]);
  });

  it("every reason has advice, and a shared reason has the trial's own", () => {
    for (const reason of MEMBERSHIP_REFUSALS) expect(membershipAdvice(reason).advice).not.toBe("");
    expect(membershipAdvice("JOURNAL_REFUSED")).toBe(TRIAL_ADVICE.JOURNAL_REFUSED);
  });

  it("keeps what is left out, and what waits, out of every total", () => {
    const totals = membershipTotals([sams, held, notHeld, failed, waits, byHand, fee, feeOut]);
    expect(totals.seasons).toMatchObject({ ready: 1, alreadyPosted: 1, leftOut: 2, leftOutBilledCents: 20_700, readyMoney: { billedCents: 20_700, receivedCents: 5_000 } });
    expect(totals.fees).toMatchObject({ ready: 1, leftOut: 1, readyMoney: { billedCents: 7_500 } });
    expect(totals.waiting).toEqual({ billedOnlyInXero: 1, markedPaidByHand: 1 });
    expect(totals.reasons).toEqual({ AMOUNT_NOT_HELD: 1, LOCK_TIMEOUT: 1, NO_STORED_AMOUNT: 1 });
  });

  it("counts a left-out fee's invoice once however many members it is linked to, and says how many have no amount to count", () => {
    const shared = (memberId: string): MembershipOutcome => ({ kind: "FEE_LEFT_OUT", memberId, invoiceId: "inv-both", reason: "INVOICE_LINKED_TWICE", detail: "its invoice is also linked to another", feeCents: 7_500 });
    const outcomes = [fee, shared("m-3"), shared("m-4"), feeOut];
    expect(membershipTotals(outcomes).fees).toMatchObject({ leftOut: 3, leftOutCents: 7_500, leftOutUnknown: 1 });
    expect(formatMembershipSummary(trial(outcomes), money)).toContain("$0.00 of subscription bills and $75.00 of joining fees. 1 joining fee(s) left out have no amount on record, so they are missing from that.");
    expect(formatMembershipSummary(trial([fee, notHeld]), money)).toContain("$115.00 of subscription bills and $0.00 of joining fees.\n");
  });

  it("the summary says nothing was saved, how old the invoices are, and which reasons are a person's", () => {
    const summary = formatMembershipSummary(trial([sams, notHeld, failed, waits, fee, feeOut]), money);
    expect(summary).toContain("NOTHING WAS SAVED");
    expect(summary).toContain("read from 2026-12-31T22:00:00.000Z to 2027-01-02T03:04:05.000Z. A payment made since is not in it.");
    expect(summary).toContain("do not add these figures to the journal's own");
    expect(summary).toContain("ready 1   already posted 0   left out 2");
    expect(summary).toContain("1 season row(s) on a Xero invoice no bill in the app names, 0 marked paid by hand with no bill");
    expect(summary).toContain("  left out, for a person: AMOUNT_NOT_HELD 1");
    expect(summary).toContain("  left out, run again: LOCK_TIMEOUT 1");
    expect(formatMembershipSummary(trial([notHeld], null), money)).toContain("No Xero invoices were given with --read-xero");
  });

  it("ends with status 2, and says so, for a note to look in Xero on a ready or posted line, and 0 for any other note", () => {
    for (const kind of ["NO_INVOICE_ON_RECORD", "VOID_NOT_RECORDED"] as const) {
      for (const one of [sams, held, fee]) {
        const outcome = { ...one, notes: [{ kind, cents: 11_500 }] } as MembershipOutcome;
        expect(membershipNeedsAttention(trial([outcome])), `${kind} ${one.kind}`).toBe(true);
        expect(formatMembershipSummary(trial([outcome]), money)).toContain("  for a person: 1 line(s) above have a note to look in Xero");
      }
    }
    expect(membershipNeedsAttention(trial([held]))).toBe(false);
    expect(formatMembershipSummary(trial([held]), money)).not.toContain("look in Xero");
  });

  it("ends with status 2 for anything left out or waiting, and 0 when all is ready or already posted", () => {
    expect(membershipNeedsAttention(trial([sams, held, fee]))).toBe(false);
    for (const one of [notHeld, failed, waits, byHand, feeOut]) expect(membershipNeedsAttention(trial([sams, one]))).toBe(true);
  });
});
