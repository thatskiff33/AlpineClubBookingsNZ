import { describe, expect, it } from "vitest";
import { BookingStatus } from "@prisma/client";
import { ROWS_CARRY_THE_CORRECTION } from "@/lib/xero-inbound/recounted-refunded-total";

/**
 * ALP-1068 (`INV-PAY-126`): which bookings' rows already carry a counted
 * correction. Written out by hand, so a new status is not decided by a default:
 * it fails here until someone checks whether its writer folds the correction
 * onto the rows (`foldMirrorRefundIntoLedger`), as only a cancel does.
 */
const ENDINGS = ["CANCELLED", "COMPLETED", "BUMPED"];
const LIVE = ["DRAFT", "PENDING", "PAYMENT_PENDING", "CONFIRMED", "PAID", "WAITLISTED", "WAITLIST_OFFERED", "AWAITING_REVIEW"];

describe("the booking statuses whose rows already carry a counted correction (ALP-1068)", () => {
  it("names every booking status there is", () => {
    expect([...ENDINGS, ...LIVE].sort()).toEqual(Object.values(BookingStatus).sort());
  });

  it("is a cancel and nothing else: a completed or bumped booking's rows stay as they were", () => {
    const carrying = Object.entries(ROWS_CARRY_THE_CORRECTION).filter(([, carries]) => carries);
    expect(carrying).toEqual([["CANCELLED", true]]);
  });
});
