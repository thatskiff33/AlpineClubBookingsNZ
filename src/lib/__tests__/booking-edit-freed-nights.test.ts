import { beforeEach, describe, expect, it, vi } from "vitest";

// ALP-1219: which nights an edit freed a bed on, and the offer pass it starts.
// The editor's own doors are driven against PostgreSQL in
// `booking-edit-waitlist-pass.realdb.test.ts`.

const h = vi.hoisted(() => ({ pass: vi.fn(), loggerError: vi.fn() }));
vi.mock("@/lib/waitlist", () => ({ processWaitlistForDates: h.pass }));
vi.mock("@/lib/logger", () => ({ default: { error: h.loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { nightsFreedByEdit, ownBedsCoverEdit, readNightsFreedByEdit } from "@/lib/booking-edit-freed-nights";
import { startWaitlistPassForFreedNights } from "@/lib/booking-edit-waitlist-pass";
import { parseDateOnly } from "@/lib/date-only";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

type Booking = Parameters<typeof nightsFreedByEdit>[0];

const day = (n: number) => parseDateOnly(`2026-08-${String(n).padStart(2, "0")}`);
const TODAY = parseDateOnly("2026-07-01");

/** A guest staying from one day to another, or on a list of separate nights. */
const stays = (from: number, to: number) => ({ stayStart: day(from), stayEnd: day(to), nights: [] });
const staysOn = (...nights: number[]) => ({
  stayStart: day(nights[0]!),
  stayEnd: day(nights[nights.length - 1]! + 1),
  nights: nights.map((night) => ({ stayDate: day(night) })),
});

/** A confirmed booking for two over the nights of 10, 11 and 12 August. */
const booking = (overrides: Partial<Booking> = {}): Booking => ({
  lodgeId: "lodge-1",
  status: "CONFIRMED",
  checkIn: day(10),
  checkOut: day(13),
  wholeLodgeHold: false,
  adminCapacityHoldAt: null,
  waitlistOfferedLodgeId: null,
  guests: [stays(10, 13), stays(10, 13)],
  ...overrides,
});

const freed = (before: Booking, after: Booking, { isRequestConverted = false, today = TODAY, countsLiveOffer = false } = {}) =>
  nightsFreedByEdit(before, after, { isRequestConverted, today, countsLiveOffer });

const span = (from: number, to: number) => ({ checkIn: day(from), checkOut: day(to), lodgeId: "lodge-1" });

beforeEach(() => vi.clearAllMocks());

describe("nightsFreedByEdit", () => {
  it("a removed guest frees each night they held, at the booking's lodge", () => {
    expect(freed(booking(), booking({ guests: [stays(10, 13)] }))).toEqual(span(10, 13));
  });

  it("a shortened stay frees only the nights that were dropped", () => {
    const after = booking({ checkOut: day(12), guests: [stays(10, 12), stays(10, 12)] });
    expect(freed(booking(), after)).toEqual(span(12, 13));
  });

  it("a stay moved later frees only the nights it left", () => {
    const after = booking({ checkIn: day(12), checkOut: day(15), guests: [stays(12, 15), stays(12, 15)] });
    expect(freed(booking(), after)).toEqual(span(10, 12));
  });

  it("one guest off one night frees that night", () => {
    expect(freed(booking(), booking({ guests: [stays(10, 13), staysOn(10, 12)] }))).toEqual(span(11, 12));
  });

  it("freed nights with a kept night between them name each run", () => {
    expect(freed(booking(), booking({ guests: [stays(10, 13), staysOn(11)] }))).toEqual({
      ...span(10, 13),
      runs: [{ checkIn: day(10), checkOut: day(11) }, { checkIn: day(12), checkOut: day(13) }],
    });
  });

  it("frees nothing when the party is unchanged, grows, or swaps one guest for another", () => {
    expect(freed(booking(), booking())).toBeNull();
    expect(freed(booking(), booking({ guests: [stays(10, 13), stays(10, 13), stays(10, 13)] }))).toBeNull();
    expect(freed(booking({ guests: [staysOn(10), staysOn(11)] }), booking({ guests: [staysOn(11), staysOn(10)] }))).toBeNull();
  });

  it("frees nothing when the booking held no bed before the edit", () => {
    for (const status of ["WAITLISTED", "PENDING", "PAYMENT_PENDING"]) {
      expect(freed(booking({ status }), booking({ status, guests: [stays(10, 13)] })), status).toBeNull();
    }
  });

  it("an officer's shift alone gives back a live offer's nights, at the lodge that offered them", () => {
    const moved = { checkIn: day(12), checkOut: day(15), guests: [stays(12, 15), stays(12, 15)] };
    const offered = { status: "WAITLIST_OFFERED" };
    expect(freed(booking(offered), booking({ ...offered, ...moved }))).toBeNull();
    const shift = { countsLiveOffer: true };
    expect(freed(booking(offered), booking({ ...offered, ...moved }), shift)).toEqual(span(10, 12));
    expect(freed(booking({ status: "WAITLISTED" }), booking({ status: "WAITLISTED", ...moved }), shift)).toBeNull();
    const elsewhere = { ...offered, waitlistOfferedLodgeId: "lodge-2" };
    expect(freed(booking(elsewhere), booking({ ...elsewhere, ...moved }), shift)).toEqual({ ...span(10, 12), lodgeId: "lodge-2" });
  });

  it("an edit that leaves the booking in a status that holds no bed frees only the nights that lost a guest", () => {
    const requested = booking({ status: "PENDING" });
    const converted = { isRequestConverted: true };
    expect(freed(requested, booking({ status: "PAYMENT_PENDING" }), converted)).toBeNull();
    const oneNightLess = booking({ status: "PAYMENT_PENDING", guests: [stays(10, 13), stays(10, 12)] });
    expect(freed(requested, oneNightLess, converted)).toEqual(span(12, 13));
  });

  it("counts the beds of a held booking request and of an admin hold", () => {
    const pending = { status: "PENDING" };
    expect(freed(booking(pending), booking({ ...pending, guests: [stays(10, 13)] }), { isRequestConverted: true })).toEqual(span(10, 13));
    const held = { status: "PAYMENT_PENDING", adminCapacityHoldAt: TODAY };
    expect(freed(booking(held), booking({ ...held, guests: [stays(10, 13)] }))).toEqual(span(10, 13));
  });

  it("a whole-lodge hold frees nothing for a guest removed, and the night for a stay shortened", () => {
    const hold = { wholeLodgeHold: true };
    expect(freed(booking(hold), booking({ ...hold, guests: [stays(10, 13)] }))).toBeNull();
    const shorter = booking({ ...hold, checkOut: day(12), guests: [stays(10, 12), stays(10, 12)] });
    expect(freed(booking(hold), shorter)).toEqual(span(12, 13));
  });

  it("leaves out the nights before the club's today", () => {
    const after = booking({ guests: [stays(10, 13)] });
    expect(freed(booking(), after, { today: day(11) })).toEqual(span(11, 13));
    expect(freed(booking(), after, { today: day(13) })).toBeNull();
  });
});

// ALP-1442: a full lodge is no reason to refuse an edit that asks it for nothing.
describe("ownBedsCoverEdit", () => {
  const kept = { ...booking(), originBookingRequest: null, capacityOverriddenAt: null };
  const covers = (after: Partial<Booking>, { addsGuests = false, before = {} as Partial<typeof kept> } = {}) =>
    ownBedsCoverEdit({ ...kept, ...before }, { ...booking(after) }, { addsGuests });

  it("covers a guest off, a night off and a party left alone", () => {
    expect(covers({ guests: [stays(10, 13)] })).toBe(true);
    expect(covers({ checkOut: day(12), guests: [stays(10, 12), stays(10, 12)] })).toBe(true);
    expect(covers({})).toBe(true);
  });

  it("does not cover a longer stay, a moved one, or one night that needs a bed more", () => {
    expect(covers({ checkOut: day(14), guests: [stays(10, 14), stays(10, 14)] })).toBe(false);
    expect(covers({ checkIn: day(11), checkOut: day(14), guests: [stays(11, 14)] })).toBe(false);
    expect(covers({}, { before: { guests: [stays(10, 13), staysOn(10, 12)] } })).toBe(false);
  });

  it("does not cover somebody new, even in place of a guest who leaves", () => {
    expect(covers({ guests: [stays(10, 13)] }, { addsGuests: true })).toBe(false);
  });

  // A couple may share one bed, so the same head count can need a bed more.
  it("does not cover a member put on a night in another's place", () => {
    const [ana, ben, cal] = ["ana", "ben", "cal"].map((memberId) => ({ memberId }));
    const before = { guests: [{ ...staysOn(10), ...ana }, { ...staysOn(10), ...ben }, { ...staysOn(11), ...cal }] };
    expect(covers({ guests: [{ ...staysOn(10), ...ana }, { ...staysOn(10, 11), ...cal }] }, { before })).toBe(false);
    expect(covers({ guests: [{ ...staysOn(10), ...ana }, { ...staysOn(11), ...cal }] }, { before })).toBe(true);
  });

  it("covers a booking let in over capacity, and never one that keeps no beds", () => {
    const unpaid = { status: "PAYMENT_PENDING" };
    expect(covers({ guests: [stays(10, 13)] }, { before: unpaid })).toBe(false);
    expect(covers({ guests: [stays(10, 13)] }, { before: { ...unpaid, capacityOverriddenAt: TODAY } as never })).toBe(true);
    expect(covers({ guests: [stays(10, 13)] }, { before: { ...unpaid, adminCapacityHoldAt: TODAY } })).toBe(true);
  });

  it("compares a stay under way on the nights its own check looks at", () => {
    expect(covers({ checkIn: day(12), guests: [staysOn(12)] })).toBe(true);
  });
});

describe("readNightsFreedByEdit", () => {
  const read = (after: unknown) =>
    readNightsFreedByEdit(
      { booking: { findUnique: vi.fn(async () => after) } } as never,
      { id: "bk1", ...booking({ status: "PENDING" }) },
      TODAY,
    );

  it("takes from the row whether the booking came from a booking request", async () => {
    const after = booking({ status: "PENDING", guests: [stays(10, 13)] });
    await expect(read({ ...after, originBookingRequest: { id: "req1" } })).resolves.toEqual(span(10, 13));
    await expect(read({ ...after, originBookingRequest: null })).resolves.toBeNull();
  });

  it("answers null for a booking that is no longer there", async () => {
    await expect(read(null)).resolves.toBeNull();
  });
});

describe("startWaitlistPassForFreedNights", () => {
  it("starts one pass for the freed nights", () => {
    h.pass.mockResolvedValue(null);
    startWaitlistPassForFreedNights("bk1", span(10, 13), CLUB_FORMAT_TEST);
    expect(h.pass).toHaveBeenCalledExactlyOnceWith(span(10, 13), CLUB_FORMAT_TEST);
  });

  it("starts none when the edit freed nothing", () => {
    startWaitlistPassForFreedNights("bk1", null, CLUB_FORMAT_TEST);
    startWaitlistPassForFreedNights("bk1", undefined, CLUB_FORMAT_TEST);
    expect(h.pass).not.toHaveBeenCalled();
  });

  it("logs a failed pass and throws nothing", async () => {
    const err = new Error("waitlist down");
    h.pass.mockRejectedValue(err);
    expect(() => startWaitlistPassForFreedNights("bk1", span(10, 13), CLUB_FORMAT_TEST)).not.toThrow();
    await vi.waitFor(() => expect(h.loggerError).toHaveBeenCalledWith({ err, bookingId: "bk1" }, expect.any(String)));
  });
});
