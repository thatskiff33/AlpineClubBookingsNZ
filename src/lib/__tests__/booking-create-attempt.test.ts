import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bookingAttemptSchema,
  BOOKING_ATTEMPT_DIFFERENT_CODE,
  BOOKING_ATTEMPT_ENDED_CODE,
  differentAttemptMessage,
  BOOKING_CREATE_CONTENDED_CODE,
  earlierBookingFrom,
  endedAttemptMessage,
  isBusyReply,
  replySavedNothing,
  replySettlesKey,
} from "@/lib/booking-create-attempt";
import { answerRepeatPresses, fingerprintOf } from "@/lib/booking-create-replay";
import { stableDigest } from "@/lib/stable-digest";
import { madeUpPressKey } from "./support/made-up-press-key";

const KEY = madeUpPressKey(1);

describe("replySettlesKey (INV-PAY-182)", () => {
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

describe("what a refused press says about itself", () => {
  it.each([
    ["the busy 503", 503, { code: BOOKING_CREATE_CONTENDED_CODE }, true, true],
    ["the Xero lock-date 503", 503, { code: "XERO_LOCK_DATE_CHECK_FAILED" }, false, false],
    ["a gateway's 503", 503, null, false, false],
    ["a server fault", 500, { error: "Failed to create booking" }, false, false],
    ["a refusal", 409, { code: "CAPACITY_EXCEEDED" }, true, false],
    ["too many requests", 429, { error: "Too many requests" }, true, false],
  ])("%s", (_name, status, data, savedNothing, busy) => {
    expect(replySavedNothing({ status, data })).toBe(savedNothing);
    expect(isBusyReply({ status, data })).toBe(busy);
  });
});

describe("earlierBookingFrom", () => {
  it("opens the earlier booking only from the two refusals that name it", () => {
    const opened = { id: "booking-1", message: "Told." };
    expect(earlierBookingFrom({ code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" }, "Told.")).toEqual(opened);
    expect(earlierBookingFrom({ code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: "booking-1" }, "Told.")).toEqual(opened);
    expect(earlierBookingFrom({ code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: null }, "Told.")).toBeNull();
    expect(earlierBookingFrom({ code: "BOOKING_MEMBER_NIGHT_CONFLICT", bookingId: "booking-9" }, "Told.")).toBeNull();
    expect(earlierBookingFrom(null, "Told.")).toBeNull();
  });
});

describe("the wording", () => {
  it.each([
    ["PAYMENT_PENDING", "made a booking"],
    ["DRAFT", "saved a draft"],
    ["WAITLISTED", "joined the waitlist"],
    ["WAITLIST_OFFERED", "joined the waitlist"],
  ])("of another ask says what a %s press did, and stays true when only the button or the price changed", (status, did) => {
    expect(differentAttemptMessage(status, "3 Jul 2026 to 5 Jul 2026")).toBe(
      `An earlier press on this page already ${did} for 3 Jul 2026 to 5 Jul 2026. This press was for something different, or at a different price. Nothing new was booked. Open that booking to check it, or press again to make a separate booking.`,
    );
  });

  it.each([
    ["PAYMENT_PENDING", "made a booking"],
    ["DRAFT", "saved a draft"],
    ["WAITLISTED", "joined the waitlist"],
  ])("tells an officer whose name a %s press was in", (status, did) => {
    expect(differentAttemptMessage(status, "3 Jul 2026 to 5 Jul 2026", "Ann Lee")).toContain(
      `An earlier press on this page already ${did} in Ann Lee's name for 3 Jul 2026 to 5 Jul 2026. This press was`,
    );
  });

  it.each(["cancelled", "removed"] as const)("of a booking since %s offers a new one", (how) => {
    expect(endedAttemptMessage(how)).toBe(
      `An earlier press on this page went through, but what it made has since been ${how}. Nothing new was booked. Press again to make a new one.`,
    );
  });

  it.each([
    ["cancelled", "Press again to make a new one."],
    ["removed", "Press again to make a new one."],
    ["changed", "Open that booking to check it, or press again to make a separate booking."],
  ] as const)("of a booking since %s tells an officer whose name it was in", (how, next) => {
    expect(endedAttemptMessage(how, "Ann Lee")).toBe(
      `An earlier press on this page went through, but what it made in Ann Lee's name has since been ${how}. Nothing new was booked. ${next}`,
    );
  });

  it("of a booking since changed, which still stands, says to open it first", () => {
    expect(endedAttemptMessage("changed")).toBe(
      "An earlier press on this page went through, but what it made has since been changed. Nothing new was booked. Open that booking to check it, or press again to make a separate booking.",
    );
  });
});

describe("the attempt a page sends", () => {
  it("takes a random key and refuses one a person could guess", () => {
    expect(bookingAttemptSchema.safeParse({ key: KEY }).success).toBe(true);
    expect(bookingAttemptSchema.safeParse({ key: "1" }).success).toBe(false);
    expect(bookingAttemptSchema.safeParse({ key: KEY, quotedPriceCents: 12.5 }).success).toBe(false);
  });

  it("is never refused for the price shown: a stale code can take that below zero", () => {
    expect(bookingAttemptSchema.safeParse({ key: KEY, quotedPriceCents: -500 }).success).toBe(true);
  });
});

describe("answerRepeatPresses", () => {
  it("still says too many requests when the handler fails after the limit was hit", async () => {
    const limited = NextResponse.json({ error: "Too many requests" }, { status: 429 });
    const route = answerRepeatPresses(async (_request, press) => {
      press.rateLimited = limited;
      throw new Error("the body could not be read");
    });
    expect(await route(new NextRequest("http://localhost/api/bookings", { method: "POST" }))).toBe(limited);
  });
});

describe("fingerprintOf", () => {
  beforeEach(() => vi.stubEnv("AUTH_SECRET", "one-made-up-secret"));
  afterEach(() => vi.unstubAllEnvs());

  const ask = {
    checkIn: new Date("2026-07-03T00:00:00.000Z"),
    checkOut: new Date("2026-07-05T00:00:00.000Z"),
    guests: [{ firstName: "Robin", lastName: "Visitor" }],
    applyCreditCents: 10_000 as number | undefined,
    attempt: { key: KEY, quotedPriceCents: 24_000, useCredit: true },
  };

  it("is the same for the same ask under another key, or once the credit is spent", () => {
    const other = { ...ask.attempt, key: madeUpPressKey(2) };
    expect(fingerprintOf({ ...ask, attempt: other })).toBe(fingerprintOf(ask));
    expect(fingerprintOf({ ...ask, applyCreditCents: undefined })).toBe(fingerprintOf(ask));
  });

  it("cannot be worked out without the server's secret, and changes with it", () => {
    const stored = fingerprintOf(ask);
    const { quotedPriceCents, useCredit } = ask.attempt;
    const plain = { ...ask, applyCreditCents: undefined, attempt: { quotedPriceCents, useCredit } };
    expect(stored).not.toBe(stableDigest(JSON.parse(JSON.stringify(plain))));
    vi.stubEnv("AUTH_SECRET", "another-made-up-secret");
    expect(fingerprintOf(ask)).not.toBe(stored);
  });

  it("is the same whether or not the officer had to answer a warning first", () => {
    expect(fingerprintOf({ ...ask, confirmOverCapacity: true })).toBe(fingerprintOf(ask));
    expect(fingerprintOf({ ...ask, adultMemberHostingReason: "Known to the club" })).toBe(fingerprintOf(ask));
  });

  it.each([
    ["another night", { checkOut: new Date("2026-07-06T00:00:00.000Z") }],
    ["another guest", { guests: [...ask.guests, { firstName: "Sam", lastName: "Friend" }] }],
    ["a draft", { draft: true }],
    ["another price on the page", { attempt: { ...ask.attempt, quotedPriceCents: 20_000 } }],
    ["the member emailed or not", { notifyMember: false }],
    ["the credit unticked", { attempt: { ...ask.attempt, useCredit: false } }],
  ])("differs for %s", (_name, change) => {
    expect(fingerprintOf({ ...ask, ...change })).not.toBe(fingerprintOf(ask));
  });
});
