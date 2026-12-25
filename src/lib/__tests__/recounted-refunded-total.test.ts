import { describe, expect, it } from "vitest";
import { BookingStatus } from "@prisma/client";
import { isPaidByBankTransfer } from "@/lib/payment-transaction-status";
import { ROWS_CARRY_THE_CORRECTION } from "@/lib/xero-inbound/recounted-refunded-total";

/**
 * ALP-1068 (`INV-PAY-126`): which bookings' rows already carry a counted
 * correction. Written out by hand, so a new status is not decided by a default:
 * it fails here until someone checks whether its writers fold the correction
 * onto the rows (`foldMirrorRefundIntoLedger`), as those that leave or find a
 * booking CANCELLED do.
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

describe("the payments whose links a recount reads (ALP-1068)", () => {
  const bankReceipt = { kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED" } as const;

  it("is a bank transfer whose own receipt is captured, whatever has gone back since", () => {
    for (const status of ["SUCCEEDED", "PARTIALLY_REFUNDED", "REFUNDED"] as const) {
      expect(isPaidByBankTransfer({ source: "INTERNET_BANKING", transactions: [{ ...bankReceipt, status }] })).toBe(true);
    }
  });

  it.each([
    ["a transfer not yet paid", "INTERNET_BANKING", { ...bankReceipt, status: "PENDING" }],
    ["a card payment that holds an older bank receipt", "STRIPE", bankReceipt],
    ["a transfer whose only captured money is a card's", "INTERNET_BANKING", { ...bankReceipt, source: "STRIPE" }],
    ["a transfer whose only captured row is an extra payment", "INTERNET_BANKING", { ...bankReceipt, kind: "ADDITIONAL" }],
  ] as const)("is not %s", (_name, source, row) => {
    expect(isPaidByBankTransfer({ source, transactions: [row] })).toBe(false);
  });
});
