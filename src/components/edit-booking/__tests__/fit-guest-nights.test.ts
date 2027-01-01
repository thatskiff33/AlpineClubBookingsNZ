/**
 * ALP-1311: which nights each guest holds after a booking's dates change in the
 * editor's "Multiple date ranges" grid. Fixed September 2026 lodge nights,
 * after the 2026-07-01 freeze.
 */
import { describe, expect, it } from "vitest";
import { fitPartyNights } from "@/components/edit-booking/fit-guest-nights";

const night = (day: number) => `2026-09-${String(day).padStart(2, "0")}`;
const stay = (from: number, to: number) => ({ checkIn: night(from), checkOut: night(to) });
/** The party's nights, as days of September, on a 1–4 September stay moved to `from`–`to`. */
const fit = (party: number[][], from: number, to: number) =>
  fitPartyNights(
    party.map((days) => days.map(night)),
    stay(1, 4),
    stay(from, to),
  ).map((nights) => nights.map((key) => Number(key.slice(-2))));

describe("fitPartyNights", () => {
  it("changes nothing while the dates are the ones the nights were chosen for", () => {
    // Nobody stays the last night: switched off in the grid, so it stays off.
    expect(fit([[1], [2]], 1, 4)).toEqual([[1], [2]]);
  });

  it("drops nights outside a shorter stay", () => {
    expect(fit([[1, 3], [1, 2, 3]], 1, 3)).toEqual([[1], [1, 2]]);
  });

  it("does not extend the stay of someone who left early", () => {
    expect(fit([[1, 2], [1, 2, 3]], 1, 6)).toEqual([[1, 2], [1, 2, 3, 4, 5]]);
  });

  it("extends everyone on the last night, even with an interior gap", () => {
    expect(fit([[1, 2, 3], [1, 3], [1]], 1, 5)).toEqual([[1, 2, 3, 4], [1, 3, 4], [1]]);
  });

  it("extends everyone on the first night, not late arrivals", () => {
    expect(fitPartyNights([[2, 3, 4], [2, 4], [3, 4]].map((row) => row.map(night)), stay(2, 5), stay(1, 5)))
      .toEqual([[1, 2, 3, 4], [1, 2, 4], [3, 4]].map((row) => row.map(night)));
  });

  it("gives every new night to a guest the new dates leave with none", () => {
    expect(fit([[1], [1, 2, 3]], 2, 5)).toEqual([[2, 3, 4], [2, 3, 4]]);
  });

  it("has whoever arrived first arrive on a new check-in that falls in their gap", () => {
    expect(fit([[1, 3]], 2, 4)).toEqual([[2, 3]]);
  });

  it("has whoever left last stay up to a new check-out that falls in their gap", () => {
    expect(fit([[1, 3]], 1, 3)).toEqual([[1, 2]]);
  });

  it("has only the guests there last stay on, when nobody stayed every night", () => {
    expect(fit([[1, 2], [1, 3]], 1, 6)).toEqual([[1, 2], [1, 3, 4, 5]]);
  });

  it("gives a new night to no one when nobody held the last night, not to whoever left early", () => {
    // Alex held the 3rd and has been taken off the booking; Kim left after the 1st.
    expect(fit([[1]], 1, 5)).toEqual([[1]]);
    expect(fit([[1], [1, 2]], 1, 5)).toEqual([[1], [1, 2]]);
  });

  it("gives an earlier night to no one when nobody held the first night", () => {
    expect(fitPartyNights([[night(4)], [night(3), night(4)]], stay(2, 5), stay(1, 5)))
      .toEqual([[night(4)], [night(3), night(4)]]);
  });

  it("leaves a last night switched off when only the check-in changes", () => {
    expect(fit([[1, 2], [2]], 2, 4)).toEqual([[2], [2]]);
  });
});
