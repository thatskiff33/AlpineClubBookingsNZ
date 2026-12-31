import { describe, expect, it } from "vitest";
import { adminNewBookingTemplate } from "@/lib/email-templates/admin-booking";
import { automaticReviewReason, reviewReasonLabel } from "@/lib/review-reason-label";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

describe("who a stored review reason is said to be from", () => {
  it("never calls the site's own words the member's", () => {
    expect(reviewReasonLabel(automaticReviewReason("a guest was removed."), "Your reason")).toBe("Reason recorded");
    expect(reviewReasonLabel("Their aunt has the next room.", "Your reason")).toBe("Your reason");
  });

  it.each([[automaticReviewReason("a guest was removed."), "Reason recorded"], ["Their aunt is there.", "Member reason"]])("labels %j in the new-booking email as %s", (memberJustification, label) => {
    const html = adminNewBookingTemplate({ memberName: "A", checkIn: new Date("2026-09-04"), checkOut: new Date("2026-09-06"), guestCount: 1, totalCents: 0, status: "AWAITING_REVIEW", memberJustification }, CLUB_FORMAT_TEST);
    expect(html).toContain(label);
    expect(html.includes("Member reason")).toBe(label === "Member reason");
  });
});
