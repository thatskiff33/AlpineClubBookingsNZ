/**
 * ALP-1010: HOW MUCH OF THE ACCOUNT CREDIT APPLIED TO A BOOKING ITS
 * CANCELLATION DID NOT RETURN. One rule (`INV-SSOT`), read by Net Collected,
 * the booking page's Cancellation Outcome card and the Finance > Payments row,
 * so the three never disagree about the figure.
 *
 * Kept is applied less restored, floored at zero, and only on a cancelled
 * booking: a live booking's credit is spent on its stay, not kept.
 */
import { describe, expect, it } from "vitest";

import {
  cancelledBookingKeptCreditCents,
  keptAppliedCreditCents,
} from "@/lib/member-credit-booking-rows";
import { noPaymentCancellationWording } from "@/lib/payment-status-display";

describe("keptAppliedCreditCents", () => {
  it("is what was applied less what was restored, on a cancelled booking", () => {
    expect(keptAppliedCreditCents({ bookingStatus: "CANCELLED", appliedCreditCents: 5_000, restoredCreditCents: 2_000 })).toBe(3_000);
  });

  it("MUTATION: never goes below zero when more was restored than applied", () => {
    expect(keptAppliedCreditCents({ bookingStatus: "CANCELLED", appliedCreditCents: 5_000, restoredCreditCents: 6_000 })).toBe(0);
  });

  it("is zero when no credit was applied", () => {
    expect(keptAppliedCreditCents({ bookingStatus: "CANCELLED", appliedCreditCents: 0, restoredCreditCents: 0 })).toBe(0);
  });

  it.each(["PENDING", "CONFIRMED", "PAID", "PAYMENT_PENDING"])(
    "MUTATION: is zero on a %s booking, whose credit pays for the stay",
    (bookingStatus) => {
      expect(keptAppliedCreditCents({ bookingStatus, appliedCreditCents: 5_000, restoredCreditCents: 0 })).toBe(0);
    },
  );
});

describe("cancelledBookingKeptCreditCents reads the booking's own status", () => {
  const applied = [{ type: "BOOKING_APPLIED", amountCents: -5_000 }];
  const restore = { type: "CANCELLATION_REFUND", amountCents: 2_000, description: null, restoredFromBookingId: "booking-1" };

  it("counts the unrestored credit of a cancelled booking", () => {
    expect(cancelledBookingKeptCreditCents({ status: "CANCELLED", creditsApplied: applied, creditsFromCancellation: [restore] })).toBe(3_000);
  });

  it("MUTATION: counts none for a live booking", () => {
    expect(cancelledBookingKeptCreditCents({ status: "CONFIRMED", creditsApplied: applied, creditsFromCancellation: [] })).toBe(0);
  });

  // Net Collected's callers load a live booking's credit rows only where they
  // need them; a live booking's figure must not read rows it was not given.
  it("MUTATION: reads no credit rows for a live booking", () => {
    expect(
      cancelledBookingKeptCreditCents({ status: "CONFIRMED", creditsApplied: undefined as never, creditsFromCancellation: undefined as never }),
    ).toBe(0);
  });
});

// The no-payment badge (ALP-1001) and the kept figure answer one question two
// ways: the badge in words, the card and the finance row in cents. They must
// agree on every case, so a card never shows a kept amount beside a badge
// saying the credit came back, or the reverse.
describe("the kept figure agrees with the no-payment badge's wording", () => {
  const FIGURES = [0, 1, 40, 99, 100, 101, 5_000];
  const grid = FIGURES.flatMap((applied) => FIGURES.map((restored) => [applied, restored] as const));

  it.each(grid)("applied %i, restored %i", (appliedCreditCents, restoredCreditCents) => {
    const { kind } = noPaymentCancellationWording({ appliedCreditCents, restoredCreditCents, ownerCreditHidden: false });
    const kept = keptAppliedCreditCents({ bookingStatus: "CANCELLED", appliedCreditCents, restoredCreditCents });

    expect(kept > 0).toBe(kind === "partReturned" || kind === "noneReturned");
  });
});
