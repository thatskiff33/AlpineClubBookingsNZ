// ALP-941: an officer was told "This booking cannot be paid from status
// CANCELLED." - the stored enum value, in a sentence a person reads. The
// sentence has one home and names the status the way the page's badge does.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BookingStatus } from "@prisma/client";

const mocks = vi.hoisted(() => ({ bookingFindUnique: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    booking: { findUnique: mocks.bookingFindUnique },
    memberCredit: { aggregate: vi.fn().mockResolvedValue({ _sum: { amountCents: null } }) },
  },
}));

import { getBookingManualPaymentState } from "@/lib/manual-booking-payment-state";
import { manualPaymentStatusRefusal } from "@/lib/manual-payment-status-refusal";
import { bookingStatusLabel } from "@/lib/status-colors";

function unpaidBooking(status: BookingStatus) {
  return { id: "booking-1", status, finalPriceCents: 12_000, organiserSettled: false, creditElectionCents: null, payment: null };
}

describe("the 'cannot be paid' status refusal (ALP-941)", () => {
  beforeEach(() => {
    mocks.bookingFindUnique.mockReset();
  });

  it("names the status in the page's own words, never the stored value", () => {
    expect(manualPaymentStatusRefusal(BookingStatus.CANCELLED)).toBe(
      "This booking cannot be paid while its status is Cancelled.",
    );
    expect(manualPaymentStatusRefusal(BookingStatus.AWAITING_REVIEW)).toBe(
      "This booking cannot be paid while its status is Awaiting Review.",
    );
  });

  it.each(Object.values(BookingStatus))("uses the shared booking status label for %s", (status) => {
    const sentence = manualPaymentStatusRefusal(status);
    expect(sentence).toBe(`This booking cannot be paid while its status is ${bookingStatusLabel(status)}.`);
    expect(sentence).not.toContain(status === "PAID" ? "PAID" : status);
  });

  it("is what the officer's payment controls show for a cancelled booking", async () => {
    mocks.bookingFindUnique.mockResolvedValue(unpaidBooking(BookingStatus.CANCELLED));

    const state = await getBookingManualPaymentState("booking-1");

    expect(state?.canMarkPaid).toBe(false);
    expect(state?.markPaidBlockedReason).toBe("This booking cannot be paid while its status is Cancelled.");
    expect(state?.markPaidBlockedReason).not.toContain("CANCELLED");
  });

  it("still offers the control for a booking that can be paid", async () => {
    mocks.bookingFindUnique.mockResolvedValue(unpaidBooking(BookingStatus.PAYMENT_PENDING));

    const state = await getBookingManualPaymentState("booking-1");

    expect(state?.markPaidBlockedReason).toBeNull();
  });
});
