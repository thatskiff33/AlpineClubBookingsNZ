/**
 * Where a card payment stands on its Xero refund credit notes, read from the
 * gap `readRefundCreditNoteGap` (`xero-admin-health.ts`) measures. The one
 * reading of "is a note still owed": the booking page and the missing-notes
 * list both ask here, so one gap never reads two ways. Which payments each
 * measures is its own: the booking page asks only while the payment names no
 * refund note.
 *
 * - `note-pending`: refunded card cash no note covers. Only this owes a note.
 *   A note an officer raised by hand and resolved covers its own recorded
 *   amount and no more (#3635, `INV-INT-025`), so a later refund beyond it is
 *   still pending however much was resolved by hand.
 * - `resolved-by-hand`: nothing is uncovered, and a hand-resolved note is part
 *   of why (`INV-INT-025`: done is not absent, so it is still reported).
 * - `nothing-outstanding`: nothing is uncovered and nothing was resolved by
 *   hand. That is every cancellation paid wholly to account credit: the
 *   refunded-amount mirror counts the credit, the cash evidence does not
 *   (#2902, `INV-PAY-050`), so the gap is all zeros and no note is owed. "No
 *   hand-resolved note" is not "a note is missing".
 */
export type RefundNoteGapStanding = "note-pending" | "resolved-by-hand" | "nothing-outstanding";

export function refundNoteGapStanding(gap: {
  uncoveredCents: number;
  resolvedInXeroCents: number;
}): RefundNoteGapStanding {
  if (gap.uncoveredCents > 0) return "note-pending";
  return gap.resolvedInXeroCents > 0 ? "resolved-by-hand" : "nothing-outstanding";
}
