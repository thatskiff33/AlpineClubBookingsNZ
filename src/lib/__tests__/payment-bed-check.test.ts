import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { countBeds } = vi.hoisted(() => ({ countBeds: vi.fn() }));
vi.mock("@/lib/capacity", () => ({ checkCapacityForGuestRanges: countBeds }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn() } }));

import { bookingKeepsItsBeds } from "@/lib/booking-status";
import logger from "@/lib/logger";
import { checkBedsForPayment } from "@/lib/payment-bed-check";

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
