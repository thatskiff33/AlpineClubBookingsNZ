import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * #3642: the real-PostgreSQL proof of the bound group-settlement invoice
 * self-skips without `RUN_CONCURRENCY_RACE_TESTS`, and hosted CI reaches it
 * only because the race harness imports it. Lose that import and the proof
 * silently becomes a no-op while every suite stays green - so the edge is
 * pinned here, as `card-refund-mirror-realdb-wiring.test.ts` pins #3640's.
 */
const REPO_ROOT = resolve(__dirname, "../../..");

describe("the bound group-settlement invoice's race proof stays wired into CI (#3642)", () => {
  it("is imported by the race harness CI runs against a real database", () => {
    const harness = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/concurrency-lock-races.realdb.test.ts"),
      "utf8",
    );
    expect(harness).toContain('import "./group-settlement-invoice-binding-races.realdb.test";');
    const suite = readFileSync(
      resolve(REPO_ROOT, "src/lib/__tests__/group-settlement-invoice-binding-races.realdb.test.ts"),
      "utf8",
    );
    expect(suite).toContain('process.env.RUN_CONCURRENCY_RACE_TESTS === "1"');
    expect(suite).toContain("a refused change to a bound settlement rolls back the bed it claimed for a late joiner");
    expect(suite).toContain("the reaper's release and the create worker's fence decide one invoice exactly once");
    expect(suite).toContain('"fence-first"');
    expect(suite).toContain('"reaper-first"');
    expect(suite).toContain("two observers abandoning one invoice converge on one VOID row");
    expect(suite).toContain("#4710: stall, reset, Retry, then a late PARTIAL whose email failed");
    expect(suite).toContain("#4708 round 2 (a): the queued run closes SUCCEEDED on the bound invoice first");
    expect(suite).toContain("#4708 round 2 (b): the queued run holds the row RUNNING behind lock(1)");
    // ALP-1108: a bank-transfer settle over a card payment that moves.
    expect(suite).toContain("the capture is applied before the claim: $90.00 charged, $0.00 invoiced");
    expect(suite).toContain("the capture is applied between the claim and the invoice: $90.00 charged, $0.00 invoiced");
    expect(suite).toContain("the same, once the claim has added a joiner");
    expect(suite).toContain("the capture arrives after the invoice");
    expect(suite).toContain("another tab starts a new card payment %s: refused with $0.00 invoiced");
    expect(suite).toContain("another tab starts a $90.00 card payment once the claim has added a joiner");
    // ALP-1113: the same for a card settle, and the key it asks under.
    expect(suite).toContain("$90.00 charged once, no second payment started, and the joiner it released is not claimed");
    expect(suite).toContain("$90.00 charged once, the paid settlement is kept and the new payment is cancelled");
    expect(suite).toContain("two presses of one attempt ask under one key");
    expect(suite).toContain("another tab attaches its $90.00 payment before this one claims a joiner, %s: refused, the joiner's bed is not claimed");
    expect(suite).toContain("another tab attaches its $90.00 payment after this one claimed a joiner, %s: neither tab is given a payment");
    expect(suite).toContain("the second of two presses claims after the first has attached, %s: not refused");
    expect(suite).toContain("a joiner leaves between the claim and the attach, %s: the $110.00 payment is recorded but given to nobody");
    expect(suite).toContain("the clean-up releases the beds between the claim and the attach");
    expect(suite).toContain("the card is declined between two presses of one attempt");
    expect(suite).toContain("the one payment is taken and refunded before the second press attaches: refused");
    expect(suite).toContain("card, bank transfer, the invoice released, card again for the same $90.00");
    // ALP-1126: beds nobody is paying for, and a payment that has just started.
    expect(suite).toContain("a refunded payment's beds are released on the usual deadline, the joiners then expire on the next, and the refunded payment never settles anyone");
    expect(suite).toContain("a new payment settles the group, and the refunded one still settles nobody");
    expect(suite).toContain("the organiser cancels a refunded group as the clean-up runs");
    expect(suite).toContain("the beds it claimed are given back, and the next press claims them again");
    expect(suite).toContain("only that joiner is given back, and the $90.00 still settles the other two");
    expect(suite).toContain("the $90.00 is paid as a failed press gives its $20.00 joiner back, %s");
    expect(suite).toContain("another press of the attempt attaches before the failed one gives its beds back, %s: the beds stay with the payment");
    expect(suite).toContain("another press of the attempt attaches after the failed one gave its beds back, %s: it is given no payment");
    expect(suite).toContain("a bank-transfer settle records its invoice %s");
    expect(suite).toContain("the organiser cancels the group before a failed press gives its beds back");
    expect(suite).toContain("the app stops dead between the claim and the payment: the clean-up releases the beds owed for on the usual deadline");
    expect(suite).toContain("a payment is recorded as the clean-up reaches a group with none: the beds stay with the payment");
    expect(suite).toContain("a bed is claimed again as the clean-up reaches a group with no payment");
    expect(suite).toContain("a new payment replaces %s (%s) as the clean-up reaches it, %s: the beds are kept and the new payment is not cancelled");
    expect(suite).toContain("another press is handed the live $90.00 payment as a failed one gives its beds back, %s: the beds stay with the payment");
    expect(suite).toContain("the clean-up closes the $90.00 payment a press has read, and Stripe then fails that press");
    expect(suite).toContain("two presses fail at Stripe on a lapsed settlement with nothing on it to pay, %s: every bed is given back");
    expect(suite).toContain("a retry fails at Stripe as the clean-up reaches its joiners' second deadline, %s: they are not cancelled");
    expect(suite).toContain("the clean-up reaches a group with no settlement before a payment is recorded");
    expect(suite).toContain("a new payment is started, never the one being cancelled");
    expect(suite).toContain("the dropped payment is not handed back");
    expect(suite).toContain("the outstanding $90.00 payment is taken and refunded after this press read it");
    expect(suite).toContain("another tab has claimed a $20.00 joiner this press never listed");
    expect(suite).toContain("a card press fails once the worker has started another window's $90.00 bank transfer, and a third window's new $20.00 joiner means it names nobody: all three keep their beds");
    expect(suite).toContain("the same with two windows, when a joiner leaves before the worker starts: the other keeps their bed");
    expect(suite).toContain("an old worker is starting again on a row whose earlier run %s a joiner who has left: the press's own joiner of the same total keeps their bed");
    // ALP-1144: late joiners, a payment handed back, a bill about to be raised, and the count.
    expect(suite).toContain("someone joins a group whose payment failed long ago as the clean-up waits to expire it: the older joiners are cancelled, and the new one has the usual time of their own");
    expect(suite).toContain("the organiser is handed the $90.00 payment an hour before the deadline: the beds stay two hours more, the payment is not cancelled, and it settles the group");
    expect(suite).toContain("the organiser asks for the payment again every half hour: the beds are still released two hours after the deadline");
    expect(suite).toContain("the press is handed the payment just before the clean-up reaches the group");
    expect(suite).toContain("a bank-transfer press fails once the worker has built an invoice of the same total for someone else");
    expect(suite).toContain("the same press while the invoice is only queued");
    expect(suite).toContain("Stuck States counts what the clean-up then acts on, or keeps for a person: %s");
    expect(suite).toContain("pg_advisory_xact_lock(1)");
  });
});
