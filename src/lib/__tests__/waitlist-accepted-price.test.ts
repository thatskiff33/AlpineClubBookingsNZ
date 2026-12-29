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
    guestTargets: [],
    nightAdjustments: [],
    applicationOrder: 0,
    promoCode: {
      id: "p1", code: "ALP1269", percentOff: 80, maxRedemptions: 5,
      active: false, membersOnly: true,
      validFrom: day(20), validUntil: day(1), bookingStartFrom: day(20), bookingStartUntil: day(1),
      lodges: [{ lodgeId: "elsewhere" }],
      assignments: [], assignedMembersOnlyOwnNights: true,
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
      lodges: [], assignments: [], assignedMembersOnlyOwnNights: true,
    });
  });

  // Whose nights an accepted code reaches: as it was used, whoever holds it now.
  const SAM = "member-sam";
  const KID = "member-kid";
  const held = (...memberIds: Array<string | null>) => ({ allocations: memberIds.map((memberId) => ({ memberId })) });
  /** A row on one night of `guestId`, or on the whole guest when the code is a fixed amount. */
  const spent = (guestId: string, beneficiaryMemberId: string, whole = false) => ({
    beneficiaryMemberId, bookingGuestId: whole ? guestId : null, bookingGuestNight: whole ? null : { bookingGuestId: guestId },
  });
  const samStays = [
    guest("g1", { 1: 5000, 2: 5000 }, { memberId: SAM }),
    guest("kid", { 1: 0, 2: 0 }, { memberId: KID }),
    guest("friend", { 1: 5000, 2: 5000 }),
  ];
  const OPEN: [boolean, ...string[]] = [true];
  it.each([
    ["the guests the booker picked", { guestTargets: [{ bookingGuestId: "g1" }] }, [false, SAM]],
    ["the guests the booker picked, on a code since kept to its members' own nights", { guestTargets: [{ bookingGuestId: "g1" }], ownNights: true }, [false, SAM]],
    ["another member, never the booker", held(KID), [true, KID]],
    ["another member and the booker", held(SAM, KID), [true, SAM, KID]],
    ["another member, on a code open now", { ...held(KID), nowGivenTo: [] }, [true, KID]],
    ["another member, on a code whose guests are now picked", { ...held(KID), ownNights: false }, [true, KID]],
    ["a member staying on an organisation's booking", { ...held(KID), memberId: null }, [true, KID]],
    ["anyone, on a stay the booker is not on", { ...held(SAM), guests: samStays.slice(1) }, OPEN],
    ["anyone, since a friend's night was discounted", { ...held(SAM), nightAdjustments: [spent("friend", SAM)] }, OPEN],
    ["anyone, since a friend had a fixed amount off", { ...held(SAM), nightAdjustments: [spent("friend", SAM, true)] }, OPEN],
    ["the booker, though a member's $0 nights counted too", { ...held(SAM), nightAdjustments: [spent("g1", SAM), spent("kid", KID)] }, [true, SAM]],
    ["the booker, on a code whose guests are now picked", { ...held(SAM), nightAdjustments: [spent("g1", SAM)], ownNights: false }, [true, SAM]],
    ["anyone still, when only the booker had something off", { ...held(SAM), nightAdjustments: [spent("g1", SAM)], nowGivenTo: [] }, OPEN],
    ["whom it does now, with nothing recorded", held(SAM), [true, "member-new"]],
    ["the booker, given a fixed amount off", { ...held(SAM), nightAdjustments: [spent("g1", SAM, true)] }, [true, SAM]],
    ["whom it does now, with no member recorded", { ...held(), guests: samStays.slice(1) }, [true, "member-new"]],
  ] as Array<[string, Record<string, unknown> & {
    nowGivenTo?: string[]; ownNights?: boolean; guests?: typeof samStays;
  }, [boolean, ...string[]]]>)("an accepted code reaches %s", async (_, { nowGivenTo = ["member-new"], ownNights = true, guests = samStays, ...redemption }, [own, ...members]) => {
    codesTakeOff(8000);
    const accepted = code(redemption, {
      assignments: nowGivenTo.map((memberId) => ({ memberId })), assignedMembersOnlyOwnNights: ownNights,
    });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: 15000 * guests.length, finalPriceCents: 3000, guests }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode).toMatchObject({
      assignedMembersOnlyOwnNights: own, assignments: members.map((memberId) => ({ memberId })),
    });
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
