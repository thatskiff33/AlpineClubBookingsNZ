// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));
vi.mock("../_components/internet-banking-payment-card", () => ({ InternetBankingPaymentCard: () => null }));

import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { render } from "@/lib/__tests__/support/club-time-render";
import { BookingPaymentCards } from "../_components/booking-payment-cards";

/**
 * `INV-HOST-058`: the member edits the booking on this same page, which re-renders it
 * without a reload. A question asked about the old party, dates or price must go with
 * them, or a member who did as they were told stays stuck on it.
 */
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const QUESTION = {
  error: "A child stays with no adult.",
  code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
  adultSupervision: { nights: ["2026-09-05"], children: [{ name: "Kid Example", nights: ["2026-09-05"] }] },
};
const guest = (id: string, nights: string[]) => ({ id, firstName: id, lastName: "Example", ageTier: "ADULT", consentStatus: null, nights: nights.map((night) => ({ stayDate: day(night) })) });
const base = {
  id: "bk-1", memberId: "owner-1", status: "DRAFT", payment: null, checkIn: day("2026-09-04"), checkOut: day("2026-09-06"), finalPriceCents: 0, draftExpiresAt: null,
  guests: [guest("Ada", ["2026-09-04"]), guest("Kid", ["2026-09-04", "2026-09-05"])],
};
const EDITS: Array<[string, object]> = [
  ["an adult now stays the night", { guests: [guest("Ada", ["2026-09-04", "2026-09-05"]), base.guests[1]] }],
  ["the child was taken off", { guests: [base.guests[0]] }],
  ["an invited adult agreed to come", { guests: [{ ...base.guests[0], consentStatus: "CONFIRMED" }, base.guests[1]] }],
  ["the dates moved", { checkIn: day("2026-09-11"), checkOut: day("2026-09-13") }],
];

const cards = (booking: object) => (
  <BookingPaymentCards
    booking={booking as never}
    waitlistPlace={{ position: null, pausedReason: null }}
    club={{} as never}
    money={bindClubFormat(CLUB_FORMAT_TEST)}
    viewer={{ isBookingOwner: true, canManageBooking: true, isDeleted: false, refusalAudience: "member" } as never}
    access={{ isDraft: true } as never}
    party={{} as never}
    payment={{} as never}
    messages={{} as never}
  />
);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(QUESTION, { status: 409 })));
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe.each([
  ["a free draft", 0, "Confirm Booking"],
  ["a priced draft", 9_000, "Confirm & Continue to Payment"],
])("the question on %s goes when the booking is edited on the page", (_, finalPriceCents, button) => {
  it.each([...EDITS, ...(finalPriceCents ? [["the price changed", { finalPriceCents: 7_000 }]] : [])] as typeof EDITS)("when %s", async (_edit, change) => {
    const booking = { ...base, finalPriceCents };
    const { rerender } = render(cards(booking));
    fireEvent.click(screen.getByRole("button", { name: button }));
    await screen.findByRole("button", { name: "Send to an officer" });

    rerender(cards({ ...booking }));
    expect(screen.getByRole("button", { name: "Send to an officer" })).toBeInTheDocument();

    rerender(cards({ ...booking, ...change }));
    expect(screen.queryByRole("button", { name: "Send to an officer" })).toBeNull();
    expect(screen.getByRole("button", { name: button })).toBeEnabled();
  });
});
