import { describe, expect, it } from "vitest";

import {
  RESTORED_CREDIT_PREFIX,
  cancellationCreditRestoreWhere,
  cancellationCreditRestoresWhere,
  isCancellationCreditRestoreOf,
  restoredBookingIdOf,
} from "@/lib/member-credit-booking-rows";
import { matchesWhere } from "./support/prisma-where";

/**
 * The batch restore query and the single one ask the same question
 * (Sekreton ALP-916, `INV-SSOT`, `INV-PAY-019`): a row the batch finds for a
 * page of bookings maps back, through `restoredBookingIdOf`, to exactly the
 * bookings whose single query and row test accept it.
 */
const BOOKINGS = ["booking-1", "booking-2", "booking-3"] as const;

function row(overrides: Partial<{ type: string; description: string | null; sourceBookingId: string | null; restoredFromBookingId: string | null }>) {
  return {
    type: "CANCELLATION_REFUND",
    description: `${RESTORED_CREDIT_PREFIX} booking-`,
    sourceBookingId: "booking-1",
    restoredFromBookingId: null as string | null,
    ...overrides,
  };
}

const CANDIDATES = {
  marked: row({ restoredFromBookingId: "booking-1" }),
  unmarked: row({}),
  markedForAnotherBooking: row({ restoredFromBookingId: "booking-2" }),
  markedForABookingOffThePage: row({ restoredFromBookingId: "booking-9" }),
  unmarkedOffThePage: row({ sourceBookingId: "booking-9" }),
  plainCancellationCredit: row({ description: "Cancellation credit" }),
  noDescription: row({ description: null }),
  modificationRefund: row({ type: "BOOKING_MODIFICATION_REFUND" }),
};

describe("cancellationCreditRestoresWhere agrees with the single form", () => {
  for (const [name, candidate] of Object.entries(CANDIDATES)) {
    it(`${name}: batch, single and row form give it to the same bookings`, () => {
      const bySingle = BOOKINGS.filter((id) => matchesWhere(candidate, cancellationCreditRestoreWhere(id)));
      const byRow = BOOKINGS.filter((id) => isCancellationCreditRestoreOf(candidate, id));
      const byBatch = matchesWhere(candidate, cancellationCreditRestoresWhere(BOOKINGS)) ? [restoredBookingIdOf(candidate)] : [];

      expect(byBatch).toEqual(bySingle);
      expect(byRow).toEqual(bySingle);
    });
  }

  it("finds a marked and an unmarked restore, each for its own booking", () => {
    expect(matchesWhere(CANDIDATES.marked, cancellationCreditRestoresWhere(BOOKINGS))).toBe(true);
    expect(matchesWhere(CANDIDATES.unmarked, cancellationCreditRestoresWhere(BOOKINGS))).toBe(true);
    expect(restoredBookingIdOf(CANDIDATES.markedForAnotherBooking)).toBe("booking-2");
  });
});
