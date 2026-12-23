import { describe, expect, it } from "vitest";

import {
  BOOKING_ISSUED_CREDIT_TYPES,
  RESTORED_CREDIT_PREFIX,
  isCancellationCreditRestoreRow,
  notCancellationCreditRestoreWhere,
} from "@/lib/member-credit-booking-rows";
import { matchesWhere } from "./support/prisma-where";

/**
 * #3879: the bookingless query form of "not a restore" agrees with the one
 * restore test, `isCancellationCreditRestoreRow`, on every combination of
 * marker, type and description, null included (body section 7: a `NOT` over
 * `startsWith` alone would drop a null description).
 */
const MARKERS = [null, "booking-1"] as const;
const TYPES = [...BOOKING_ISSUED_CREDIT_TYPES, "BOOKING_APPLIED", "ADMIN_ADJUSTMENT"] as const;
const DESCRIPTIONS = [
  null,
  "",
  `${RESTORED_CREDIT_PREFIX} booking-1`,
  RESTORED_CREDIT_PREFIX,
  "Cancellation credit for booking-1",
  `Note: ${RESTORED_CREDIT_PREFIX}`,
] as const;

describe("notCancellationCreditRestoreWhere agrees with isCancellationCreditRestoreRow", () => {
  for (const restoredFromBookingId of MARKERS) {
    for (const type of TYPES) {
      for (const description of DESCRIPTIONS) {
        it(`marker=${restoredFromBookingId} type=${type} description=${JSON.stringify(description)}`, () => {
          const row = { type, description, restoredFromBookingId, sourceBookingId: "booking-1" };
          expect(matchesWhere(row, notCancellationCreditRestoreWhere())).toBe(!isCancellationCreditRestoreRow(row));
        });
      }
    }
  }

  it("keeps a null-description cancellation credit (the null branch)", () => {
    const row = { type: "CANCELLATION_REFUND", description: null, restoredFromBookingId: null, sourceBookingId: "b" };
    expect(matchesWhere(row, notCancellationCreditRestoreWhere())).toBe(true);
  });

  it("sets no type, so a caller's own type filter survives the spread", () => {
    expect(notCancellationCreditRestoreWhere()).not.toHaveProperty("type");
  });
});
