/**
 * ALP-1269 (`INV-CAP-044`): which nights of a waitlisted stay are left, and what
 * is written once one has passed. The same nights and cents as
 * `waitlist-nights-left.realdb.test.ts`, which proves them against PostgreSQL.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

import { parseCalendarDate } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const NIGHT_CENTS = 5000;
const priceGuests = vi.hoisted(() => vi.fn());
vi.mock("@/lib/membership-type-policy", () => ({ priceBookingGuestsWithMembershipTypePolicy: priceGuests }));
vi.mock("@/lib/booking-guest-removal-service", () => ({
  loadSeasonRateData: vi.fn().mockResolvedValue([]),
  recalculateBookingPromo: vi.fn().mockResolvedValue({
    newDiscountCents: 0,
    newPromoAdjustmentCents: 0,
    promoRemoved: false,
    adjustmentTargets: [],
  }),
}));
vi.mock("@/lib/night-adjustment-write", () => ({ recordBookingNightAdjustments: vi.fn() }));

import {
  dropPastNightsAtStoredPrices,
  freedNightsLeft,
  repriceWaitlistCandidate,
  waitlistStayLeft,
  type WaitlistCandidateForReprice,
} from "@/lib/waitlist-nights-left";

const day = (dayOfSeptember: number) => new Date(Date.UTC(2026, 8, dayOfSeptember));
const TODAY = day(2);

function guest(id: string, nights: number[], over: Record<string, unknown> = {}) {
  return {
    id,
    ageTier: "ADULT",
    isMember: false,
    memberId: null,
    stayStart: day(Math.min(...nights)),
    stayEnd: day(Math.max(...nights) + 1),
    nights: nights.map((night) => ({ stayDate: day(night), priceCents: NIGHT_CENTS as number | null })),
    ...over,
  };
}

/** Sam, waiting for 1 to 4 September at $150.00. */
function sam(over: Record<string, unknown> = {}): WaitlistCandidateForReprice {
  return {
    id: "sam",
    memberId: "member-sam",
    checkIn: day(1),
    checkOut: day(4),
    waitlistRequestedCheckIn: null,
    requiresAdminReview: false,
    adminReviewStatus: null,
    promoAdjustmentCents: 0,
    totalPriceCents: 15000,
    finalPriceCents: 15000,
    guests: [guest("g1", [1, 2, 3])],
    promoRedemptions: [],
    ...over,
  } as unknown as WaitlistCandidateForReprice;
}

describe("waitlistStayLeft", () => {
  it("leaves a stay alone until its first night has passed", () => {
    expect(waitlistStayLeft(sam(), day(1))).toMatchObject({
      checkIn: day(1), checkOut: day(4), requestedCheckIn: null, nightsGone: false,
    });
  });

  it("keeps the two nights left and the check-in asked for, and does not change the entry", () => {
    const entry = sam();
    const stay = waitlistStayLeft(entry, TODAY)!;
    expect(stay).toMatchObject({ checkIn: day(2), checkOut: day(4), requestedCheckIn: day(1), nightsGone: true });
    expect(stay.guests[0]).toMatchObject({ stayStart: day(2), stayEnd: day(4) });
    expect(stay.guests[0]!.nights.map((night) => night.stayDate)).toEqual([day(2), day(3)]);
    expect(entry).toEqual(sam());
  });

  it("keeps the first check-in asked for when a second night passes", () => {
    const stay = waitlistStayLeft(
      sam({ checkIn: day(2), waitlistRequestedCheckIn: day(1), guests: [guest("g1", [2, 3])] }),
      day(3),
    );
    expect(stay).toMatchObject({ checkIn: day(3), requestedCheckIn: day(1) });
  });

  it("still knows the stay was shortened when no further night has passed", () => {
    const stay = waitlistStayLeft(
      sam({ checkIn: day(2), waitlistRequestedCheckIn: day(1), guests: [guest("g1", [2, 3])] }),
      TODAY,
    );
    expect(stay).toMatchObject({ requestedCheckIn: day(1), nightsGone: false });
  });

  it("does not call a stay marked with its own check-in shortened, until a night passes", () => {
    const parked = sam({ waitlistRequestedCheckIn: day(1) });
    expect(waitlistStayLeft(parked, day(1))).toMatchObject({ requestedCheckIn: null, nightsGone: false });
    expect(waitlistStayLeft(parked, TODAY)).toMatchObject({ requestedCheckIn: day(1), nightsGone: true });
  });

  it("names the guests whose nights have all passed", () => {
    const stay = waitlistStayLeft(sam({ guests: [guest("g1", [1, 2, 3]), guest("g2", [1])] }), TODAY)!;
    expect(stay.guests.map(({ id }) => id)).toEqual(["g1"]);
    expect(stay.departed.map(({ id }) => id)).toEqual(["g2"]);
  });

  it("starts at the next night somebody has when nobody stays today", () => {
    expect(waitlistStayLeft(sam({ guests: [guest("g1", [1, 3])] }), TODAY)!.checkIn).toEqual(day(3));
  });

  it("reads the range of a guest from before per-night rows", () => {
    const stay = waitlistStayLeft(sam({ guests: [guest("g1", [1, 2, 3], { nights: [] })] }), TODAY)!;
    expect(stay.guests[0]).toMatchObject({ stayStart: day(2), stayEnd: day(4) });
  });

  it("is null once the stay has ended, or once nobody has a night left", () => {
    expect(waitlistStayLeft(sam(), day(4))).toBeNull();
    expect(waitlistStayLeft(sam({ guests: [guest("g1", [1])] }), TODAY)).toBeNull();
  });
});

describe("freedNightsLeft", () => {
  it("drops the freed nights that have passed", () => {
    expect(freedNightsLeft({ checkIn: day(1), checkOut: day(4) }, TODAY)).toEqual({ checkIn: day(2), checkOut: day(4) });
    expect(freedNightsLeft({ checkIn: day(1), checkOut: day(2) }, TODAY)).toBeNull();
  });

  it("drops the runs that have passed, and answers nothing when none is left", () => {
    const run = (from: number, to: number) => ({ checkIn: day(from), checkOut: day(to) });
    expect(freedNightsLeft({ ...run(1, 6), runs: [run(1, 2), run(5, 6)] }, TODAY)).toEqual({
      ...run(2, 6), runs: [run(5, 6)],
    });
    expect(freedNightsLeft({ ...run(1, 6), runs: [run(1, 2)] }, TODAY)).toBeNull();
  });
});

describe("what is written", () => {
  const tx = {
    groupDiscountSetting: { findUnique: vi.fn().mockResolvedValue(null) },
    booking: { update: vi.fn() },
    bookingGuest: { update: vi.fn(), deleteMany: vi.fn() },
    bookingGuestNight: { deleteMany: vi.fn(), createMany: vi.fn() },
  };
  const client = tx as unknown as Prisma.TransactionClient;
  const reprice = (entry: WaitlistCandidateForReprice, today = TODAY) =>
    repriceWaitlistCandidate(
      client, entry, waitlistStayLeft(entry, today)!, "lodge-1", parseCalendarDate("2026-09-02")!, CLUB_FORMAT_TEST, 3, "NO_BLOCK",
    );

  beforeEach(() => {
    vi.clearAllMocks();
    priceGuests.mockImplementation(async (_tx, { guests }: { guests: Array<{ nights: Array<{ stayDate: Date }> }> }) => {
      const priced = guests.map(({ nights }) => ({
        priceCents: nights.length * NIGHT_CENTS,
        perNightCents: nights.map(() => NIGHT_CENTS),
        nightDates: nights.map(({ stayDate }) => stayDate),
        rateMembershipTypeId: null,
      }));
      return { guests: priced, totalPriceCents: priced.reduce((sum, { priceCents }) => sum + priceCents, 0) };
    });
  });

  it("prices and stores the two nights left at $100.00", async () => {
    await expect(reprice(sam())).resolves.toBe(10000);
    expect(priceGuests.mock.calls[0]![1]).toMatchObject({ checkIn: day(2), checkOut: day(4) });
    expect(tx.booking.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "sam" },
      data: expect.objectContaining({
        checkIn: day(2), waitlistRequestedCheckIn: day(1), totalPriceCents: 10000, finalPriceCents: 10000,
      }),
    });
    expect(tx.bookingGuestNight.createMany.mock.calls[0]![0].data).toMatchObject([
      { stayDate: day(2), priceCents: NIGHT_CENTS },
      { stayDate: day(3), priceCents: NIGHT_CENTS },
    ]);
  });

  it("leaves the dates of a whole stay out of the write", async () => {
    await expect(reprice(sam(), day(1))).resolves.toBe(15000);
    expect(Object.keys(tx.booking.update.mock.calls[0]![0].data)).not.toContain("checkIn");
  });

  it("removes a guest with no night left", async () => {
    await expect(reprice(sam({ guests: [guest("g1", [1, 2, 3]), guest("g2", [1])] }))).resolves.toBe(10000);
    expect(tx.bookingGuest.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["g2"] } } });
  });

  it("answers null and writes nothing when a shortened stay cannot be priced; a whole one keeps its stored price", async () => {
    priceGuests.mockRejectedValue(new Error("no rate"));
    await expect(reprice(sam())).resolves.toBeNull();
    await expect(reprice(sam(), day(1))).resolves.toBe(15000);
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(tx.bookingGuest.update).not.toHaveBeenCalled();
  });

  it("never commits a shortened stay it had started to write", async () => {
    tx.booking.update.mockRejectedValueOnce(new Error("write failed"));
    await expect(reprice(sam())).rejects.toThrow("write failed");
  });

  it("for another lodge, keeps the stored prices that remain, or nothing when one is not known", async () => {
    const entry = sam();
    await expect(dropPastNightsAtStoredPrices(client, entry, waitlistStayLeft(entry, TODAY)!, CLUB_FORMAT_TEST)).resolves.toBe(true);
    expect(priceGuests).not.toHaveBeenCalled();
    expect(tx.booking.update.mock.calls[0]![0].data).toMatchObject({ checkIn: day(2), finalPriceCents: 10000 });
    expect(tx.bookingGuest.update).toHaveBeenCalledWith({
      where: { id: "g1" }, data: { stayStart: day(2), stayEnd: day(4), priceCents: 10000 },
    });

    vi.clearAllMocks();
    const unknown = sam({ guests: [guest("g1", [1, 2, 3])] });
    unknown.guests[0]!.nights[2]!.priceCents = null;
    await expect(dropPastNightsAtStoredPrices(client, unknown, waitlistStayLeft(unknown, TODAY)!, CLUB_FORMAT_TEST)).resolves.toBe(false);
    expect(tx.booking.update).not.toHaveBeenCalled();
    expect(tx.bookingGuestNight.deleteMany).not.toHaveBeenCalled();
  });

  it("for another lodge, never lets the stored discount take the nights left below nothing", async () => {
    const entry = sam({ promoAdjustmentCents: -12000 });
    await dropPastNightsAtStoredPrices(client, entry, waitlistStayLeft(entry, TODAY)!, CLUB_FORMAT_TEST);
    expect(tx.booking.update.mock.calls[0]![0].data).toMatchObject({
      totalPriceCents: 10000, discountCents: 10000, promoAdjustmentCents: -10000, finalPriceCents: 0,
    });
  });
});
