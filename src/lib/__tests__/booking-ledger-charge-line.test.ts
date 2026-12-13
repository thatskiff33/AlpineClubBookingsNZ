/**
 * The one shape of a guest-night line, a promotion line and their reversal
 * (#3582, #3611; design `docs/design/booking-ledger.md` §5.1), and the reader
 * that is the night builder's inverse (`INV-SSOT-002`). The planners that call
 * these are tested in their own suites; this pins the builders' own output, the
 * part every planner shares.
 */
import { describe, expect, it } from "vitest";

import {
  chargeLineReversal,
  guestNightPosting,
  isSingleNightLine,
  morningAfter,
  promotionPosting,
  type ReversibleChargeLine,
} from "@/lib/booking-ledger-charge-line";

const D = (day: string) => new Date(`2026-08-${day}T00:00:00.000Z`);
const ANCHOR = { bookingId: "booking-1", lodgeId: "lodge-1", anchorKind: "CONFIRMATION", anchorId: "booking-1" } as const;
const NIGHT = {
  bookingGuestId: "guest-1",
  name: "Ann Member",
  rateMembershipTypeId: "type-1",
  ageTier: "ADULT",
  stayDate: D("01"),
  priceCents: 6500,
  postingKey: "night:guest-1:2026-08-01",
} as const;

describe("guestNightPosting", () => {
  it("is one guest's one night, charged at its price, half-open to the morning after", () => {
    expect(guestNightPosting(ANCHOR, NIGHT)).toEqual({
      ...ANCHOR,
      side: "CHARGE",
      kind: "GUEST_NIGHT",
      sign: 1,
      quantity: 1,
      unitCents: 6500,
      bookingGuestId: "guest-1",
      nightStart: D("01"),
      nightEndExclusive: D("02"),
      rateMembershipTypeId: "type-1",
      ageTier: "ADULT",
      guestNames: ["Ann Member"],
      narration: "Ann Member — one night",
      postingKey: "night:guest-1:2026-08-01",
    });
  });

  it("names no guest, and reads \"Guest\", when the name is blank", () => {
    const line = guestNightPosting(ANCHOR, { ...NIGHT, name: "" });
    expect(line.guestNames).toEqual([]);
    expect(line.narration).toBe("Guest — one night");
  });

  it("steps a month's last night into the next month", () => {
    expect(morningAfter(D("31"))).toEqual(new Date("2026-09-01T00:00:00.000Z"));
  });
});

describe("promotionPosting", () => {
  it("posts no line for no promotion", () => {
    expect(promotionPosting(ANCHOR, 0, "promo:booking-1")).toBeNull();
  });

  it("posts a discount as a negative line for its size", () => {
    expect(promotionPosting(ANCHOR, -2000, "promo:booking-1")).toEqual({
      ...ANCHOR,
      side: "CHARGE",
      kind: "PROMOTION",
      sign: -1,
      quantity: 1,
      unitCents: 2000,
      narration: "Promotion applied",
      postingKey: "promo:booking-1",
    });
    expect(promotionPosting(ANCHOR, -1, "promo:booking-1")).toMatchObject({ sign: -1, unitCents: 1, narration: "Promotion applied" });
  });

  it("posts a raise as a positive line for its size", () => {
    expect(promotionPosting(ANCHOR, 1500, "promo:booking-1")).toEqual({
      ...ANCHOR,
      side: "CHARGE",
      kind: "PROMOTION",
      sign: 1,
      quantity: 1,
      unitCents: 1500,
      narration: "Promotion, price raised",
      postingKey: "promo:booking-1",
    });
  });
});

describe("chargeLineReversal", () => {
  const REVERSING = { bookingId: "booking-1", lodgeId: "lodge-1", anchorKind: "MODIFICATION", anchorId: "mod-1" } as const;
  const night: ReversibleChargeLine = {
    id: "line-1",
    kind: "GUEST_NIGHT",
    sign: 1,
    quantity: 1,
    unitCents: 6500,
    bookingGuestId: "guest-1",
    nightStart: D("01"),
    nightEndExclusive: D("02"),
    rateMembershipTypeId: "type-1",
    ageTier: "ADULT",
    guestNames: ["Ann Member"],
    narration: "Ann Member — one night",
    reversesLineId: null,
  };

  it("takes a night back: the opposite sign, everything else copied from the line, keyed by the caller", () => {
    expect(chargeLineReversal(REVERSING, night, "reversal:line-1")).toEqual({
      ...REVERSING,
      side: "CHARGE",
      kind: "GUEST_NIGHT",
      sign: -1,
      quantity: 1,
      unitCents: 6500,
      bookingGuestId: "guest-1",
      nightStart: D("01"),
      nightEndExclusive: D("02"),
      rateMembershipTypeId: "type-1",
      ageTier: "ADULT",
      guestNames: ["Ann Member"],
      narration: "Reversed: Ann Member — one night",
      reversesLineId: "line-1",
      postingKey: "reversal:line-1",
    });
  });

  it("takes a discount back as a positive line", () => {
    const discount: ReversibleChargeLine = {
      ...night,
      id: "line-2",
      kind: "PROMOTION",
      sign: -1,
      unitCents: 2000,
      bookingGuestId: null,
      nightStart: null,
      nightEndExclusive: null,
      rateMembershipTypeId: null,
      ageTier: null,
      guestNames: [],
      narration: "Promotion applied",
    };
    expect(chargeLineReversal(REVERSING, discount, "reversal:line-2")).toMatchObject({
      kind: "PROMOTION",
      sign: 1,
      unitCents: 2000,
      narration: "Reversed: Promotion applied",
      reversesLineId: "line-2",
    });
  });
});

describe("isSingleNightLine", () => {
  const line = guestNightPosting(ANCHOR, NIGHT) as Parameters<typeof isSingleNightLine>[0];

  it("reads a line guestNightPosting wrote as one guest's one night", () => {
    expect(isSingleNightLine(line)).toBe(true);
  });

  it("reads anything else as not one, whichever single part differs", () => {
    for (const differs of [
      { kind: "PROMOTION" },
      { sign: -1 },
      { quantity: 2 },
      { bookingGuestId: null },
      { nightStart: null },
      { nightEndExclusive: null },
      // Two nights on one line: the end is not the morning after the start.
      { nightEndExclusive: D("03") },
    ]) {
      expect(isSingleNightLine({ ...line, ...differs }), JSON.stringify(differs)).toBe(false);
    }
  });
});
