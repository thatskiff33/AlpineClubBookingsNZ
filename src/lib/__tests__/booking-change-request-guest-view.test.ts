import { describe, expect, it } from "vitest";

import {
  CHANGE_REQUEST_UNNAMED_SUMMARY,
  linkedGuestChangeRequestSummary,
} from "@/lib/booking-change-request-guest-view";
import { buildChangeRequestSummary, withOfficerEnteredGuests } from "@/lib/booking-change-request-guests";
import { withPromoChange } from "@/lib/booking-change-request-promo";

const guest = (firstName: string) => ({
  firstName,
  lastName: "Example",
  ageTier: "ADULT" as const,
  isMember: false,
  stayStart: "2026-06-10",
  stayEnd: "2026-06-12",
});

const officer = { officerMemberId: "officer-1", enteredAt: new Date("2026-06-20T00:00:00.000Z") };

describe("a change request's summary for a member who is only a guest (ALP-1275)", () => {
  it("uses the owner's own words when the request names nobody", () => {
    const asked = {
      checkIn: "2026-06-10",
      checkOut: "2026-06-12",
      guestStayRanges: [{ guestId: "g1" }, { guestId: "g2" }],
      requestedEffectiveDate: "2026-06-11",
    };
    expect(linkedGuestChangeRequestSummary({ requested: { ...asked, addGuests: [], removeGuests: [] } })).toBe(
      buildChangeRequestSummary({ ...asked, removedGuests: [] }),
    );
  });

  it("counts the guests to add and remove", () => {
    expect(
      linkedGuestChangeRequestSummary({
        requested: {
          addGuests: [guest("Ari"), guest("Bo")],
          removeGuests: [{ id: "g3", firstName: "Cy", lastName: "Example" }],
          summary: "add Ari Example, Bo Example; remove Cy Example",
        },
      }),
    ).toBe("add 2 guests; remove 1 guest");
  });

  it("counts guests an officer entered, and not the parts that only repeat the booking", () => {
    const repeated = { checkOut: "2026-06-12", removeGuests: [{ id: "g3" }], guestStayRanges: [{ guestId: "g1" }] };
    const stored = withOfficerEnteredGuests({ requested: { ...repeated, summary: "x" } }, [guest("Ari")], officer);
    expect(linkedGuestChangeRequestSummary(stored)).toBe("add 1 guest");
  });

  it("says a promo code was asked for, not which", () => {
    const stored = withPromoChange(
      { requested: { checkOut: "2026-06-12" } },
      { promoCode: "WINTER" },
      { ...officer, enteredOn: "approval" },
      [],
    );
    expect(linkedGuestChangeRequestSummary(stored)).toBe("check-out to 2026-06-12; apply a promo code");
  });

  it("reads a policy exception's stored change", () => {
    expect(
      linkedGuestChangeRequestSummary({
        source: "POLICY_EXCEPTION",
        requested: { summary: "check-in to 2026-07-10; remove 2 guest(s)" },
        delta: { checkIn: "2026-07-10", checkOut: null, addGuests: [], removeGuestIds: ["g1", "g2"] },
      }),
    ).toBe("check-in to 2026-07-10; remove 2 guests");
  });

  it("counts a guest to remove once", () => {
    expect(linkedGuestChangeRequestSummary({ delta: { removeGuestIds: ["g1", "g1"] } })).toBe("remove 1 guest");
  });

  it("leaves out a part it cannot read and says the others", () => {
    expect(
      linkedGuestChangeRequestSummary({
        requested: { checkIn: "", checkOut: "2026-06-12", addGuests: [guest("Ari")], guestStayRanges: "all" },
      }),
    ).toBe("check-out to 2026-06-12; add 1 guest");
  });

  it.each([
    ["names no change", { requested: { summary: "Stored words", addGuests: [], removeGuests: [] } }],
    ["cannot be read", { requested: { summary: "Stored words", checkOut: "when Ari Example can" } }],
    ["is not an object", null],
  ])("never falls back to the stored words when the request %s", (_label, stored) => {
    expect(linkedGuestChangeRequestSummary(stored)).toBe(CHANGE_REQUEST_UNNAMED_SUMMARY);
  });
});
