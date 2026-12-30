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
vi.mock("@/lib/night-adjustment-write", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/night-adjustment-write")),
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
  const cents = Object.values(nights);
  return {
    id,
    ageTier: "ADULT",
    isMember: false,
    memberId: null,
    stayStart: day(Math.min(...days)),
    stayEnd: day(Math.max(...days) + 1),
    priceCents: cents.includes(null) ? 15000 : cents.reduce<number>((sum, one) => sum + one!, 0),
    nights: days.map((night) => ({
      id: `${id}-${night}`, stayDate: day(night), priceCents: nights[night]!, priceSource: nights[night] === null ? "UNKNOWN" : "BOOKED",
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
      id: "p1", code: "ALP1269", type: "PERCENTAGE", percentOff: 80, maxRedemptions: 5,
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
      guests: [guest("g1", { 1: 5000, 2: 5000, 3: 5000 }), guest("g2", { 1: 5000 })],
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
      id: "p1", code: "ALP1269", type: "PERCENTAGE", percentOff: 80, maxRedemptions: 5,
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
    beneficiaryMemberId, bookingGuestId: whole ? guestId : null, bookingGuestNightId: whole ? null : `${guestId}-1`,
  });
  const picks = (...guestIds: string[]) => ({ guestTargets: guestIds.map((bookingGuestId) => ({ bookingGuestId })) });
  const samStays = [
    guest("g1", { 1: 5000, 2: 5000 }, { memberId: SAM }),
    guest("kid", { 1: 0, 2: 0 }, { memberId: KID }),
    guest("friend", { 1: 5000, 2: 5000 }),
  ];
  const FIXED = { type: "FIXED_AMOUNT", percentOff: null, valueCents: 2000 };
  const OPEN: [boolean, ...string[]] = [true];
  /** What a redemption stored: for whom, how many guests counted, and the rows. */
  const used = (members: string[], eligibleGuestCount: number, nightAdjustments: unknown[]) => ({ ...held(...members), eligibleGuestCount, nightAdjustments });
  const dearer = [samStays[0]!, guest("friend", { 1: 8000, 2: 8000 })];
  it.each([
    ["the guests the booker picked", { ...used([SAM], 1, [spent("friend", SAM)]), ...picks("friend") }, [false, SAM]],
    ["the guests the booker picked, on a code since kept to its members' own nights", { ...used([SAM], 1, [spent("friend", SAM)]), ...picks("friend"), nowGivenTo: [SAM] }, [false, SAM]],
    ["another member, never the booker", used([KID], 1, [spent("kid", KID)]), [true, KID]],
    ["another member and the booker", used([SAM, KID], 2, [spent("g1", SAM), spent("kid", KID)]), [true, SAM, KID]],
    ["another member, on a code open now", { ...used([KID], 1, [spent("kid", KID)]), nowGivenTo: [] }, [true, KID]],
    ["another member, on a code whose guests are now picked", { ...used([KID], 1, [spent("kid", KID)]), ownNights: false }, [true, KID]],
    ["a member staying on an organisation's booking", { ...used([KID], 1, [spent("kid", KID)]), memberId: null }, [true, KID]],
    ["anyone, on a stay the booker is not on", { ...used([SAM], 2, [spent("kid", SAM), spent("friend", SAM)]), guests: samStays.slice(1) }, OPEN],
    ["anyone, since a friend's night was discounted", used([SAM], 3, [spent("g1", SAM), spent("kid", SAM), spent("friend", SAM)]), OPEN],
    ["anyone, since a friend had a fixed amount off", { ...used([SAM], 1, [spent("friend", SAM, true)]), promo: FIXED, guests: dearer, maxGuests: 1 }, OPEN],
    ["the booker, and a member whose $0 nights counted too", used([SAM], 2, [spent("g1", SAM), spent("kid", KID)]), [true, SAM, KID]],
    ["the booker, on a code whose guests are now picked", { ...used([SAM], 1, [spent("g1", SAM)]), ownNights: false }, [true, SAM]],
    ["the booker, on a code since opened to anyone", { ...used([SAM], 1, [spent("g1", SAM)]), nowGivenTo: [] }, [true, SAM]],
    ["the booker, not a dearer friend, on a code for one guest since opened", { ...used([SAM], 1, [spent("g1", SAM)]), guests: dearer, nowGivenTo: [], maxGuests: 1 }, [true, SAM]],
    ["anyone, on a code for one guest spent on the dearest", { ...used([SAM], 1, [spent("friend", SAM)]), guests: dearer, maxGuests: 1 }, OPEN],
    ["anyone, on a code for one guest that is open now", { ...used([SAM], 1, [spent("g1", SAM)]), nowGivenTo: [], maxGuests: 1 }, OPEN],
    ["the booker, on a code for one guest given to members now", { ...used([SAM], 1, [spent("g1", SAM)]), maxGuests: 1 }, [true, SAM]],
    ["anyone, when more guests counted than shared the free nights", { ...used([SAM], 3, [spent("g1", SAM)]), nowGivenTo: [SAM] }, OPEN],
    ["anyone, past the guests picked before it was opened", { ...used([SAM], 3, [spent("g1", SAM), spent("friend", SAM)]), ...picks("g1") }, OPEN],
    ["the booker, not the others picked before it was kept to own nights", { ...used([SAM], 1, [spent("g1", SAM)]), ...picks("kid", "friend") }, [true, SAM]],
    ["its own members, past the guests picked before that", { ...used([SAM, KID], 2, [spent("g1", SAM), spent("kid", KID)]), ...picks("g1", "kid") }, [true, SAM, KID]],
    ["the guests the booker picked, on a code others have now", { ...used([SAM], 1, [spent("friend", SAM)]), ...picks("friend"), ownNights: false }, [false, SAM]],
    ["anyone, on the booker's account, though each guest holds it now", { ...used([SAM], 2, [spent("g1", SAM), spent("kid", SAM)]), guests: samStays.slice(0, 2), nowGivenTo: [SAM, KID] }, OPEN],
    ["the booker's own nights, with only the count to go by", { ...used([SAM], 1, []), nowGivenTo: [KID] }, [true, SAM]],
    ["the booker's own nights, with only the rows to go by", { ...held(SAM), nightAdjustments: [spent("g1", SAM)], nowGivenTo: [] }, [true, SAM]],
    ["anyone, when the holder it has now is not staying", { ...held(SAM), guests: samStays.slice(1), nowGivenTo: [SAM] }, OPEN],
    ["the booker, given a fixed amount off", { ...used([SAM], 1, [spent("g1", SAM, true)]), promo: FIXED, guests: dearer }, [true, SAM]],
    ["the guests the booker picked, all still to agree then, on a code others have now", { ...held(), ...picks("friend"), ownNights: false }, [false, SAM]],
    ["whom it does now, with no member recorded", { ...held(), guests: samStays.slice(1) }, [true, "member-new"]],
    ["whom it does now, where no reading matches the record", { ...used([SAM], 2, [spent("g1", SAM)]), nowGivenTo: [SAM] }, [true, SAM]],
    ["the holder recorded, where no reading matches and others have it now", used([SAM], 2, [spent("g1", SAM)]), [true, SAM]],
    ["the member recorded, though the guest it discounted is no longer them", used([KID], 1, [spent("friend", KID)]), [true, KID]],
  ] as Array<[string, Record<string, unknown> & {
    nowGivenTo?: string[]; ownNights?: boolean; maxGuests?: number; guests?: typeof samStays; promo?: object;
  }, [boolean, ...string[]]]>)("an accepted code reaches %s", async (_, { nowGivenTo = ["member-new"], ownNights = true, maxGuests, guests = samStays, promo, ...redemption }, [own, ...members]) => {
    codesTakeOff(8000);
    const accepted = code(redemption, {
      assignments: nowGivenTo.map((memberId) => ({ memberId })), assignedMembersOnlyOwnNights: ownNights, maxGuestsPerBooking: maxGuests ?? null, ...promo,
    });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: guests.reduce((sum, { priceCents }) => sum + priceCents, 0), finalPriceCents: 3000, guests }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode).toMatchObject({
      assignedMembersOnlyOwnNights: own, assignments: members.map((memberId) => ({ memberId })),
    });
  });

  const friendsNight = (night: number) => ({ ...spent("friend", SAM), bookingGuestNightId: `friend-${night}` });
  it.each([
    ["every night of the friend", [friendsNight(1), friendsNight(2)], {}, 1, []],
    ["the friend whole", [spent("friend", SAM, true)], FIXED, 1, []],
    ["one night of the friend", [friendsNight(1)], {}, 2, [SAM]],
  ])("shows a later code only what an earlier one left, having taken %s", async (_, rows, promo, counted, nowGivenTo) => {
    codesTakeOff(8000);
    const first = code(used([SAM], 1, rows), { code: "FIRST", maxGuestsPerBooking: 1, ...promo });
    const second = code(
      { id: "r2", applicationOrder: 1, ...used([SAM], counted, [spent("g1", SAM)]) },
      { id: "p2", code: "SECOND", assignments: nowGivenTo.map((memberId) => ({ memberId })) },
    );
    await charge(sam({ promoRedemptions: [first, second], totalPriceCents: 26000, finalPriceCents: 3000, guests: dearer }), 2);
    expect(store.price.mock.calls[0]![1].redemptions.map(({ promoCode }: { promoCode: { assignments: unknown[] } }) => promoCode.assignments)).toEqual([[], []]);
  });

  // Pat was asked before the stay was accepted, and agreed while it waited for approval.
  const pat = guest("pat", { 1: 5000, 2: 5000 }, { memberId: KID, consentStatus: "CONFIRMED", consentRequestedAt: day(1), consentRespondedAt: day(2) });
  it.each([
    ["open to anyone", used([SAM], 1, [spent("g1", SAM)]), [], true],
    ["given to its members' own nights", used([SAM], 1, [spent("g1", SAM)]), [SAM, KID], true],
    ["with guests picked", { ...used([SAM], 1, [spent("g1", SAM)]), ...picks("g1", "pat") }, [SAM], false],
  ])("reaches a guest who has agreed since, with a code %s", async (_, redemption, memberIds, assignedMembersOnlyOwnNights) => {
    codesTakeOff(8000);
    const terms = { assignments: memberIds.map((memberId) => ({ memberId })), assignedMembersOnlyOwnNights };
    await charge(sam({ promoRedemptions: [code(redemption, terms)], totalPriceCents: 30000, finalPriceCents: 9000, guests: memberIds.length > 0 ? [samStays[0]!, pat, samStays[2]!] : [samStays[0]!, pat] }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode).toMatchObject(terms);
    expect(store.price.mock.calls[0]![1].guests[1]).toMatchObject({ consentStatus: "CONFIRMED" });
  });

  it("counts a guest the record shows was there, who had agreed before", async () => {
    codesTakeOff(8000);
    // Both had the code by name; the club has since cleared its list.
    const accepted = code(used([SAM, KID], 2, [spent("g1", SAM), spent("pat", KID)]), { assignments: [], assignedMembersOnlyOwnNights: true });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: 30000, finalPriceCents: 9000, guests: [samStays[0]!, pat, samStays[2]!] }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode.assignments).toEqual([{ memberId: SAM }, { memberId: KID }]);
  });

  it.each([
    ["who shared the free nights, though none was theirs", [spent("g1", SAM)], [samStays[0]!, pat]],
    ["beside one who agreed since", [spent("g1", SAM), spent("pat", SAM)], [samStays[0]!, pat, { ...pat, id: "late", memberId: null }]],
  ])("counts a guest who had agreed before, %s, on a code others have now", async (_, rows, guests) => {
    codesTakeOff(8000);
    const accepted = code(used([SAM], 2, rows), { assignments: [{ memberId: "member-new" }] });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: 10000 * guests.length, finalPriceCents: 9000, guests }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode.assignments).toEqual([]);
  });

  it("knows a guest an officer added, who was never asked, was there", async () => {
    codesTakeOff(5000);
    // Kept to Sam's own nights when it was accepted, and opened to anyone since.
    const accepted = code(used([SAM], 1, [spent("g1", SAM)]), { assignments: [] });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: 20000, finalPriceCents: 9000, guests: [samStays[0]!, { ...pat, consentRequestedAt: null }] }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0].promoCode.assignments).toEqual([{ memberId: SAM }]);
  });

  it("leaves the guests picked as they are stored, one still awaiting consent included", async () => {
    codesTakeOff(8000);
    const picked = picks("friend", "kid");
    const accepted = code({ ...used([SAM], 1, [spent("friend", SAM)]), ...picked }, { assignments: [{ memberId: SAM }], assignedMembersOnlyOwnNights: false });
    await charge(sam({ promoRedemptions: [accepted], totalPriceCents: 20000, finalPriceCents: 3000, guests: samStays }), 2);
    expect(store.price.mock.calls[0]![1].redemptions[0]).toMatchObject(picked);
  });

  describe("a code cut since the accept", () => {
    /** What one code took off, a row at a time: `[guest, night or null for the whole guest, cents, who benefited]`. */
    type Row = [string, number | null, number | null, string?];
    const recorded = (id: string, rows: Row[], freeNightsUsed = 0) => {
      const off = (memberId: string) => rows.reduce((sum, [, , cents, who = SAM]) => (who === memberId ? sum + (cents ?? 0) : sum), 0);
      const members = [...new Set(rows.map(([, , , who = SAM]) => who))];
      return code({
        id,
        promoCodeId: `${id}-code`,
        priceAdjustmentCents: 0 - members.reduce((sum, memberId) => sum + off(memberId), 0),
        allocations: members.map((memberId) => ({ memberId, priceAdjustmentCents: 0 - off(memberId), freeNightsUsed })),
        nightAdjustments: rows.map(([guestId, night, cents, who = SAM]) => ({
          beneficiaryMemberId: who, amountCents: cents === null ? null : 0 - cents,
          bookingGuestId: night === null ? guestId : null, bookingGuestNightId: night === null ? null : `${guestId}-${night}`,
        })),
      });
    };
    /** Approve on the 2nd, today's codes taking off `today` cents. */
    async function approveWith(guests: ReturnType<typeof guest>[], codes: ReturnType<typeof code>[], today: number, over: object = {}) {
      const total = guests.reduce((sum, { priceCents }) => sum + priceCents, 0);
      const off = codes.reduce((sum, one) => sum - Number((one as { priceAdjustmentCents?: number }).priceAdjustmentCents), 0);
      store.price.mockResolvedValue({ priced: {
        priceAdjustmentCents: -today, outcomes: codes.map((redemption, applicationOrder) => ({ application: { redemption }, applicationOrder })),
      } });
      const cents = await charge(sam({
        guests, promoRedemptions: codes, totalPriceCents: total, promoAdjustmentCents: -off, finalPriceCents: total - off, ...over,
      }), 2);
      return { cents, given: store.persist.mock.calls[0]?.[1].priced };
    }
    const g1 = guest("g1", { 1: 5000, 2: 5000, 3: 5000 });
    const eighty = (guestId: string, nights: number[], who?: string): Row[] => nights.map((night) => [guestId, night, 4000, who]);

    it("takes off the nights left what it did when they were accepted", async () => {
      const { cents, given } = await approveWith([g1], [recorded("r1", eighty("g1", [1, 2, 3]))], 1000);
      expect(cents).toBe(2000);
      expect(written()).toMatchObject({ totalPriceCents: 10000, promoAdjustmentCents: -8000 });
      expect(given).toMatchObject({ priceAdjustmentCents: -8000, discountCents: 8000 });
      expect(given.adjustmentTargets).toEqual([2, 3].map((night) => ({
        promoCodeId: "r1-code", guestIndex: 0, scope: "night", stayDate: day(night), beneficiaryMemberId: SAM, amountCents: -4000,
      })));
      expect(store.cap).not.toHaveBeenCalled();
    });

    it("costs no more cut a little than cut a lot", async () => {
      expect((await approveWith([g1], [recorded("r1", eighty("g1", [1, 2, 3]))], 7000)).cents).toBe(2000);
    });

    it("gives today's discount when the code was raised", async () => {
      expect((await approveWith([g1], [recorded("r1", eighty("g1", [1, 2, 3]))], 9000)).cents).toBe(1000);
    });

    it("drops the share of a member who has left, and charges nothing for them", async () => {
      const { cents, given } = await approveWith(
        [guest("kid", { 1: 5000 }), g1], [recorded("r1", [...eighty("kid", [1], KID), ...eighty("g1", [1, 2, 3])])], 1000,
      );
      expect(cents).toBe(2000);
      expect(given.outcomes[0].result).toMatchObject({
        beneficiaryMemberIds: [SAM], discount: { eligibleGuestCount: 1, allocations: [{ memberId: SAM, priceAdjustmentCents: -8000 }] },
      });
      // The guest who left was first: the row names who is staying by their place now.
      expect(given.adjustmentTargets.map(({ guestIndex }: { guestIndex: number }) => guestIndex)).toEqual([0, 0]);
    });

    it("releases a code used only for a guest who has left", async () => {
      const { cents, given } = await approveWith([guest("kid", { 1: 5000 }), g1], [
        recorded("r1", [["kid", 1, 5000, KID]]), recorded("r2", eighty("g1", [1, 2, 3])),
      ], 1000);
      expect(cents).toBe(2000);
      expect(given.outcomes[0].result.error).toBeTruthy();
      expect(given.outcomes[1].result.error).toBeUndefined();
    });

    it("keeps a code that had nothing to take off yet", async () => {
      const { given } = await approveWith([g1], [recorded("r1", []), recorded("r2", eighty("g1", [1, 2, 3]))], 1000);
      expect(given.outcomes[0].result).toMatchObject({ discount: { priceAdjustmentCents: 0, allocations: [] } });
    });

    it.each([
      ["whole", 6000, 4000],
      ["up to what is left of that guest's nights", 12000, 0],
    ])("leaves a fixed amount with its guest, %s", async (_, off, charged) => {
      const friend = guest("friend", { 1: 5000, 2: 5000, 3: 5000 });
      const { cents, given } = await approveWith([g1, friend], [recorded("r1", [["g1", null, off]])], 1000);
      expect(cents).toBe(10000 + charged);
      expect(given.adjustmentTargets).toMatchObject([{ guestIndex: 0, scope: "guest", stayDate: null, amountCents: charged - 10000 }]);
    });

    it.each([
      ["gives back a later code whose only night has passed", { 1: 10000, 2: 12000 }, { error: expect.any(String) }],
      ["limits a later code to the night no other code holds", { 1: 10000, 2: 12000, 3: 3000 }, { discount: { priceAdjustmentCents: -3000 } }],
    ])("takes one code off a night, and %s", async (_, nights, later) => {
      const { cents, given } = await approveWith(
        [guest("g1", nights)], [recorded("r1", [["g1", 2, 5000]]), recorded("r2", [["g1", null, 8000]])], 1000,
      );
      expect(cents).toBe(7000);
      expect(given.outcomes[1].result).toMatchObject(later);
    });

    it("never goes below nothing where the booking's total is below its guests'", async () => {
      const { cents } = await approveWith([g1], [recorded("r1", eighty("g1", [1, 2, 3]))], 1000, {
        totalPriceCents: 12000, finalPriceCents: 0,
      });
      // $70 left to pay, and $80 recorded against the two nights left.
      expect(cents).toBe(0);
      expect(written()).toMatchObject({ totalPriceCents: 7000, promoAdjustmentCents: -7000 });
      expect(store.persist).not.toHaveBeenCalled();
      expect(store.cap).toHaveBeenCalledWith(tx, {
        bookingId: "sam", storedPromoAdjustmentCents: -12000, cappedPromoAdjustmentCents: -7000,
      });
    });

    it("charges nothing, not today's lower discount, where the record covers more than the nights left cost", async () => {
      // $40, $50 and $50 on a total of $110; two free nights accepted for $10, since cut to one.
      const { cents } = await approveWith(
        [guest("g1", { 1: 4000, 2: 5000, 3: 5000 })], [recorded("r1", [["g1", 2, 5000], ["g1", 3, 5000]], 2)], 5000,
        { totalPriceCents: 11000, finalPriceCents: 1000 },
      );
      expect(cents).toBe(0);
      expect(written()).toMatchObject({ totalPriceCents: 7000, promoAdjustmentCents: -7000 });
    });

    it("counts only the free nights still to come", async () => {
      const { given } = await approveWith([g1], [recorded("r1", [["g1", 1, 5000], ["g1", 2, 5000]], 2)], 1000);
      expect(given.outcomes[0].result.discount).toMatchObject({ freeNightsUsed: 1, allocations: [{ freeNightsUsed: 1 }] });
    });

    it.each([
      ["a row's amount is not known", [["g1", 1, null], ["g1", 2, 6000]] as Row[], {}, 9000],
      ["the rows do not come to the accepted discount", eighty("g1", [1, 2, 3]), { promoAdjustmentCents: -12500, finalPriceCents: 2500 }, 2500],
    ])("cuts the whole discount to fit when %s", async (_, rows, over, charged) => {
      const { cents } = await approveWith([g1], [recorded("r1", rows)], 0, over);
      expect(cents).toBe(charged);
      expect(store.persist).not.toHaveBeenCalled();
      expect(store.cap).toHaveBeenCalledTimes(1);
    });
  });

  it("never charges more than was accepted, and cuts the stored discount to fit where no row says which night it came off", async () => {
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

  it("never goes below nothing where today's codes take off more than the nights left cost", async () => {
    // A fixed nightly price is not capped at the total: $80 off the $70 left.
    codesTakeOff(8000);
    const booking = sam({ promoRedemptions: [code()], totalPriceCents: 12000, promoAdjustmentCents: -12000, finalPriceCents: 0 });
    expect(await charge(booking, 2)).toBe(0);
    expect(written()).toMatchObject({ totalPriceCents: 7000, promoAdjustmentCents: -7000 });
    expect(store.cap).toHaveBeenCalledWith(tx, {
      bookingId: "sam", storedPromoAdjustmentCents: -12000, cappedPromoAdjustmentCents: -7000,
    });
    expect(store.persist).not.toHaveBeenCalled();
  });

  it("refuses, writing nothing, where the floor would stretch a code that raised the price", async () => {
    // One code put $50 on and another took $60 off: $10 off stored, and $70 to take off now.
    codesTakeOff(8000);
    const booking = sam({
      promoRedemptions: [code({ priceAdjustmentCents: 5000 }), code({ id: "r2", priceAdjustmentCents: -6000 })],
      totalPriceCents: 12000, promoAdjustmentCents: -1000, finalPriceCents: 11000,
    });
    await expect(charge(booking, 2)).rejects.toMatchObject({ status: 409 });
    expect(store.cap).not.toHaveBeenCalled();
    expect(store.write).not.toHaveBeenCalled();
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
