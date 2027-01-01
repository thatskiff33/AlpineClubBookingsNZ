import { beforeEach, describe, expect, it, vi } from "vitest";

import { BOOKING_GUESTS_IN_DOCUMENT_ORDER } from "@/lib/booking-guest-document-order";
import { decideRequestGap, openSchoolGap } from "@/lib/booking-request-supervision";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));

/** `INV-HOST-061`: what an approval does with the booking it has just written. */
const child = (id: string, firstName: string) => ({
  id, firstName, lastName: "Reid", ageTier: "CHILD", consentStatus: null, stayStart: null, stayEnd: null,
  nights: [{ stayDate: new Date("2026-08-01T00:00:00.000Z") }],
});
const tx = { booking: { findUniqueOrThrow: vi.fn(), updateMany: vi.fn() } };
const db = tx as never;
const shown = (...names: string[]) => names.map((name) => ({ name: `${name} Reid`, nights: ["2026-08-01"] }));
const decide = (...names: string[]) =>
  decideRequestGap(db, "booking-1", {
    answer: { adultSupervisionReason: "Aunt is next door.", adultSupervisionShown: shown(...names) },
    officerId: "admin-1", format: CLUB_FORMAT_TEST,
  });

beforeEach(() => {
  vi.clearAllMocks();
  tx.booking.findUniqueOrThrow.mockResolvedValue({
    id: "booking-1", memberId: "member-1", organisationId: null, parentBookingId: null, lodgeId: "lodge-1",
    checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-02T00:00:00.000Z"),
    requiresAdminReview: false, adminReviewStatus: null, guests: [child("g1", "Mia"), child("g2", "Ben")],
  });
});

describe("the nights are compared in the order they were shown", () => {
  // Each approval writes its own rows, so without one fixed order the second could list
  // the same children the other way round and ask again for ever.
  it("reads the guests in document order", async () => {
    await decide("Mia", "Ben");
    expect(tx.booking.findUniqueOrThrow).toHaveBeenCalledWith({
      where: { id: "booking-1" },
      include: { guests: { include: { nights: true }, orderBy: [...BOOKING_GUESTS_IN_DOCUMENT_ORDER] } },
    });
    expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
  });

  it("approves nothing when a child is missing from the nights sent back", async () => {
    await expect(decide("Mia")).rejects.toMatchObject({ status: 409 });
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });
});

it("a school's review opens once for all its children, and the nights are answered once each", async () => {
  expect(await openSchoolGap(db, "booking-1", CLUB_FORMAT_TEST)).toEqual(["2026-08-01"]);
  expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
  expect(tx.booking.updateMany.mock.calls[0]![0].data).toMatchObject({ adminReviewStatus: "PENDING" });
});
