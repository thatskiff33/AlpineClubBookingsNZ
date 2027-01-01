/** The owner's list from the member-money trial run (#4521, Ledger M9 part 2a): its totals, its words and its exit status. Pure. */
import { describe, expect, it } from "vitest";

import { formatTrialLocks, formatTrialOutcome, formatTrialSummary, trialNeedsAttention, trialTotals, type MemberMoneyTrial, type TrialOutcome } from "@/lib/member-money-back-post-report";
import { formatCentsPlain } from "@/lib/utils";

const money = (cents: number) => `$${formatCentsPlain(cents)}`;
const ready = (overrides: Partial<Extract<TrialOutcome, { kind: "READY" }>> = {}): TrialOutcome => ({ kind: "READY", bookingId: "b-1", notes: [], acknowledgementsGone: [],
  money: { chargeCents: 24_000, receiptCents: 30_000, cardRefundCents: 6_000, handBackCents: 0, leftOwingCents: 0 }, ...overrides });
const out: TrialOutcome = { kind: "LEFT_OUT", bookingId: "b-2", reason: "CENSUS_WOULD_NOT_PASS", detail: "the census would report a disagreement",
  gaps: [{ identity: "REFUNDED", columnCents: 10_000, ledgerCents: 9_000, deltaCents: 1_000 }], figures: { priceCents: 20_000, paidCents: 20_000, refundedCents: 10_000 } };
const group: TrialOutcome = { kind: "GROUP_WAITS", settlementId: "s-1", organiserBookingId: "b-3", paidCents: 9_000, places: 2 };
const noSale: TrialOutcome = { kind: "NOT_A_SALE", bookingId: "b-4", movedCents: 0, acknowledgementsGone: [] };
const trial = (outcomes: TrialOutcome[], overrides: Partial<MemberMoneyTrial> = {}): MemberMoneyTrial => ({ outcomes, acknowledgementsNotFound: [], locks: [], ...overrides });
const signed = { bookingId: "b-1", identity: "CAPTURED" as const, cents: 500, reference: "signed" };

describe("the owner's list", () => {
  it("says what a ready booking comes to, each note in dollars", () => {
    expect(formatTrialOutcome(ready({ notes: [{ kind: "UNAPPLIED_REFUND", cents: 6_000 }, { kind: "CREDIT_TO_COME", cents: 5_000 }] }), money)).toEqual([
      "READY  b-1  charge $240.00, received $300.00, refunded to card $60.00, handed back $0.00, left owing $0.00",
      "    note: $60.00 refund recorded, not matched to a debt",
      "    note: $50.00 of account credit still to come (part 3)",
    ]);
  });

  it("says why one is left out, its dollars, both figures with the gap, and what to do", () => {
    expect(formatTrialOutcome(out, money)).toEqual([
      "LEFT OUT  b-2  CENSUS_WOULD_NOT_PASS: the census would report a disagreement",
      "    booking: price $200.00, paid $200.00, refunded $100.00",
      "    REFUNDED: $100.00 expected, $90.00 found, $10.00 gap",
      "    what to do: Correct it, or sign off the difference",
    ]);
  });

  it("lists a waiting group with its dollars, and says nothing of a booking that is no sale unless money moved on it", () => {
    expect(formatTrialOutcome(group, money)).toEqual([expect.stringContaining("$90.00 paid for 2 place(s)")]);
    expect(formatTrialOutcome(noSale, money)).toEqual([]);
    expect(formatTrialOutcome({ ...noSale, movedCents: 2_000 }, money)).toEqual([expect.stringContaining("$20.00 moved on a booking that was never confirmed")]);
  });

  it("adds up only what is ready, counts each reason, and says nothing was saved", () => {
    const outcomes = [ready(), ready({ bookingId: "b-5" }), { ...ready(), kind: "ALREADY_POSTED" } as TrialOutcome, out, group, noSale];
    expect(trialTotals(outcomes)).toMatchObject({ bookings: 5, ready: 2, alreadyPosted: 1, notASale: 1, leftOut: 1, reasons: { CENSUS_WOULD_NOT_PASS: 1 }, groupsWaiting: 1, groupsWaitingCents: 9_000,
      money: { chargeCents: 48_000, receiptCents: 60_000, cardRefundCents: 12_000 } });
    const words = formatTrialSummary(trial(outcomes), money);
    expect(words).toContain("NOTHING WAS SAVED");
    expect(words).toContain("left out, for a person: CENSUS_WOULD_NOT_PASS 1");
    expect(formatTrialSummary(trial([{ ...out, reason: "LOCK_TIMEOUT" } as TrialOutcome]), money)).toContain("left out, run again: LOCK_TIMEOUT 1");
  });

  it("gives the lock times apart, the longest by booking", () => {
    expect(formatTrialLocks([{ bookingId: "a", heldMs: 200 }, { bookingId: "b", heldMs: 800 }, { bookingId: "c", heldMs: 300 }])).toBe(
      "Club-wide lock: held 3 time(s), 1.30 s in all, 0.30 s in the middle, 0.80 s at most (b).");
    expect(formatTrialLocks([])).toBe("Club-wide lock: not taken.");
  });
});

describe("the exit status", () => {
  it.each([
    ["every booking ready or no sale", trial([ready(), noSale]), false],
    ["a booking left out", trial([ready(), out]), true],
    ["a paid group waiting", trial([group]), true],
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
