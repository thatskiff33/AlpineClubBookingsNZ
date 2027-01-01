import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));

import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { DisplayedWaitlistPosition } from "@/lib/waitlist-queue";
import { BookingPaymentCards } from "../_components/booking-payment-cards";
import type { BookingDetailWaitlistPlace } from "../_lib/booking-detail-waitlist-position";

/**
 * #5402: the waitlist card shows the position the page read from the live
 * queue on this request, never the number stored on the booking when it
 * joined (which is null for every new entry and wrong once anyone ahead left).
 */
function render(
  position: number | null,
  storedPosition: number | null,
  pausedReason: DisplayedWaitlistPosition["pausedReason"] = null,
  nonOwnerAdminViewer = false,
  offerBlock: BookingDetailWaitlistPlace["offerBlock"] = null,
) {
  return renderToStaticMarkup(
    <BookingPaymentCards
      booking={{ id: "booking-1", status: "WAITLISTED", finalPriceCents: 10_000, waitlistPosition: storedPosition, payment: null } as never}
      waitlistPlace={{ position, pausedReason, offerBlock }}
      club={{} as never}
      money={bindClubFormat(CLUB_FORMAT_TEST)}
      viewer={{ canManageBooking: true, isBookingOwner: !nonOwnerAdminViewer, nonOwnerAdminViewer, canSeeAdminTools: false, canEditFinance: false } as never}
      access={{ isDeleted: false, isDraft: false, isWaitlisted: true, isWaitlistOffered: false } as never}
      party={{ hasProvisionalChildren: false, provisionalChildGuestCount: 0 } as never}
      payment={{ internetBankingPayment: null } as never}
      messages={{} as never}
    />,
  );
}

describe("member booking page waitlist position (#5402)", () => {
  it("shows the position it was passed, not the stored one", () => {
    const html = render(1, 3);
    expect(html).toContain("On the Waitlist");
    expect(html).toContain("Position: #1<");
    expect(html).not.toContain("Offers are paused");
    expect(html).not.toContain("#3");
  });

  it("explains open alternatives without a number or a full pause", () => {
    const html = render(null, 2, "alternates_only");
    expect(html).toContain("You may still get offers at other open lodges you chose");
    expect(render(null, 2, "alternates_only", true)).toContain("The member may still get offers");
    expect(html).not.toContain("Position:");
    expect(html).not.toContain("Offers are paused");
  });

  it.each(["silenced", "lodge_deactivated"] as const)(
    "shows no number, and says offers are paused, when the entry is %s",
    (pausedReason) => {
      const html = render(null, 2, pausedReason);
      expect(html).toContain("On the Waitlist");
      expect(html).not.toContain("Position:");
      expect(html).toContain("Offers are paused");
      expect(html).not.toContain("email you");
    },
  );

  it("shows the ordinary text with no number when no reason is passed, even with a stored one (ALP-1211)", () => {
    const html = render(null, 2);
    expect(html).toContain("On the Waitlist");
    expect(html).not.toContain("Position:");
    expect(html).not.toContain("Offers are paused");
    expect(html).toContain("email you when a spot opens up");
  });

  it("names the blocked lodge, keeps the number, and still promises an email while another lodge is open (ALP-1327)", () => {
    const html = render(1, null, null, false, { reasons: ["Lodge B: too short."], otherLodgeOpen: true });
    expect(html).toContain("Position: #1<");
    expect(html).toContain("Lodge B: too short.");
    expect(html).toContain("Any other lodge you are waiting for may still offer you a place.");
    expect(html).toContain("You keep your place in the queue. To change your dates or your party, ask a booking officer.");
    expect(html).toContain("email you when a spot opens up");
  });

  it("promises no email when every lodge is blocked (ALP-1327)", () => {
    const block = { reasons: ["Lodge A: too short."], otherLodgeOpen: false };
    const html = render(1, null, null, false, block);
    expect(html).not.toContain("still be offered another lodge");
    expect(html).not.toContain("email you");
    const officer = render(1, null, null, true, block);
    expect(officer).toContain("The member keeps their place in the queue.");
    expect(officer).not.toContain("email the member");
  });

  it("holds out no other lodge the notes or a pause rule out (ALP-1327)", () => {
    const closed = render(null, null, "alternates_only", false, { reasons: ["Lodge B: too short."], otherLodgeOpen: false });
    expect(closed).toContain("This lodge is closed. When it reopens, the original join time still counts.");
    expect(closed).not.toContain("may still get offers");
    const silenced = render(null, null, "silenced", false, { reasons: ["Lodge B: too short."], otherLodgeOpen: true });
    expect(silenced).toContain("Offers are paused");
    expect(silenced).not.toContain("may still offer");
  });
});
