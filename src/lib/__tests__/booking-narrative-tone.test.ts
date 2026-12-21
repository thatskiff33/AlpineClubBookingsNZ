import { describe, expect, it } from "vitest";

import { bookingNarrativeTone } from "@/lib/booking-narrative-tone";
import { EXPECTED_NARRATIVE_TONE, NARRATIVE_STATES } from "@/lib/__tests__/support/expected-narrative-tones";

/**
 * The one state -> tone map the booking page's banner and the public pay
 * link's card share (`INV-SSOT-001`, `INV-PAY-177`; ALP-1040). Each surface's
 * own test (`booking-status-banners-tone.test.tsx`, `pay-link-tone.test.tsx`)
 * holds what it draws to the same pin, so one changed tone is red in all three.
 */
describe("the booking narrative's tone for each state", () => {
  it.each(Object.entries(EXPECTED_NARRATIVE_TONE))("%s reads %s", (state, tone) => {
    expect(bookingNarrativeTone(state)).toBe(tone);
  });

  // #4069 stage 2: no state the cash cover could not prove looks like "the money is in".
  it("only a paid booking is green", () => {
    expect(NARRATIVE_STATES.filter((state) => bookingNarrativeTone(state) === "success")).toEqual(["paid"]);
  });

  it("only a declined request is red: a cancellation is not a refusal", () => {
    expect(NARRATIVE_STATES.filter((state) => bookingNarrativeTone(state) === "danger")).toEqual(["declined"]);
  });

  // The pay link reads its state off the wire, so it can meet one this build does not know.
  it("a state this build does not know is shown as `unknown` is, and an inherited property name is not a state", () => {
    expect(bookingNarrativeTone("a_state_from_a_newer_server")).toBe(EXPECTED_NARRATIVE_TONE.unknown);
    expect(bookingNarrativeTone("toString")).toBe(EXPECTED_NARRATIVE_TONE.unknown);
  });
});
