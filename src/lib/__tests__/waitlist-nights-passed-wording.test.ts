/** ALP-1269: what members and officers read once nights of a waitlisted stay have passed. */
import { describe, expect, it } from "vitest";

import {
  describeNightsLeft,
  priceIncludesPastNights,
} from "@/app/(admin)/admin/booking-desk/waitlist/waiting-wording";
import { parseDateOnly } from "@/lib/date-only";
import { parseCalendarDate } from "@/lib/club-time";
import { waitlistApprovedStayNote, waitlistNightsPassedNote, waitlistReviewNote, waitlistStayRange } from "@/lib/waitlist-nights-passed-wording";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const note = (requested: string | null, checkIn: string, checkOut: string) =>
  waitlistNightsPassedNote(
    {
      requestedCheckIn: requested ? parseDateOnly(requested) : null,
      checkIn: parseDateOnly(checkIn),
      checkOut: parseDateOnly(checkOut),
    },
    CLUB_FORMAT_TEST,
  );

describe("the member's note", () => {
  it.each([
    ["2026-09-01", "2026-09-02", "2026-09-04", "You asked for 1 to 4 September. The night of 1 September has passed, so this offer is for the nights left."],
    ["2026-09-01", "2026-09-03", "2026-09-04", "You asked for 1 to 4 September. The nights of 1 and 2 September have passed, so this offer is for the night left."],
    ["2026-08-30", "2026-09-02", "2026-09-04", "You asked for 30 August to 4 September. The nights of 30 August to 1 September have passed, so this offer is for the nights left."],
  ])("asked from %s, now %s to %s", (requested, checkIn, checkOut, expected) => {
    expect(note(requested, checkIn, checkOut)).toBe(expected);
  });

  it("says nothing while the whole stay is still to come", () => {
    expect(note(null, "2026-09-01", "2026-09-04")).toBeNull();
    expect(note("2026-09-01", "2026-09-01", "2026-09-04")).toBeNull();
  });

  it("counts no nights: the 1st, 2nd and 4th asked for leave two on the 2nd, not the three to the 5th", () => {
    const said = note("2026-09-01", "2026-09-02", "2026-09-05");
    expect(said).toBe("You asked for 1 to 5 September. The night of 1 September has passed, so this offer is for the nights left.");
  });

  it("names both months when the stay crosses one", () => {
    expect(waitlistStayRange(parseDateOnly("2026-08-30"), parseDateOnly("2026-09-02"), CLUB_FORMAT_TEST)).toBe("30 August to 2 September");
  });
});

describe("the club's approval", () => {
  it.each([
    [true, 5000, "The club must approve this booking before you can pay."],
    [true, 0, "The club must approve this booking before it is confirmed."],
    [false, 5000, null],
    [undefined, 0, null],
  ])("waits: %s, %s cents", (reviewBeforePayment, priceCents, expected) => {
    expect(waitlistReviewNote({ reviewBeforePayment, priceCents })).toBe(expected);
  });
});

describe("what an approval took off", () => {
  const approved = (before: string, checkIn: string, today: string, removedGuestCount = 0) => waitlistApprovedStayNote({
    requestedCheckIn: parseDateOnly(before), checkIn: parseDateOnly(checkIn), checkOut: parseDateOnly("2026-09-04"),
    today: parseCalendarDate(today)!, priceCents: 10000, removedGuestCount,
  }, CLUB_FORMAT_TEST);
  const NOW = "The night of 1 September has passed, so your booking is now for 2 to 4 September, for $100.00.";

  it("says which nights passed, and the nights and price now", () => {
    expect(approved("2026-09-01", "2026-09-02", "2026-09-02")).toBe(NOW);
    expect(approved("2026-09-01", "2026-09-02", "2026-09-02", 1)).toBe(`${NOW} 1 guest whose nights have passed is no longer on this booking.`);
  });

  it("does not say tonight has passed when the party has a gap", () => {
    expect(approved("2026-09-01", "2026-09-03", "2026-09-02")).toBe("Your booking now starts on 3 September. It is for 3 to 4 September, for $100.00.");
  });

  it("says nothing when nothing came off", () => {
    expect(approved("2026-09-01", "2026-09-01", "2026-09-01")).toBeNull();
  });
});

describe("the officers' list", () => {
  const waiting = { checkIn: "2026-09-01", checkOut: "2026-09-04", firstNightLeft: "2026-09-01", requestedCheckIn: null };

  it("shows plain dates until a night passes", () => {
    expect(describeNightsLeft(waiting, CLUB_FORMAT_TEST)).toBeNull();
    expect(priceIncludesPastNights(waiting)).toBe(false);
  });

  it("does not count tonight as passed when nobody stays tonight", () => {
    const today = parseCalendarDate("2026-09-02")!;
    const gap = { ...waiting, firstNightLeft: "2026-09-03", requestedCheckIn: waiting.checkIn };
    expect(describeNightsLeft(gap, CLUB_FORMAT_TEST, today)?.note).toBe("The nights left start on 3 September. An offer covers only the nights left.");
    expect(waitlistNightsPassedNote({ today, requestedCheckIn: parseDateOnly(waiting.checkIn), checkIn: parseDateOnly(gap.firstNightLeft), checkOut: parseDateOnly(gap.checkOut) }, CLUB_FORMAT_TEST))
      .toBe("You asked for 1 to 4 September. This offer now starts on 3 September.");
  });

  it("shows the nights left, and that a waiting entry's price still includes the night that passed", () => {
    const passed = { ...waiting, firstNightLeft: "2026-09-02", requestedCheckIn: "2026-09-01" };
    expect(describeNightsLeft(passed, CLUB_FORMAT_TEST)).toEqual({
      nightsLeft: "2 to 4 September",
      askedFor: "1 to 4 September",
      note: "The night of 1 September has passed. An offer covers only the nights left.",
    });
    expect(priceIncludesPastNights(passed)).toBe(true);
  });

  it("does not say so of an offer, which was repriced when it was made", () => {
    const offered = { ...waiting, checkIn: "2026-09-03", firstNightLeft: "2026-09-03", requestedCheckIn: "2026-09-01" };
    expect(describeNightsLeft(offered, CLUB_FORMAT_TEST)?.note).toBe("The nights of 1 and 2 September have passed. An offer covers only the nights left.");
    expect(priceIncludesPastNights(offered)).toBe(false);
  });

  it("says so again when a night passes after a lapsed offer had already shortened the entry", () => {
    const lapsed = { ...waiting, checkIn: "2026-09-02", firstNightLeft: "2026-09-03", requestedCheckIn: "2026-09-01" };
    expect(describeNightsLeft(lapsed, CLUB_FORMAT_TEST)).toMatchObject({ nightsLeft: "3 to 4 September", askedFor: "1 to 4 September" });
    expect(priceIncludesPastNights(lapsed)).toBe(true);
  });

  it("says a finished stay will not be offered", () => {
    expect(describeNightsLeft({ ...waiting, firstNightLeft: null }, CLUB_FORMAT_TEST)).toMatchObject({
      nightsLeft: null, note: "Every night of this stay has passed. It will not be offered.",
    });
  });
});
