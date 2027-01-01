import { beforeEach, describe, expect, it, vi } from "vitest";

import { decideRequestGap, openSchoolGap } from "@/lib/booking-request-supervision";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
  (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
vi.mock("@/lib/audit", () => ({ createAuditLog: vi.fn() }));

/** `INV-HOST-061`: what an approval does with the booking it has just written. */
const child = (id: string, firstName: string) => ({
  id, firstName, lastName: "Reid", ageTier: "CHILD", member: null, consentStatus: null, stayStart: null, stayEnd: null,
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

const party = async () => ({
  id: "booking-1", memberId: "member-1", organisationId: null, parentBookingId: null, lodgeId: "lodge-1",
  checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-02T00:00:00.000Z"),
  requiresAdminReview: false, adminReviewStatus: null, guests: [child("g1", "Mia"), child("g2", "Ben")],
});

beforeEach(() => {
  vi.clearAllMocks();
  tx.booking.findUniqueOrThrow.mockImplementation(party);
});

describe("the nights sent back are compared with the nights there are now", () => {
  // Each try at a request writes new guests with new ids, so the same children can come
  // in another order. That must not ask the officer again.
  it.each([[["Mia", "Ben"]], [["Ben", "Mia"]]])("approves the same children sent as %s", async (names) => {
    await decide(...names);
    expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
  });

  it("approves nothing when a child is missing from the nights sent back", async () => {
    await expect(decide("Mia")).rejects.toMatchObject({ status: 409 });
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });
});

describe("a guest linked to a member", () => {
  const linked = (typed: string, recorded: string) => {
    const guests = [{ ...child("g1", "Lin"), ageTier: typed, member: { ageTier: recorded } }, child("g2", "Ben")];
    tx.booking.findUniqueOrThrow.mockImplementation(async () => ({ ...(await party()), guests }));
  };

  it("is judged by the member's own age, for a public and a school request", async () => {
    linked("ADULT", "YOUTH");
    await expect(decide()).rejects.toMatchObject({ question: { adultSupervision: { children: shown("Lin", "Ben") } } });
    expect(await openSchoolGap(db, "booking-1", CLUB_FORMAT_TEST)).toEqual(["2026-08-01"]);
  });

  it("is the adult when the member is one, whatever was typed", async () => {
    linked("CHILD", "ADULT");
    await decide();
    expect(await openSchoolGap(db, "booking-1", CLUB_FORMAT_TEST)).toEqual([]);
    expect(tx.booking.updateMany).not.toHaveBeenCalled();
  });

  it("is read with the guests", async () => {
    await decide("Mia", "Ben");
    expect(tx.booking.findUniqueOrThrow.mock.calls[0]![0].include.guests.include).toHaveProperty("member");
  });
});

it("a school's review opens once for all its children, and the nights are answered once each", async () => {
  expect(await openSchoolGap(db, "booking-1", CLUB_FORMAT_TEST)).toEqual(["2026-08-01"]);
  expect(tx.booking.updateMany).toHaveBeenCalledTimes(1);
  expect(tx.booking.updateMany.mock.calls[0]![0].data).toMatchObject({ adminReviewStatus: "PENDING" });
});
