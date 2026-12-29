/** ALP-1269: what members and officers read once nights of a waitlisted stay have passed. */
import { describe, expect, it } from "vitest";

import {
  describeNightsLeft,
  priceIncludesPastNights,
} from "@/app/(admin)/admin/booking-desk/waitlist/waiting-wording";
import { parseDateOnly } from "@/lib/date-only";
import { parseCalendarDate } from "@/lib/club-time";
import { waitlistNightsPassedNote, waitlistStayRange } from "@/lib/waitlist-nights-passed-wording";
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
    ["2026-09-01", "2026-09-02", "2026-09-04", "You asked for 1 to 4 September. The night of 1 September has passed, so this offer is for the 2 nights left."],
    ["2026-09-01", "2026-09-03", "2026-09-04", "You asked for 1 to 4 September. The nights of 1 and 2 September have passed, so this offer is for the 1 night left."],
    ["2026-08-30", "2026-09-02", "2026-09-04", "You asked for 30 August to 4 September. The nights of 30 August to 1 September have passed, so this offer is for the 2 nights left."],
  ])("asked from %s, now %s to %s", (requested, checkIn, checkOut, expected) => {
    expect(note(requested, checkIn, checkOut)).toBe(expected);
  });

  it("says nothing while the whole stay is still to come", () => {
    expect(note(null, "2026-09-01", "2026-09-04")).toBeNull();
    expect(note("2026-09-01", "2026-09-01", "2026-09-04")).toBeNull();
  });

  it("names both months when the stay crosses one", () => {
    expect(waitlistStayRange(parseDateOnly("2026-08-30"), parseDateOnly("2026-09-02"), CLUB_FORMAT_TEST)).toBe("30 August to 2 September");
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
      note: "1 night has passed. An offer covers only the nights left.",
    });
    expect(priceIncludesPastNights(passed)).toBe(true);
  });

  it("does not say so of an offer, which was repriced when it was made", () => {
    const offered = { ...waiting, checkIn: "2026-09-03", firstNightLeft: "2026-09-03", requestedCheckIn: "2026-09-01" };
    expect(describeNightsLeft(offered, CLUB_FORMAT_TEST)?.note).toBe("2 nights have passed. An offer covers only the nights left.");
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
