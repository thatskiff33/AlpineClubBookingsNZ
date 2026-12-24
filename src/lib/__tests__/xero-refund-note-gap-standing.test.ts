import { describe, expect, it } from "vitest";
import { isRefundNoteGapPayment, refundNoteGapStanding } from "@/lib/xero-refund-note-gap-standing";

describe("refundNoteGapStanding", () => {
  it.each([
    // #2902 / `INV-PAY-050`: a cancellation paid wholly to account credit has
    // no card cash to note, so its gap is all zeros and nothing is owed.
    { cashRefundCents: 0, uncoveredCents: 0, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 0, expected: "nothing-outstanding" },
    // Live notes cover the whole card refund and nothing was resolved by hand.
    { cashRefundCents: 4500, uncoveredCents: 0, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 0, expected: "nothing-outstanding" },
    // One uncovered cent owes a note.
    { cashRefundCents: 1, uncoveredCents: 1, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 0, expected: "note-pending" },
    // #3635 / `INV-INT-025`: a hand-resolved note covers its own amount only,
    // so a later refund beyond it is still pending.
    { cashRefundCents: 8000, uncoveredCents: 3000, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 5000, expected: "note-pending" },
    // Nothing uncovered and a hand-resolved note is part of why.
    { cashRefundCents: 1, uncoveredCents: 0, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 1, expected: "resolved-by-hand" },
    // `INV-INT-025` (done is not absent): an officer resolved a refund note on
    // a payment with no note-eligible cash, so it is reported although no note
    // is owed.
    { cashRefundCents: 0, uncoveredCents: 0, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 5000, expected: "resolved-by-hand-none-owed" },
    // One cent of note-eligible cash and the hand-made note answers real cash.
    { cashRefundCents: 1, uncoveredCents: 0, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 5000, expected: "resolved-by-hand" },
    // An uncovered cent is pending whatever else the gap says.
    { cashRefundCents: 0, uncoveredCents: 1, awaitingOfficerCents: 0, noneNeededCents: 0, resolvedInXeroCents: 5000, expected: "note-pending" },
    // #6010: a voided note holds back its own $50 until an officer answers.
    { cashRefundCents: 5000, uncoveredCents: 5000, awaitingOfficerCents: 5000, noneNeededCents: 0, resolvedInXeroCents: 0, expected: "awaiting-officer" },
    // $50 voided and $30 never raised: the $30 is still the app's to raise.
    { cashRefundCents: 8000, uncoveredCents: 8000, awaitingOfficerCents: 5000, noneNeededCents: 0, resolvedInXeroCents: 0, expected: "note-pending" },
    // Answered "none needed": closed, and nobody is asked again.
    { cashRefundCents: 5000, uncoveredCents: 5000, awaitingOfficerCents: 0, noneNeededCents: 5000, resolvedInXeroCents: 0, expected: "none-needed" },
    // One answered, one not: still waiting.
    { cashRefundCents: 8000, uncoveredCents: 8000, awaitingOfficerCents: 3000, noneNeededCents: 5000, resolvedInXeroCents: 0, expected: "awaiting-officer" },
  ] as const)(
    "$cashRefundCents note-eligible cash, $uncoveredCents uncovered, $awaitingOfficerCents awaiting an officer, $noneNeededCents not needed, $resolvedInXeroCents resolved by hand is $expected",
    ({ expected, ...gap }) => {
      expect(refundNoteGapStanding(gap)).toBe(expected);
    },
  );
});

describe("isRefundNoteGapPayment", () => {
  // The payments the missing-notes list queries (#818, #1162): card-paid,
  // something handed back, and invoiced in Xero. Whether the payment already
  // names a refund note is not part of it, because one payment can have
  // several per-refund notes.
  it.each([
    { source: "STRIPE", refundedAmountCents: 1, xeroInvoiceId: "inv-1", expected: true },
    { source: "INTERNET_BANKING", refundedAmountCents: 4500, xeroInvoiceId: "inv-1", expected: false },
    { source: "STRIPE", refundedAmountCents: 0, xeroInvoiceId: "inv-1", expected: false },
    { source: "STRIPE", refundedAmountCents: 4500, xeroInvoiceId: null, expected: false },
  ] as const)(
    "a $source payment with $refundedAmountCents refunded and invoice $xeroInvoiceId: $expected",
    ({ expected, ...payment }) => {
      expect(isRefundNoteGapPayment(payment)).toBe(expected);
    },
  );
});
