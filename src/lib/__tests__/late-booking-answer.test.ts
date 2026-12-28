import { describe, expect, it } from "vitest";
import { partyInWords } from "@/lib/late-booking-answer";

const party = (...names: string[]) => names.map((firstName) => ({ firstName, lastName: "Member" }));

/** ALP-1163: a late answer names the party it is about. A long one is cut, and never to "1 others". */
describe("partyInWords", () => {
  it.each([
    [party("Alex"), "Alex Member"],
    [party("Alex", "Bo"), "Alex Member and Bo Member"],
    [party("Alex", "Bo", "Cy"), "Alex Member, Bo Member and Cy Member"],
    [party("Alex", "Bo", "Cy", "Di"), "Alex Member, Bo Member and 2 others"],
    [party("Alex", "Bo", "Cy", "Di", "Ed", "Flo"), "Alex Member, Bo Member and 4 others"],
  ])("says who was on it", (guests, words) => {
    expect(partyInWords(guests)).toBe(words);
  });
});
