import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import type { BookingCashCover } from "@/lib/booking-cash-evidence";
import { resolveBookingNarrative, type NarrativePaymentTaken } from "@/lib/booking-narrative";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { bindClubFormat } from "@/lib/club-format-bound";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { BookingStatusBanners } from "../_components/booking-status-banners";

/**
 * #4069 stage 2: the booking page shows the three narrative states the cash
 * cover adds (`balance_owing`, `organiser_pays`, `payment_unconfirmed`) as a
 * banner, and a viewer kept from the owner's money (a linked guest) reads no
 * money state: "Booking confirmed" only where the state's own wording says the
 * stay is confirmed, and nothing otherwise.
 */
const club = bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST);

function render(status: string, cashCover: BookingCashCover | null, canSeeOwnerCredit = true, pageStatus = status, paymentTaken: NarrativePaymentTaken | null = { amountCents: 3000, manuallyMarkedPaidAt: null }, adminReviewStatus: string | null = null) {
  const bookingNarrative = resolveBookingNarrative(
    {
      paymentTaken,
      cashCover,
      cancellationDetailsShown: true,
      cancellationRestoredCreditCents: 0,
      booking: {
        status,
        firstName: "Member",
        finalPriceCents: 3000,
        adminReviewStatus,
        adminReviewNotes: null,
        adminReviewReason: null,
        amountOwed: { owedCents: 3000, dueCents: 3000, appliedCreditCents: 0 },
        checkIn: new Date("2026-08-01T00:00:00Z"),
        checkOut: new Date("2026-08-02T00:00:00Z"),
      },
      events: [],
      club,
    },
    CLUB_FORMAT_TEST,
  );
  const html = renderToStaticMarkup(
    <BookingStatusBanners
      booking={{ status: pageStatus, creditElectionCents: null } as never}
      club={club}
      money={bindClubFormat(CLUB_FORMAT_TEST)}
      viewer={{ isBookingOwner: canSeeOwnerCredit, nonOwnerAdminViewer: false, isLinkedGuestViewer: !canSeeOwnerCredit, canSeeOwnerCredit } as never}
      access={{ isDeleted: false } as never}
      party={{} as never}
      payment={{ showCompletePaymentCard: false } as never}
      history={{ bookingNarrative, narrativeStatus: status, moneyReconciliation: { visibility: "WITHHELD" } } as never}
      messages={{} as never}
    />,
  );
  return { state: bookingNarrative.state, html, message: bookingNarrative.message };
}

describe("the booking page banner for each cash-cover state (#4069 stage 2)", () => {
  it.each([
    ["balance_owing", "PAID", { kind: "owes", cents: 1200 }, "Balance to pay", "$12.00 still to pay"],
    ["organiser_pays", "CONFIRMED", { kind: "organiser_pays" }, "Your group organiser pays", "nothing for you to pay"],
    ["payment_unconfirmed", "PAID", { kind: "unknown", reason: "legacy-history" }, "Booking confirmed", "can&#x27;t show what is still to pay"],
  ] as const)("shows %s to the owner", (state, status, cover, headline, said) => {
    const { state: resolved, html } = render(status, cover);
    expect(resolved).toBe(state);
    expect(html).toContain(headline);
    expect(html).toContain(said);
  });

  it("the unknown banner names no amount and never says paid", () => {
    const { html } = render("PAID", { kind: "unknown", reason: "stored-figure-bank-receipt" });
    expect(html).not.toMatch(/\$|\bpaid\b|payment received/i);
  });

  // Each state's own wording to the owner says the stay is confirmed; the guest reads only that.
  it("a linked guest reads 'confirmed' only of a state whose own wording says so, and no money with it", () => {
    const paid = render("CONFIRMED", { kind: "covered" }, false);
    expect(paid.state).toBe("paid");
    expect(paid.html).toContain("This stay is confirmed.");
    for (const [state, cover] of [["balance_owing", { kind: "owes", cents: 1200 }], ["payment_unconfirmed", { kind: "unknown", reason: "legacy-history" }]] as const) {
      const guest = render("CONFIRMED", cover, false);
      expect(guest.state).toBe(state);
      expect(guest.html, state).toBe(paid.html);
      expect(guest.html, state).not.toMatch(/\$|organiser|still to pay/);
      expect(guest.message, state).toContain("is confirmed");
    }
  });

  // The owner is asked to pay, or to finish, to confirm the booking: a guest is not told it is confirmed.
  it("a linked guest is not told 'confirmed' while the owner is still asked to pay or finish to confirm", () => {
    for (const [state, cover, paymentTaken] of [
      ["payable", { kind: "owes", cents: 3000 }, { amountCents: 3000, manuallyMarkedPaidAt: null }],
      ["nothing_to_pay", { kind: "covered" }, null],
    ] as const) {
      const guest = render("CONFIRMED", cover, false, "CONFIRMED", paymentTaken);
      expect(guest.state).toBe(state);
      expect(guest.html, state).not.toMatch(/confirmed|\$|to pay/i);
      expect(guest.message, state).not.toContain("confirmed");
    }
  });

  it("uses the confirmation from the narrative snapshot, not an earlier pending page read", () => {
    expect(render("PAID", { kind: "covered" }, false, "PAYMENT_PENDING").html).toContain("This stay is confirmed.");
  });

  it("an organiser-paid stay is never called confirmed, to the owner or a linked guest", () => {
    expect(render("CONFIRMED", { kind: "organiser_pays" }).html).not.toContain("confirmed");
    expect(render("CONFIRMED", { kind: "organiser_pays" }, false).html).not.toMatch(/confirmed|organiser|\$/);
  });

  it("a linked guest is shown no money banner, and no false 'confirmed', on a booking not yet confirmed", () => {
    for (const cover of [{ kind: "owes", cents: 1200 }, { kind: "organiser_pays" }, { kind: "unknown", reason: "legacy-history" }] as const) {
      const { html } = render("PAYMENT_PENDING", cover, false);
      expect(html, cover.kind).not.toContain("confirmed");
      expect(html, cover.kind).not.toMatch(/\$|organiser|still to pay/);
    }
  });

  // The audience map's `own_wording` row: a declined or cancelled booking names
  // no owner credit, so a linked guest reads the same banner the owner does.
  it.each([
    ["declined", "AWAITING_REVIEW", "REJECTED", "Booking request declined"],
    ["cancelled_post_payment", "CANCELLED", null, "Booking cancelled"],
  ] as const)("a linked guest reads the %s banner in its own wording", (state, status, review, headline) => {
    const guest = render(status, null, false, status, { amountCents: 3000, manuallyMarkedPaidAt: null }, review);
    expect(guest.state).toBe(state);
    expect(guest.html).toContain(headline);
    expect(guest.html).not.toContain("This stay is confirmed.");
  });
});
