import { describe, expect, it } from "vitest";
import { cashReturnNoteScope, honouredNoteScope, isCashReturnNoteScope } from "@/lib/xero-review-task-key";

// #5204 (`INV-PAY-170`): the enqueue and the builder of a modification credit
// note read one rule for which scope they honour, so their keys cannot part.
describe("which scope a modification credit note honours", () => {
  it("honours any scope on an edit's anchor", () => {
    expect(honouredNoteScope("modification-1", "review-task-1")).toBe("review-task-1");
    expect(honouredNoteScope("modification-1", cashReturnNoteScope("credit-1"))).toBe("cash-credit-return:credit-1");
  });

  it("honours only an overpayment return's scope on a booking's anchor", () => {
    expect(honouredNoteScope(null, cashReturnNoteScope("credit-1"))).toBe("cash-credit-return:credit-1");
    expect(honouredNoteScope(undefined, "review-task-1")).toBeUndefined();
    expect(honouredNoteScope(null, "applied-credit-give-back")).toBeUndefined();
  });

  it("is unscoped where no scope was asked for", () => {
    expect(honouredNoteScope("modification-1", undefined)).toBeUndefined();
    expect(honouredNoteScope(null, null)).toBeUndefined();
  });

  it("keeps one scope per restoration row, and reads no other scope as a return's", () => {
    expect(cashReturnNoteScope("credit-1")).not.toBe(cashReturnNoteScope("credit-2"));
    expect(isCashReturnNoteScope(cashReturnNoteScope("credit-1"))).toBe(true);
    expect(isCashReturnNoteScope("review-task-1")).toBe(false);
    expect(isCashReturnNoteScope(undefined)).toBe(false);
  });
});
