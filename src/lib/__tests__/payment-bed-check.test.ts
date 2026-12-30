import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { countBeds, lodgeBeds } = vi.hoisted(() => ({ countBeds: vi.fn(), lodgeBeds: vi.fn() }));
vi.mock("@/lib/lodge-capacity", () => ({ getLodgePartnerSharedCapacityStatus: lodgeBeds }));
vi.mock("@/lib/capacity", () => ({ checkCapacityForGuestRanges: countBeds }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn() } }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { bookingKeepsItsBeds } from "@/lib/booking-status";
import logger from "@/lib/logger";
import { bedsLostToCapacityCut, checkBedsForPayment } from "@/lib/payment-bed-check";

// ALP-1288: the one bed check every payment door makes. The doors themselves, on
// real rows, are in held-booking-pays-when-overbooked.realdb.test.ts.

const SET = new Date("2026-06-01T00:00:00.000Z");
const NO_BEDS = { status: "PAYMENT_PENDING", originBookingRequest: null, adminCapacityHoldAt: null, capacityOverriddenAt: null };
const REQUEST = { id: "request-1" };

describe("bookingKeepsItsBeds", () => {
  it.each([
    ["an officer is holding its beds", { adminCapacityHoldAt: SET }, true],
    ["an officer let it in over capacity", { capacityOverriddenAt: SET }, true],
    ["it is an approved request nobody has paid for", { status: "PENDING", originBookingRequest: REQUEST }, true],
    ["it is parked for an officer's review", { status: "AWAITING_REVIEW" }, true],
    ["it only waits for payment", {}, false],
    ["it is an ordinary pending booking", { status: "PENDING" }, false],
    ["it was an approved request, and now waits for payment", { originBookingRequest: REQUEST }, false],
    // The hold counts only while the booking waits for payment (#1764).
    ["it is a waitlist place with an old hold", { status: "WAITLISTED", adminCapacityHoldAt: SET }, false],
    ["it is cancelled with an old hold", { status: "CANCELLED", adminCapacityHoldAt: SET }, false],
  ])("when %s", (_why, booking, keeps) => {
    expect(bookingKeepsItsBeds({ ...NO_BEDS, ...booking })).toBe(keeps);
  });
});

describe("checkBedsForPayment", () => {
  const tx = {} as Prisma.TransactionClient;
  const checkIn = new Date("2026-09-01T00:00:00.000Z");
  const checkOut = new Date("2026-09-03T00:00:00.000Z");
  const booking = { ...NO_BEDS, id: "booking-1", checkIn, checkOut, guests: [] };
  const nightDetails = [{ date: checkIn, occupiedBeds: 5, availableBeds: -1 }];

  beforeEach(() => {
    vi.clearAllMocks();
    countBeds.mockResolvedValue({ available: false, minAvailable: -1, nightDetails });
  });

  it("counts everyone else's beds and refuses a booking that holds none, naming the nights", async () => {
    await expect(checkBedsForPayment(tx, "lodge-1", booking)).resolves.toEqual({ mayPay: false, nightDetails });
    expect(countBeds).toHaveBeenCalledExactlyOnceWith("lodge-1", checkIn, checkOut, booking.guests, "booking-1", tx);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("lets a booking pay for beds that are its own, and logs that the lodge was full", async () => {
    await expect(checkBedsForPayment(tx, "lodge-1", { ...booking, adminCapacityHoldAt: SET })).resolves.toMatchObject({ mayPay: true });
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it("lets any booking pay while there is room, with nothing to log", async () => {
    countBeds.mockResolvedValue({ available: true, minAvailable: 2, nightDetails: [] });
    await expect(checkBedsForPayment(tx, "lodge-1", booking)).resolves.toMatchObject({ mayPay: true });
    expect(logger.info).not.toHaveBeenCalled();
  });
});

// The deadline job over real rows is in the PostgreSQL suite; these are the sums
// that its one party size and one set of nights cannot tell apart.
describe("bedsLostToCapacityCut (INV-ADDPAY-007)", () => {
  const day = (date: number) => new Date(`2026-09-0${date}T00:00:00.000Z`);
  const stay = (from: number, to: number, memberIds: Array<string | null>, unnamed = 0) => ({
    checkIn: day(from),
    checkOut: day(to),
    guests: memberIds.map((memberId) => ({ memberId, stayStart: day(from), stayEnd: day(to), nights: [] })),
    pendingAdultReservationNights: unnamed ? [{ night: day(from), adultCount: unnamed }] : [],
  });
  const two = [null, null];
  /** A request for two on the nights of the 1st and 2nd, both short of beds. */
  const lost = async (
    others: ReturnType<typeof stay>[],
    { stamped = false, guests = two as Array<string | null>, couples = [] as string[][] } = {},
  ) => {
    const findMany = vi.fn().mockResolvedValue(others);
    const findPairs = vi.fn(async ({ where }: { where: { memberAId: { in: string[] }; memberBId: { in: string[] } } }) =>
      couples.map(([memberAId, memberBId]) => ({ memberAId: memberAId!, memberBId: memberBId! }))
        .filter((pair) => where.memberAId.in.includes(pair.memberAId) && where.memberBId.in.includes(pair.memberBId)));
    const tx = { booking: { findMany }, memberPartnerLink: { findMany: findPairs } } as unknown as Prisma.TransactionClient;
    return bedsLostToCapacityCut(
      tx,
      "lodge-1",
      { id: "request", ...stay(1, 3, guests), capacityOverriddenAt: stamped ? SET : null },
      [1, 2].map((date) => ({ date: day(date), occupiedBeds: 9, availableBeds: -1, wholeLodgeHeld: false })),
    );
  };

  beforeEach(() => {
    lodgeBeds.mockResolvedValue({ capacity: 4, partnerSharedHeadroom: 0 });
  });

  it("counts each night by itself: two parties that never meet leave room for it", async () => {
    await expect(lost([stay(1, 2, two), stay(2, 3, two)])).resolves.toBe(false);
    await expect(lost([stay(1, 2, two), stay(1, 3, [null])])).resolves.toBe(true);
  });

  it("counts a school hold's unnamed adults on the nights they are held for", async () => {
    await expect(lost([stay(1, 3, [null], 1)])).resolves.toBe(false);
    await expect(lost([stay(1, 3, [null], 2)])).resolves.toBe(true);
  });

  it("allows a double bed only to a couple who are both there that night", async () => {
    lodgeBeds.mockResolvedValue({ capacity: 4, partnerSharedHeadroom: 2 });
    const couples = [["ana", "ben"]];
    await expect(lost([stay(1, 3, ["ben", null, null])], { guests: ["ana", null], couples })).resolves.toBe(false);
    // Two doubles, but nobody to share one: a bed was taken away.
    await expect(lost([stay(1, 3, ["ben", null, null])], { guests: ["ana", null] })).resolves.toBe(true);
    // Five each night, but Ben stays the first only, so nobody shares on the second.
    await expect(lost([stay(1, 2, ["ben"]), stay(1, 3, two), stay(2, 3, [null])], { guests: ["ana", null], couples })).resolves.toBe(true);
  });

  it("allows no more couples than the lodge has doubles for", async () => {
    lodgeBeds.mockResolvedValue({ capacity: 2, partnerSharedHeadroom: 1 });
    const couples = [["ana", "ben"], ["cat", "dan"]];
    await expect(lost([stay(1, 3, ["cat", "dan"])], { guests: ["ana", "ben"], couples })).resolves.toBe(true);
  });

  it("never cancels a request that was itself let in over capacity", async () => {
    await expect(lost([stay(1, 3, [null, null, null])], { stamped: true })).resolves.toBe(false);
  });
});
