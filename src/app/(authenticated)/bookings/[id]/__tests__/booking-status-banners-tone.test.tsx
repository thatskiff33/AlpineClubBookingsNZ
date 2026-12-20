import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import type { BookingNarrativeState } from "@/lib/booking-narrative";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { EXPECTED_NARRATIVE_TONE } from "@/lib/__tests__/support/expected-narrative-tones";
import { BookingStatusBanners } from "../_components/booking-status-banners";

/**
 * The booking page's banner draws every narrative state it shows in the tone
 * the shared map gives it (`booking-narrative-tone.ts`; `INV-SSOT-001`,
 * `INV-PAY-177`), the tone the public pay link's card draws it in
 * (`pay-link-tone.test.tsx`). Who is shown which banner is
 * `booking-status-banners-cash-cover.test.tsx`'s.
 */
const club = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);

/** The states whose banner the owner is shown; the rest have their own UI below the banners. */
const OWNER_BANNER_STATES = [
  "paid",
  "balance_owing",
  "payment_unconfirmed",
  "organiser_pays",
  "bumped",
  "cancelled_pre_payment",
  "cancelled_post_payment",
  "declined",
] as const satisfies readonly BookingNarrativeState[];

function bannerTone(state: BookingNarrativeState, canSeeOwnerCredit = true) {
  const html = renderToStaticMarkup(
    <BookingStatusBanners
      booking={{ status: "CONFIRMED", creditElectionCents: null } as never}
      club={club}
      money={bindClubFormat(CLUB_FORMAT_TEST)}
      viewer={{ isBookingOwner: canSeeOwnerCredit, nonOwnerAdminViewer: false, isLinkedGuestViewer: !canSeeOwnerCredit, canSeeOwnerCredit } as never}
      access={{ isDeleted: false } as never}
      party={{} as never}
      payment={{ showCompletePaymentCard: false } as never}
      history={{
        bookingNarrative: { state, headline: "Headline", message: "Message", nextStep: "Next step" },
        narrativeStatus: "CONFIRMED",
        moneyReconciliation: { visibility: "WITHHELD" },
      } as never}
      messages={{} as never}
    />,
  );
  const drawn = /<div data-tone="(\w+)" class="([^"]*)"/.exec(html);
  return { tone: drawn?.[1], className: drawn?.[2] ?? "", html };
}

describe("the booking page banner's tone for each narrative state (ALP-1040)", () => {
  it.each(OWNER_BANNER_STATES)("draws %s in the shared map's tone", (state) => {
    const tone = EXPECTED_NARRATIVE_TONE[state];
    const banner = bannerTone(state);
    expect(banner.tone).toBe(tone);
    for (const utility of [`border-${tone}-6`, `bg-${tone}-3`, `text-${tone}-11`]) {
      expect(banner.className).toContain(utility);
    }
  });

  // A linked guest's "Booking confirmed" is not the state's own wording, so it
  // does not take the state's tone: an amber banner would hint at the owner's balance.
  it("a linked guest's 'Booking confirmed' is calm whatever the owner's banner would be", () => {
    expect(bannerTone("balance_owing").tone).toBe("warning");
    const guest = bannerTone("balance_owing", false);
    expect(guest.html).toContain("This stay is confirmed.");
    expect(guest.tone).toBe("info");
    expect(guest.className).toContain("text-info-11");
  });
});
