import { describe, expect, it } from "vitest";
import { refundNoteGapStanding } from "@/lib/xero-refund-note-gap-standing";

describe("refundNoteGapStanding", () => {
  it.each([
    // #2902 / `INV-PAY-050`: a cancellation paid wholly to account credit has
    // no card cash to note, so its gap is all zeros and nothing is owed.
    [{ uncoveredCents: 0, resolvedInXeroCents: 0 }, "nothing-outstanding"],
    // One uncovered cent owes a note.
    [{ uncoveredCents: 1, resolvedInXeroCents: 0 }, "note-pending"],
    // #3635 / `INV-INT-025`: a hand-resolved note covers its own amount only,
    // so a later refund beyond it is still pending.
    [{ uncoveredCents: 3000, resolvedInXeroCents: 5000 }, "note-pending"],
    // Nothing uncovered and a hand-resolved note is part of why.
    [{ uncoveredCents: 0, resolvedInXeroCents: 1 }, "resolved-by-hand"],
  ] as const)("%o is %s", (gap, expected) => {
    expect(refundNoteGapStanding(gap)).toBe(expected);
  });
});
