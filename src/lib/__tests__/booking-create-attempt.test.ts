import { describe, expect, it } from "vitest";
import {
  bookingAttemptSchema,
  BOOKING_ATTEMPT_DIFFERENT_CODE,
  BOOKING_ATTEMPT_ENDED_CODE,
  differentAttemptMessage,
  earlierBookingIdFrom,
  endedAttemptMessage,
  replySettlesKey,
} from "@/lib/booking-create-attempt";
import { fingerprintOf } from "@/lib/booking-create-replay";

const KEY = "0d0c1a52-6a1f-4c39-9f0e-0c9a1f6f2b11";

describe("replySettlesKey (INV-PAY-181)", () => {
  it.each([
    ["a saved booking", 201, { id: "booking-1" }],
    ["a replay", 200, { id: "booking-1", replay: { amountOwedCents: 0, hasGroup: false } }],
    ["an earlier press that asked for something else", 409, { code: BOOKING_ATTEMPT_DIFFERENT_CODE }],
    ["an earlier booking that has ended", 409, { code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: null }],
  ])("%s finishes the key", (_name, status, data) => {
    expect(replySettlesKey({ status, data })).toBe(true);
  });

  it.each([
    ["the lodge is full", 409, { code: "CAPACITY_EXCEEDED" }],
    ["a member is already booked", 409, { code: "BOOKING_MEMBER_NIGHT_CONFLICT", bookingId: "booking-9" }],
    ["a refused request", 400, { error: "Invalid input" }],
    ["too many requests", 429, { error: "Too many requests" }],
    ["a busy 503", 503, { error: "Nothing was saved" }],
    ["a fault that names a booking", 500, { id: "booking-1" }],
    ["a success with no booking", 200, { ok: true }],
    ["a body that is not an object", 200, "booking-1"],
    ["no body", 0, null],
  ])("%s keeps the key", (_name, status, data) => {
    expect(replySettlesKey({ status, data })).toBe(false);
  });
});

describe("earlierBookingIdFrom", () => {
  it("opens the earlier booking only from the two refusals that name it", () => {
    expect(earlierBookingIdFrom({ code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" })).toBe("booking-1");
    expect(earlierBookingIdFrom({ code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: "booking-1" })).toBe("booking-1");
    expect(earlierBookingIdFrom({ code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: null })).toBeNull();
    expect(earlierBookingIdFrom({ code: "BOOKING_MEMBER_NIGHT_CONFLICT", bookingId: "booking-9" })).toBeNull();
    expect(earlierBookingIdFrom(null)).toBeNull();
  });
});

describe("the wording", () => {
  it("says nothing new was booked, and stays true when only the price moved", () => {
    expect(differentAttemptMessage("3 Jul 2026 to 5 Jul 2026")).toBe(
      "An earlier press on this page already made a booking for 3 Jul 2026 to 5 Jul 2026. Its details or price differ from what this page shows now. Nothing new was booked. Open that booking to check it, or press again to make a separate booking.",
    );
    expect(endedAttemptMessage("cancelled")).toBe(
      "Your earlier press made this booking, and it has since been cancelled. Nothing new was booked. Press again to book.",
    );
  });
});

describe("the attempt a page sends", () => {
  it("takes a random key and refuses one a person could guess", () => {
    expect(bookingAttemptSchema.safeParse({ key: KEY }).success).toBe(true);
    expect(bookingAttemptSchema.safeParse({ key: "1" }).success).toBe(false);
    expect(bookingAttemptSchema.safeParse({ key: KEY, quotedPriceCents: 12.5 }).success).toBe(false);
  });
});

describe("fingerprintOf", () => {
  const ask = {
    checkIn: new Date("2026-07-03T00:00:00.000Z"),
    checkOut: new Date("2026-07-05T00:00:00.000Z"),
    guests: [{ firstName: "Robin", lastName: "Visitor" }],
    applyCreditCents: 10_000 as number | undefined,
    attempt: { key: KEY, quotedPriceCents: 24_000, useCredit: true },
  };

  it("is the same for the same ask under another key, or once the credit is spent", () => {
    const other = { ...ask.attempt, key: "6f4e3b0a-6a59-4a7a-8f3a-6f3a2d1c0b9a" };
    expect(fingerprintOf({ ...ask, attempt: other })).toBe(fingerprintOf(ask));
    expect(fingerprintOf({ ...ask, applyCreditCents: undefined })).toBe(fingerprintOf(ask));
  });

  it.each([
    ["another night", { checkOut: new Date("2026-07-06T00:00:00.000Z") }],
    ["another guest", { guests: [...ask.guests, { firstName: "Sam", lastName: "Friend" }] }],
    ["a draft", { draft: true }],
    ["another price on the page", { attempt: { ...ask.attempt, quotedPriceCents: 20_000 } }],
    ["the credit unticked", { attempt: { ...ask.attempt, useCredit: false } }],
  ])("differs for %s", (_name, change) => {
    expect(fingerprintOf({ ...ask, ...change })).not.toBe(fingerprintOf(ask));
  });
});
