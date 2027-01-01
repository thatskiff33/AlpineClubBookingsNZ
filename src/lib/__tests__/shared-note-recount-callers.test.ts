import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stripComments } from "./support/strip-comments";

// #5466: every writer that records money going back on a card payment, or owed back on it, recounts the bookings its shared
// credit notes pay. `docs/CONCURRENCY_AND_LOCKING.md` says why each does and which need not. What the recount does is proved in
// `shared-note-cancellation.realdb.test.ts`, with the Stripe and hand-back doors; this pins that no door loses its call.
// MUTATION: delete any one call and its line fails.
const CALLS: Record<string, number> = {
  "src/lib/stripe-dispute.ts": 1, // a card dispute recorded lost, or won, a late win included
  "src/lib/booking-cancel.ts": 1, // a cancelled card booking with a dispute open or lost
  "src/lib/payment-transactions.ts": 1, // every Stripe refund recorded, or seen failing later
  "src/lib/organiser-child-refund-executor.ts": 2, // a joiner's refund to the organiser's card, made and failed later
  "src/lib/group-cancel.ts": 2, // each joiner once cancelled; an old whole-group refund's joiners
  "src/lib/manual-refund-task-resolution.ts": 1, // a hand-back paid or dismissed
  "src/lib/manual-refund-task-reopen.ts": 2, // reopened by an officer; by a dispute won late
  "src/lib/card-refund-paid-another-way.ts": 1,
  "src/lib/card-refund-group-paid-another-way.ts": 1,
  "src/lib/card-refund-dead-row-actions.ts": 1, // a debt closed with nothing owed
  "src/lib/card-refund-dashboard-answer-officer.ts": 2, // which debt a dashboard refund paid, answered and undone
  "src/lib/card-refund-dashboard-answer-store.ts": 1, // the same, matched by the app
  "src/lib/card-refund-dead-row-repair.ts": 1,
  "src/app/api/admin/refund-requests/[id]/route.ts": 1, // a refund request approved, owed from then
};

describe("the writers that recount a card booking's shared notes (#5466)", () => {
  it.each(Object.entries(CALLS))("%s calls the recount %i time(s)", (file, calls) => {
    const source = stripComments(readFileSync(file, "utf8"));
    expect(source.match(/recountAfterCardReturn\(/g) ?? []).toHaveLength(calls);
  });
});
