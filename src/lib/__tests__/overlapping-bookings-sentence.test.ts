import { describe, expect, it } from "vitest";
import { overlappingBookingsSentence } from "@/lib/overlapping-bookings-sentence";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const booking = (memberName: string, checkIn = "2026-07-01", checkOut = "2026-07-03") => ({
  memberName,
  checkIn,
  checkOut,
});

describe("overlappingBookingsSentence (ALP-1143)", () => {
  it("says nothing when no booking overlaps", () => {
    expect(overlappingBookingsSentence([], CLUB_FORMAT_TEST)).toBeNull();
    expect(overlappingBookingsSentence(undefined, CLUB_FORMAT_TEST)).toBeNull();
  });

  it("names one booking and its nights", () => {
    expect(overlappingBookingsSentence([booking("Jane Doe")], CLUB_FORMAT_TEST)).toBe(
      "1 existing booking overlaps these nights and was NOT cancelled: Jane Doe (1 Jul 2026 to 3 Jul 2026). Sort it out with the people involved.",
    );
  });

  it("names every booking when there are a few", () => {
    expect(
      overlappingBookingsSentence(
        [booking("Jane Doe"), booking("Hill School", "2026-07-02", "2026-07-05"), booking("Sam Roe")],
        CLUB_FORMAT_TEST,
      ),
    ).toBe(
      "3 existing bookings overlap these nights and were NOT cancelled: Jane Doe (1 Jul 2026 to 3 Jul 2026), Hill School (2 Jul 2026 to 5 Jul 2026) and Sam Roe (1 Jul 2026 to 3 Jul 2026). Sort them out with the people involved.",
    );
  });

  it("counts them all but names five, and says where the rest are", () => {
    const sentence = overlappingBookingsSentence(
      ["A", "B", "C", "D", "E", "F", "G"].map((name) => booking(`${name} Member`)),
      CLUB_FORMAT_TEST,
    );
    expect(sentence).toContain("7 existing bookings overlap");
    expect(sentence).toContain("E Member (1 Jul 2026 to 3 Jul 2026) and 2 more, listed on the booking.");
    expect(sentence).not.toContain("F Member");
  });

  it("says so when the check failed, rather than implying nothing overlaps", () => {
    expect(overlappingBookingsSentence(null, CLUB_FORMAT_TEST)).toBe(
      "Existing bookings on these nights could not be checked. Open the booking to see any that overlap.",
    );
  });

  it("shows a date it cannot read as it was sent, rather than failing", () => {
    expect(overlappingBookingsSentence([booking("Jane Doe", "soon")], CLUB_FORMAT_TEST)).toContain(
      "Jane Doe (soon to 3 Jul 2026)",
    );
  });
});
