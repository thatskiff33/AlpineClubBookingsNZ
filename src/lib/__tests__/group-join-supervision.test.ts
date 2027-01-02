import { describe, expect, it, vi, beforeEach } from "vitest";
import { BookingStatus, type BookingStatus as Status } from "@prisma/client";

/** `INV-HOST-060`: the judgements at the doors into a group, over a fake transaction. */
const mocks = vi.hoisted(() => ({ policies: vi.fn(), booking: vi.fn(), transaction: vi.fn(), place: vi.fn(), deliver: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: { adultMemberHostingPolicy: { findMany: mocks.policies }, booking: { findUnique: mocks.booking }, $transaction: mocks.transaction },
}));
vi.mock("@/lib/bed-allocation-lifecycle", () => ({ reconcileBedAllocationsForBooking: mocks.place }));
vi.mock("@/lib/booking-review-waiting-notice", () => ({ deliverReviewWaitingNotice: mocks.deliver, recordReviewWaitingOwed: vi.fn() }));

import { nightsToShowSignUp, parkConfirmedJoinWithGap, placeWaitingJoin, readJoinStanding } from "@/lib/group-join-supervision";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const STAY = { checkIn: day("2026-09-04"), checkOut: day("2026-09-06") };
const NIGHTS = ["2026-09-04", "2026-09-05"];
const KID = { firstName: "Mia", lastName: "Reid", ageTier: "CHILD" as const };
const DAD = { firstName: "Tom", lastName: "Reid", ageTier: "ADULT" as const };
const lodgeChooses = (supervisionMode: "DISABLED" | "ADMIN_REVIEW_REQUIRED") =>
  mocks.policies.mockResolvedValue([{ scopeKey: "club-wide", lodgeId: null, mode: "DISABLED", supervisionMode }]);

beforeEach(() => {
  vi.clearAllMocks();
  lodgeChooses("ADMIN_REVIEW_REQUIRED");
});

describe("the dates a public sign-up is shown", () => {
  const ask = (guests: Array<typeof KID | typeof DAD>, adultSupervisionNights?: string[]) => nightsToShowSignUp("lodge", { guests, adultSupervisionNights }, STAY);

  it("are shown until exactly those dates come back, in any order", async () => {
    for (const sent of [undefined, [], ["2026-09-04"], [...NIGHTS, "2026-09-06"], ["2026-09-04", "2026-09-06"]]) expect(await ask([KID], sent)).toEqual(NIGHTS);
    expect(await ask([KID], [...NIGHTS].reverse())).toBeNull();
  });

  it("are never shown with an adult every night, or at a lodge that allows it, whatever was sent", async () => {
    expect(await ask([DAD, KID])).toBeNull();
    expect(await ask([DAD, KID], NIGHTS)).toBeNull();
    lodgeChooses("DISABLED");
    expect(await ask([KID])).toBeNull();
  });
});

describe("a sign-up just saved", () => {
  const save = (tiers: string[]) => {
    const row = {
      id: "joiner", parentBookingId: "organiser", lodgeId: "lodge", memberId: "contact", status: "PENDING", ...STAY, requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null,
      groupBookingJoin: { id: "join" },
      guests: tiers.map((ageTier, index) => ({
        id: `guest-${index}`, firstName: "Mia", lastName: "Reid", ageTier, consentStatus: null, stayStart: STAY.checkIn, stayEnd: STAY.checkOut, nights: NIGHTS.map((night) => ({ stayDate: day(night) })),
      })),
    };
    /** The organiser's own booking, which has an adult every night and must cover nobody here. */
    const organiser = { ...row, id: "organiser", parentBookingId: null, memberId: "organiser", groupBookingJoin: null, guests: [{ ...row.guests[0]!, id: "olive", ageTier: "ADULT" }] };
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const tx = { booking: { findUniqueOrThrow: async () => row, findMany: async () => [row, organiser], updateMany }, adultMemberHostingPolicy: { findMany: mocks.policies } };
    return { updateMany, park: () => parkConfirmedJoinWithGap(tx as never, "joiner", CLUB_FORMAT_TEST) };
  };

  it("with a gap opens a review nobody wrote a reason for, and parks", async () => {
    const { park, updateMany } = save(["CHILD"]);
    expect(await park()).toBe(true);
    expect(updateMany.mock.calls.map(([call]) => call)).toEqual([
      { where: { id: "joiner", deletedAt: null }, data: expect.objectContaining({ adminReviewStatus: "PENDING", memberReviewJustification: expect.stringMatching(/^Automatic: /) }) },
      { where: { id: "joiner", status: "PENDING" }, data: { status: "AWAITING_REVIEW" } },
    ]);
  });

  it.each([["an adult stays every night", ["ADULT", "CHILD"], "ADMIN_REVIEW_REQUIRED"], ["the lodge allows it", ["CHILD"], "DISABLED"]] as const)("is left alone when %s", async (_why, tiers, mode) => {
    lodgeChooses(mode);
    const { park, updateMany } = save([...tiers]);
    expect(await park()).toBe(false);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("still emails officers when its beds cannot be placed", async () => {
    mocks.place.mockRejectedValue(new Error("busy"));
    await placeWaitingJoin("joiner", null);
    expect(mocks.deliver).toHaveBeenCalledTimes(1);
  });
});

describe("where a used link says its booking has got to", () => {
  const standing = (status: Status, review: object = {}) => {
    mocks.booking.mockResolvedValue({ status, deletedAt: null, requiresAdminReview: false, adminReviewStatus: null, adminReviewReason: null, ...review });
    return readJoinStanding("joiner");
  };
  const OPEN = { requiresAdminReview: true, adminReviewStatus: "PENDING" };

  it("reads the status and the review together", async () => {
    expect(await standing(BookingStatus.AWAITING_REVIEW, OPEN)).toBe("waiting");
    expect(await standing(BookingStatus.PENDING, OPEN)).toBe("waiting");
    expect(await standing(BookingStatus.PENDING)).toBe("payable");
    expect(await standing(BookingStatus.PAYMENT_PENDING, { ...OPEN, adminReviewStatus: "APPROVED" })).toBe("payable");
    expect(await standing(BookingStatus.PAID, OPEN)).toBe("paid");
    expect(await standing(BookingStatus.COMPLETED)).toBe("paid");
  });

  it("says it ended when cancelled, declined, deleted or gone", async () => {
    expect(await standing(BookingStatus.CANCELLED)).toBe("ended");
    expect(await standing(BookingStatus.BUMPED)).toBe("ended");
    expect(await standing(BookingStatus.AWAITING_REVIEW, { ...OPEN, adminReviewStatus: "REJECTED" })).toBe("ended");
    expect(await standing(BookingStatus.PENDING, { deletedAt: new Date("2026-07-01") })).toBe("ended");
    mocks.booking.mockResolvedValue(null);
    expect(await readJoinStanding("joiner")).toBe("ended");
  });
});
