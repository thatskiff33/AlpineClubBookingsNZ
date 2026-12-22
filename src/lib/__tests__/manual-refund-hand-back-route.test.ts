import { ManualRefundTaskDirection } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { SETTLEMENT_REFUNDED_MEMBER_WHERE, editReviewRefundedMember, settlementRefundedMember } from "@/lib/manual-refund-hand-back-route";

/**
 * ALP-1059: one rule for which way a completed task's money went. A review
 * completed before #3170 stored no direction and could only owe the member,
 * so null reads as a refund, in code and in a query alike.
 */
type Direction = ManualRefundTaskDirection | null;
const DIRECTIONS: Direction[] = [ManualRefundTaskDirection.REFUND_TO_MEMBER, ManualRefundTaskDirection.CHARGE_TO_MEMBER, null];

/** The fragment as Postgres reads it: `<>` (Prisma's `not`) is never true of a NULL. */
function sqlMatches(value: Direction, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Record<string, unknown>[]).some((each) => sqlMatches(value, each));
    if (key !== "settlementDirection") throw new Error(`unexpected key ${key}`);
    if (condition === null) return value === null;
    if (typeof condition === "object" && condition && "not" in condition) return value !== null && value !== (condition as { not: unknown }).not;
    return value === condition;
  });
}

describe("settlementRefundedMember: a no-direction completion refunded the member (ALP-1059)", () => {
  it.each(DIRECTIONS)("MUTATION: the where fragment and the predicate agree on %s", (direction) => {
    expect(sqlMatches(direction, SETTLEMENT_REFUNDED_MEMBER_WHERE)).toBe(settlementRefundedMember({ settlementDirection: direction }));
  });

  it("reads null and REFUND_TO_MEMBER as refunds, CHARGE_TO_MEMBER as not", () => {
    expect(DIRECTIONS.filter((settlementDirection) => settlementRefundedMember({ settlementDirection }))).toEqual(["REFUND_TO_MEMBER", null]);
  });

  it("editReviewRefundedMember takes only a completed edit review, null direction included", () => {
    const review = { kind: "EDIT_FINANCIAL_REVIEW", status: "COMPLETED", settlementDirection: null as Direction };
    expect(editReviewRefundedMember(review)).toBe(true);
    expect(editReviewRefundedMember({ ...review, status: "OPEN" })).toBe(false);
    expect(editReviewRefundedMember({ ...review, kind: "CANCELLED_BOOKING_HAND_BACK" })).toBe(false);
    expect(editReviewRefundedMember({ ...review, settlementDirection: ManualRefundTaskDirection.CHARGE_TO_MEMBER })).toBe(false);
  });
});
