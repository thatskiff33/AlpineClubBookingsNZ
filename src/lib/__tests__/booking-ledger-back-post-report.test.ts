/**
 * The back-post's report (#4627): a booking whose only work is a journal batch
 * (a journal-era booking's missing R01, or lines no batch had picked up) is
 * reported as JOURNAL_ONLY and counted, so a dry run says exactly what --apply
 * commits. The outcome itself is proven on PostgreSQL in
 * `booking-ledger-journal.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  backPostTotals,
  formatBookingLedgerBackPostOutcome,
  formatBookingLedgerBackPostSummary,
  backPostNeedsAttention,
  NO_BACK_POST_EXTRAS,
  type BookingBackPostOutcome,
} from "@/lib/booking-ledger-back-post-report";

const outcomes: BookingBackPostOutcome[] = [
  { ...NO_BACK_POST_EXTRAS, bookingId: "posted", kind: "POSTED", lines: 3, lineIds: [], journalBatches: 2, steps: ["confirmation (3)"], classes: [] },
  { ...NO_BACK_POST_EXTRAS, bookingId: "journal", kind: "JOURNAL_ONLY", journalBatches: 1, steps: [], classes: [] },
  { ...NO_BACK_POST_EXTRAS, bookingId: "nothing", kind: "NOTHING_TO_POST", classes: [] },
];

describe("a back-post booking whose only work is the journal (#4627)", () => {
  it("is counted apart, and its batches with the posted bookings'", () => {
    expect(backPostTotals(outcomes)).toEqual({ bookings: 3, posted: 1, lines: 3, journalOnly: 1, journalBatches: 3, paymentRowsOnly: 0, seededRows: 0, recordedRefunds: 0, acknowledged: 0, nothingToPost: 1, cannotPost: 0 });
  });

  it("is printed in the dry run as it would be applied", () => {
    expect(formatBookingLedgerBackPostOutcome(outcomes[1]!, "dry-run", String)).toEqual(["WOULD POST  journal  journal only, 1 batch(es): no legacy line to fill"]);
    expect(formatBookingLedgerBackPostOutcome(outcomes[0]!, "apply", String)[0]).toMatch(/^POSTED  posted  3 line\(s\), 2 journal batch\(es\): confirmation \(3\)$/);
    const summary = formatBookingLedgerBackPostSummary({ mode: "dry-run", runId: "r", startedAt: "s", finishedAt: "f", outcomes, acknowledgementsNotFound: [], totals: backPostTotals(outcomes) }, String);
    expect(summary).toMatch(/journal only: 1   journal batches: 3/);
  });
});

describe("rows seeded, refunds recorded and acknowledgements (#4521)", () => {
  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const entry = { bookingId: "b", identity: "CAPTURED" as const, cents: 100, reference: "signed off" };
  const run = (own: BookingBackPostOutcome[], notFound = [] as (typeof entry)[]) => ({
    mode: "dry-run" as const, runId: "r", startedAt: "s", finishedAt: "f", outcomes: own, acknowledgementsNotFound: notFound, totals: backPostTotals(own),
  });
  const rowsOnly: BookingBackPostOutcome = {
    ...NO_BACK_POST_EXTRAS, bookingId: "b", kind: "PAYMENT_ROWS_ONLY", classes: [],
    seededRows: [{ kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 0 }],
  };

  it("prints each in dollars and counts it", () => {
    const posted: BookingBackPostOutcome = {
      ...outcomes[0]!, kind: "POSTED", lines: 3, lineIds: [], journalBatches: 0, steps: [], classes: [], bookingId: "b",
      seededRows: [{ kind: "PRIMARY", amountCents: 10_000, refundedAmountCents: 10_000 }],
      recordedRefunds: [{ stripeRefundId: "re_1", amountCents: 6_000 }, { stripeRefundId: "re_2", amountCents: 4_000 }],
      acknowledged: [entry], acknowledgementsGone: [],
    };
    expect(formatBookingLedgerBackPostOutcome(posted, "dry-run", dollars).slice(1)).toEqual([
      "    payment row seeded: PRIMARY $100.00, refunded $100.00",
      "    card refund recorded from Stripe's record: re_1 $60.00",
      "    card refund recorded from Stripe's record: re_2 $40.00",
      "    acknowledged: CAPTURED $1.00  signed off",
    ]);
    expect(backPostTotals([posted, rowsOnly])).toMatchObject({ posted: 1, paymentRowsOnly: 1, seededRows: 2, recordedRefunds: 2, acknowledged: 1, nothingToPost: 0 });
    expect(backPostNeedsAttention(run([posted, rowsOnly]))).toBe(false);
  });

  it("says when it only seeded payment rows, never that it had nothing to do", () => {
    expect(formatBookingLedgerBackPostOutcome(rowsOnly, "apply", dollars)[0]).toBe("POSTED  b  payment row(s) only: no line to fill");
  });

  it("an entry that matches nothing is printed and fails the run, whether its finding or its booking is gone", () => {
    const gone: BookingBackPostOutcome = { ...NO_BACK_POST_EXTRAS, bookingId: "b", kind: "NOTHING_TO_POST", classes: [], acknowledgementsGone: [entry] };
    expect(formatBookingLedgerBackPostOutcome(gone, "apply", dollars)).toEqual(["NOTHING TO POST  b", "    ACKNOWLEDGEMENT MATCHES NOTHING: CAPTURED $1.00; remove it from the file"]);
    expect(backPostNeedsAttention(run([gone]))).toBe(true);
    const notFound = run([], [{ ...entry, bookingId: "missing" }]);
    expect(formatBookingLedgerBackPostSummary(notFound, dollars)).toContain("ACKNOWLEDGEMENT MATCHES NOTHING: no booking missing (CAPTURED $1.00)");
    expect(backPostNeedsAttention(notFound)).toBe(true);
  });

  it("a stale entry prints what was signed off and what it is now", () => {
    const stale: BookingBackPostOutcome = {
      bookingId: "b", kind: "CANNOT_POST", reason: "ACKNOWLEDGEMENT_STALE", detail: "moved", disagreements: [], coverage: [], integrity: [],
      staleAcknowledgements: [{ ...entry, foundCents: [250] }],
    };
    expect(formatBookingLedgerBackPostOutcome(stale, "apply", dollars)[1]).toBe("    stale acknowledgement: CAPTURED signed off at $1.00, now $2.50");
    expect(backPostNeedsAttention(run([stale]))).toBe(true);
  });
});
