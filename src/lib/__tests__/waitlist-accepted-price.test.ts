/**
 * ALP-1269 (`INV-CAP-044`): what the nights left of a waitlist stay cost when an
 * officer approves it. `waitlist-nights-left.realdb.test.ts` proves the same cents
 * against PostgreSQL; here the stores are mocks, so the arithmetic is measured alone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";

import { parseCalendarDate } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const store = vi.hoisted(() => ({
  price: vi.fn(),
  persist: vi.fn(),
  write: vi.fn(),
  record: vi.fn(),
  snapshot: vi.fn(),
  restore: vi.fn(),
  cap: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/booking-promotions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/booking-promotions")),
  priceStoredBookingPromotions: store.price,
  persistRepricedPromotions: store.persist,
}));
vi.mock("@/lib/carried-promotion-cap", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/carried-promotion-cap")),
  capCarriedPromotionRecords: store.cap,
}));
vi.mock("@/lib/night-adjustment-write", () => ({
  recordBookingNightAdjustments: store.record,
  snapshotBookingNightAdjustments: store.snapshot,
  restoreBookingNightAdjustments: store.restore,
}));
vi.mock("@/lib/waitlist-nights-left", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/waitlist-nights-left")),
  writeNightsLeft: store.write,
}));

import { chargeNightsLeftAtAcceptedPrice, type WaitlistApprovalBooking } from "@/lib/waitlist-accepted-price";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";

const day = (dayOfSeptember: number) => new Date(Date.UTC(2026, 8, dayOfSeptember));
const tx = { the: "transaction" } as unknown as Prisma.TransactionClient;
const targets = [{ promoRedemptionId: "r1" }];

/** A guest and the cents stored on each night, by day of September. */
function guest(id: string, nights: Record<number, number | null>, over: Record<string, unknown> = {}) {
  const days = Object.keys(nights).map(Number);
  return {
    id,
    ageTier: "ADULT",
    isMember: false,
    memberId: null,
    stayStart: day(Math.min(...days)),
    stayEnd: day(Math.max(...days) + 1),
    priceCents: 15000,
    nights: days.map((night) => ({
      stayDate: day(night), priceCents: nights[night]!, priceSource: nights[night] === null ? "UNKNOWN" : "BOOKED",
    })),
    ...over,
  };
}

/** Sam, held for review with 1 to 4 September accepted at $50 a night. */
function sam(over: Record<string, unknown> = {}) {
  return {
    id: "sam",
    memberId: "member-sam",
    organisationId: null,
    lodgeId: "lodge",
    checkIn: day(1),
    checkOut: day(4),
    waitlistRequestedCheckIn: day(1),
    requiresAdminReview: true,
    adminReviewStatus: "PENDING",
    totalPriceCents: 15000,
    promoAdjustmentCents: 0,
    finalPriceCents: 15000,
    guests: [guest("g1", { 1: 5000, 2: 5000, 3: 5000 })],
    promoRedemptions: [],
    ...over,
  } as unknown as WaitlistApprovalBooking;
}

/** A code the stay was accepted with, since tightened every way a code can be. */
function code(over: Record<string, unknown> = {}, promo: Record<string, unknown> = {}) {
  return {
    id: "r1",
    memberId: "member-sam",
    allocations: [{ memberId: "member-sam" }],
    applicationOrder: 0,
    promoCode: {
      id: "p1", code: "ALP1269", percentOff: 80, maxRedemptions: 5,
      active: false, membersOnly: true,
      validFrom: day(20), validUntil: day(1), bookingStartFrom: day(20), bookingStartUntil: day(1),
      lodges: [{ lodgeId: "elsewhere" }],
      assignments: [],
      ...promo,
    },
    ...over,
  };
}

/** Approve on `today` of September; what the nights left cost. */
const charge = (booking: WaitlistApprovalBooking, today: number) =>
  chargeNightsLeftAtAcceptedPrice(
    tx, booking, waitlistStayLeft(booking, day(today))!, parseCalendarDate(`2026-09-0${today}`)!, CLUB_FORMAT_TEST,
  );
const codesTakeOff = (cents: number) => store.price.mockResolvedValue({ priced: { priceAdjustmentCents: -cents } });
const written = () => {
  const { guestCents, ...totals } = store.write.mock.calls[0]![3];
  return { ...totals, guestCents: Object.fromEntries(guestCents) };
};

beforeEach(() => {
  vi.resetAllMocks();
  store.persist.mockResolvedValue({ adjustmentTargets: targets });
  store.snapshot.mockResolvedValue("as they were");
  store.cap.mockResolvedValue(true);
});

describe("chargeNightsLeftAtAcceptedPrice", () => {
  it("adds up the stored prices of the nights left", async () => {
    const booking = sam({ guests: [guest("g1", { 1: 9000, 2: 4000, 3: 2000 })] });
    expect(await charge(booking, 2)).toBe(6000);
    expect(written()).toEqual({ guestCents: { g1: 6000 }, totalPriceCents: 6000, promoAdjustmentCents: 0 });
    expect(store.price).not.toHaveBeenCalled();
    expect(store.record).toHaveBeenCalledWith(tx, expect.objectContaining({ bookingId: "sam", guestIds: ["g1"], targets: [] }));
  });

  it("charges nothing for a guest whose nights have all passed", async () => {
    const booking = sam({
      totalPriceCents: 20000, finalPriceCents: 20000,
      guests: [guest("g1", { 1: 5000, 2: 5000, 3: 5000 }), guest("g2", { 1: 5000 }, { priceCents: 5000 })],
    });
    expect(await charge(booking, 2)).toBe(10000);
    expect(written().guestCents).toEqual({ g1: 10000 });
  });

  it("shares what the guest was charged over nights with no stored price", async () => {
    const booking = sam({ guests: [guest("g1", { 1: 5000, 2: 5000, 3: null })] });
    expect(await charge(booking, 2)).toBe(10000);
  });

  it("works the accepted codes out again over the nights left", async () => {
    codesTakeOff(8000);
    const booking = sam({ promoRedemptions: [code()], promoAdjustmentCents: -12000, finalPriceCents: 3000 });
    expect(await charge(booking, 2)).toBe(2000);
    const [, asked] = store.price.mock.calls[0]!;
    expect(asked).toMatchObject({ bookingId: "sam", memberId: "member-sam", totalPriceCents: 10000, lodgeId: "lodge" });
    expect(asked.guests).toMatchObject([{ nightDates: [day(2), day(3)], perNightRates: [5000, 5000], firstNight: day(2) }]);
    expect(written()).toMatchObject({ totalPriceCents: 10000, promoAdjustmentCents: -8000 });
    expect(store.record).toHaveBeenCalledWith(tx, expect.objectContaining({ targets }));
    expect(store.cap).not.toHaveBeenCalled();
  });

  it("does not ask an accepted code again whether it may be taken, and reads its caps as they stand", async () => {
    codesTakeOff(8000);
    await charge(sam({ promoRedemptions: [code()], finalPriceCents: 3000 }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode).toEqual({
      id: "p1", code: "ALP1269", percentOff: 80, maxRedemptions: 5,
      active: true, membersOnly: false,
      validFrom: null, validUntil: null, bookingStartFrom: null, bookingStartUntil: null,
      lodges: [], assignments: [],
    });
  });

  // Whose nights an accepted code reaches: as it was used, whoever holds it now.
  const now = [{ memberId: "someone-else" }];
  const SAM_USED_IT = [{ memberId: "member-sam" }];
  const samStays = [guest("g1", { 1: 5000, 2: 5000, 3: 5000 }, { memberId: "member-sam" })];
  it.each([
    ["another member's, never the booker's", { redemption: { allocations: [{ memberId: "member-guest" }] } }, ["member-guest"]],
    ["another member's and the booker's", { redemption: { allocations: [...SAM_USED_IT, { memberId: "member-guest" }] } }, ["member-sam", "member-guest"]],
    ["another member's, though it is open now", { redemption: { allocations: [{ memberId: "member-guest" }] }, assignments: [] }, ["member-guest"]],
    ["open, on a stay the booker is not on", { redemption: { allocations: SAM_USED_IT } }, []],
    ["open, since it took something off two guests", { redemption: { allocations: SAM_USED_IT, eligibleGuestCount: 2 }, guests: samStays }, []],
    ["the booker's, on their own nights", { redemption: { allocations: SAM_USED_IT, eligibleGuestCount: 1 }, guests: samStays }, ["member-sam"]],
    ["open still", { redemption: { allocations: SAM_USED_IT, eligibleGuestCount: 1 }, guests: samStays, assignments: [] }, []],
    ["open, on an organisation's booking", { redemption: { memberId: null, allocations: [] } }, []],
    ["not recorded, so as it is now", { redemption: { allocations: [] } }, ["someone-else"]],
    ["for guests the booker picked", { redemption: { guestTargets: [{ bookingGuestId: "g1" }] }, ownNights: false }, ["member-sam"]],
    ["for any guest", { redemption: { guestTargets: [] }, ownNights: false }, []],
  ] as Array<[string, {
    redemption: Record<string, unknown>; assignments?: typeof now; guests?: typeof samStays; ownNights?: boolean;
  }, string[]]>)("reaches the guests an accepted code reached: %s", async (_, { redemption, assignments = now, guests, ownNights = true }, reached) => {
    codesTakeOff(8000);
    const accepted = code(redemption, { assignments, assignedMembersOnlyOwnNights: ownNights });
    await charge(sam({ promoRedemptions: [accepted], finalPriceCents: 3000, ...(guests && { guests }) }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode.assignments).toEqual(reached.map((memberId) => ({ memberId })));
  });

  it("never charges more than was accepted, and cuts the stored discount to fit", async () => {
    codesTakeOff(1000);
    const booking = sam({ promoRedemptions: [code()], promoAdjustmentCents: -12000, finalPriceCents: 3000 });
    expect(await charge(booking, 2)).toBe(3000);
    expect(store.cap).toHaveBeenCalledWith(tx, {
      bookingId: "sam", storedPromoAdjustmentCents: -12000, cappedPromoAdjustmentCents: -7000,
    });
    expect(written()).toMatchObject({ totalPriceCents: 10000, promoAdjustmentCents: -7000 });
    expect(store.restore).toHaveBeenCalledWith(tx, expect.objectContaining({ snapshot: "as they were" }));
    expect(store.persist).not.toHaveBeenCalled();
    // Read before the nights are written, or the rows of the nights gone are lost.
    expect(store.snapshot.mock.invocationCallOrder[0]!).toBeLessThan(store.write.mock.invocationCallOrder[0]!);
  });

  it("can come to nothing", async () => {
    codesTakeOff(10000);
    expect(await charge(sam({ promoRedemptions: [code()], promoAdjustmentCents: -10000, finalPriceCents: 5000 }), 2)).toBe(0);
  });

  it("refuses a guest whose stored total is below nothing, and writes nothing", async () => {
    const booking = sam({ guests: [guest("g1", { 1: null, 2: null }, { priceCents: -1 })] });
    await expect(charge(booking, 2)).rejects.toMatchObject({ status: 409 });
    expect(store.write).not.toHaveBeenCalled();
  });
});
