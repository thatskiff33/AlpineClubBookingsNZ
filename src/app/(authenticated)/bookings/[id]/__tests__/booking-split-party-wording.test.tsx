import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
import { bindClubFormat } from "@/lib/club-format-bound";
import { bindClubTime, requireClubTimeZone } from "@/lib/club-time";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import { BookingStatusBanners } from "../_components/booking-status-banners";
import { resolveBookingDetailLinkedParty } from "../_lib/booking-detail-linked-party";
import { resolveBookingDetailPayment } from "../_lib/booking-detail-payment";

/**
 * ALP-1372: `parentBookingId` links the non-member half of one owner's split
 * booking (#738) and a Group Trip joiner's own booking (#796). The page's real
 * projections and its real banners together, so that only an unpaid split half
 * is told that no beds are held and nothing has been charged.
 */
const savedCard = { stripeCustomerId: "cus_1", stripePaymentMethodId: "pm_1", stripeSetupIntentId: "seti_1" };
const splitHalf = {
  id: "guest-half", memberId: "member-1", status: "PENDING", hasNonMembers: true, parentBookingId: "member-half",
  parentBooking: { id: "member-half", status: "PAID", finalPriceCents: 10_000, payment: savedCard },
  groupBookingJoin: null as { id: string } | null, groupBookingAsOrganiser: null, linkedBookings: [] as object[], cancelIfGuestsBumped: false,
  checkIn: new Date("2026-09-04T00:00:00.000Z"), checkOut: new Date("2026-09-06T00:00:00.000Z"),
  finalPriceCents: 15_000, organiserSettled: false, requiresAdminReview: false, adminReviewStatus: null, creditElectionCents: null,
  payment: null, creditsFromCancellation: [], refundRequests: [], manualRefundTasks: [], guests: [],
};
const joined = { parentBookingId: "organiser", parentBooking: { ...splitHalf.parentBooking, id: "organiser" }, groupBookingJoin: { id: "join-1" } };

function page(change: Partial<typeof splitHalf> = {}) {
  const booking = { ...splitHalf, ...change } as never;
  const viewer = { isBookingOwner: true, canManageBooking: true, nonOwnerAdminViewer: false, canSeeOwnerCredit: true, canSeeAdminTools: false } as never;
  const access = { isDeleted: false } as never;
  const party = resolveBookingDetailLinkedParty({ booking, modules: { groupBookings: true } as never, viewer, access });
  const payment = resolveBookingDetailPayment({
    booking, modules: {} as never, viewer, access, party, narrativeState: "payable",
    amountOwed: { owedCents: 15_000, dueCents: 15_000, appliedCreditCents: 0 },
  });
  const html = renderToStaticMarkup(
    <BookingStatusBanners
      booking={booking} viewer={viewer} access={access} party={party} payment={payment}
      club={bindClubTime(requireClubTimeZone("Pacific/Auckland"), CLUB_FORMAT_TEST)} money={bindClubFormat(CLUB_FORMAT_TEST)}
      history={{ bookingNarrative: { state: "payable" }, narrativeStatus: "PENDING", moneyReconciliation: { visibility: "WITHHELD" } } as never}
      messages={{} as never}
    />,
  );
  return { html, party, payment };
}

const BANNER = ["Provisional non-member guests", "No beds are held", "nothing has been charged yet"];

describe("the banner on the non-member half of a split booking", () => {
  it("still tells an unpaid half that no beds are held and nothing is charged, and links its member booking", () => {
    const { html, payment } = page();
    for (const words of BANNER) expect(html).toContain(words);
    expect(html).toContain('href="/bookings/member-half"');
    // The banner already explains the hold, so the card does not say it again.
    expect(payment.showPaymentOnHoldNotice).toBe(false);
  });

  it.each(["PAID", "CONFIRMED", "COMPLETED", "PAYMENT_PENDING", "CANCELLED", "BUMPED"])("is gone once that half is %s", (status) => {
    const { html } = page({ status });
    for (const words of BANNER) expect(html).not.toContain(words);
  });
});

describe("a Group Trip joiner's own booking", () => {
  it.each([
    ["a member who has paid", { status: "PAID", hasNonMembers: false }],
    ["a member who has yet to pay", { status: "PAYMENT_PENDING", hasNonMembers: false }],
    ["a non-member whose place is pending", {}],
  ])("is never called the organiser's provisional guests: %s", (_, change) => {
    const { html } = page({ ...joined, ...change });
    for (const words of BANNER) expect(html).not.toContain(words);
    expect(html).not.toContain("/bookings/organiser");
  });

  it("is told its payment is on hold, since no banner says so", () => {
    const payment = {
      ...savedCard, id: "pay-1", status: "PENDING", source: "STRIPE", amountCents: 0, refundedAmountCents: 0, changeFeeCents: 0,
      transactions: [], refunds: [], recoveryOperations: [], manualRefundTasks: [], _count: { transactions: 0 },
    };
    expect(page({ ...joined, payment: payment as never }).payment.showPaymentOnHoldNotice).toBe(true);
  });
});

describe("the member half's own notices", () => {
  const linked = (change: object) => ({
    id: "child", parentBookingId: "member-half", status: "PENDING", hasNonMembers: true, groupBookingJoin: null, guests: [],
    checkIn: splitHalf.checkIn, checkOut: splitHalf.checkOut, finalPriceCents: 0, totalPriceCents: 0, discountCents: 0,
    promoAdjustmentCents: 0, promoRedemptions: [], nightAdjustments: [], ...change,
  });

  it("lists its guest halves whatever their status, and never a joiner", () => {
    const { party } = page({
      id: "member-half", parentBookingId: null as never, parentBooking: null as never, hasNonMembers: false, status: "PAID",
      linkedBookings: [
        linked({ id: "pending-half", guests: [{ id: "g1", nights: [] }] }),
        linked({ id: "paid-half", status: "PAID", guests: [{ id: "g2", nights: [] }] }),
        linked({ id: "joiner", groupBookingJoin: { id: "join-1" }, guests: [{ id: "g3", nights: [] }] }),
      ],
    });
    expect(party.nonMemberGuestChildren.map((child) => [child.id, child.isProvisional])).toEqual([
      ["pending-half", true],
      ["paid-half", false],
    ]);
    expect(party.provisionalChildGuestCount).toBe(1);
  });
});
