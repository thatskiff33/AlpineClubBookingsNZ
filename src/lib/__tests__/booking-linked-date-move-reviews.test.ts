import { describe, expect, it, vi } from "vitest";

import { linkedMoveReviewsLeft } from "@/lib/booking-linked-date-move-reviews";

/** What the offer of a linked move says waits, for a booking the move left short (`INV-HOST-057`). */
describe("linkedMoveReviewsLeft", () => {
  const night = "2026-09-18";
  const left = async (status: string) => {
    const findMany = vi.fn(async () => [
      { id: "teen", adultSupervisionEvidence: { version: 1, uncovered: [{ guestId: "g1", nights: [night] }], decided: [] } },
    ]);
    const opened = { bookingId: "teen", nights: [night], cannotCheckIn: false };
    const reviews = await linkedMoveReviewsLeft({ booking: { findMany } } as never, [
      { bookingId: "teen", result: { booking: { status }, openedNights: [], otherHalvesOpened: [] } as never },
      { bookingId: "visitor", result: { booking: { status: "PAID" }, openedNights: [], otherHalvesOpened: [opened] } as never },
    ]);
    return reviews.get("teen");
  };

  it.each(["DRAFT", "PENDING", "PAYMENT_PENDING", "AWAITING_REVIEW"])("a %s booking: its payment waits", async (status) => {
    expect(await left(status)).toMatchObject({ reviewNights: [night], cannotCheckIn: false });
  });

  it("a paid one: its check-in waits", async () => {
    expect(await left("PAID")).toMatchObject({ reviewNights: [night], cannotCheckIn: true });
  });
});
