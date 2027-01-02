import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

/**
 * ALP-1327 (`INV-CAP-046`): who reads why a waiting booking gets no offer. The
 * reason can say the party has no paid-up adult, so it is for the owner and the
 * officers, never for an invited guest. The page, its viewer rule, the loader and
 * the waiting card are real; everything else on the page is empty.
 */
const page = vi.hoisted(() => ({
  session: null as unknown,
  booking: null as unknown,
  blocked: vi.fn(),
  none: () => null,
  nothing: async () => ({}),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => page.session }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/waitlist", () => ({ WAITLIST_OFFER_HOURS: 48 }));
vi.mock("@/lib/waitlist-offer-blocked", () => ({ waitlistOfferBlocked: page.blocked }));
vi.mock("@/lib/waitlist-queue", () => ({
  getDisplayedWaitlistPositions: async () => new Map([["b1", { position: 2, pausedReason: null }]]),
}));
vi.mock("@/lib/club-time/server", async () => {
  const { calendarDateOfDateOnlyInstant } = await import("@/lib/club-time");
  return { clubTime: async () => ({ today: () => calendarDateOfDateOnlyInstant(new Date("2026-07-01T00:00:00.000Z")) }) };
});
vi.mock("@/lib/club-format-server", async () => {
  const { bindClubFormat } = await import("@/lib/club-format-bound");
  const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
  return { clubFormat: async () => ({ ...bindClubFormat(CLUB_FORMAT_TEST), format: CLUB_FORMAT_TEST }) };
});
vi.mock("@/lib/email-message-settings", () => ({ loadEmailMessageSettingsForLodge: page.nothing }));
vi.mock("@/lib/booking-message-settings", () => ({ loadPublicBookingMessages: page.nothing }));
vi.mock("@/lib/module-settings", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/module-settings")),
  loadEffectiveModuleFlags: page.nothing,
}));
vi.mock("../_lib/booking-detail-entry", () => ({ resolveBookingDetailEntry: async () => ({ kind: "FOUND", booking: page.booking }) }));
vi.mock("../_lib/booking-detail-consent", () => ({ resolveBookingDetailConsent: page.nothing }));
vi.mock("../_lib/booking-detail-history", () => ({ loadBookingDetailHistory: async () => ({ bookingNarrative: {} }) }));
vi.mock("../_lib/booking-detail-edit-access", () => ({
  resolveBookingDetailEditAccess: async () => ({ isDeleted: false, isDraft: false, isWaitlisted: true, isWaitlistOffered: false }),
}));
vi.mock("../_lib/booking-detail-payment", () => ({ resolveBookingDetailPayment: () => ({ internetBankingPayment: null }) }));
vi.mock("../_lib/booking-detail-organiser-card-appeal", () => ({
  loadOrganiserCardAppealCeiling: async () => null,
  loadSupersededHeldBack: page.nothing,
  loadUncountedNoteCents: async () => 0,
}));
vi.mock("../_lib/booking-detail-linked-party", () => ({
  resolveBookingDetailLinkedParty: () => ({ hasProvisionalChildren: false, provisionalChildGuestCount: 0 }),
}));
vi.mock("../_lib/booking-detail-editor-data", () => ({ buildBookingDetailEditorData: page.nothing }));
vi.mock("../_lib/booking-detail-messages", () => ({ renderBookingDetailMessages: () => ({}) }));
vi.mock("../_lib/booking-detail-admin-tools", () => ({ loadBookingDetailAdminTools: page.nothing }));
vi.mock("../_lib/booking-detail-guest-dietary", () => ({ loadBookingDetailGuestDietary: async () => null }));
vi.mock("../_lib/booking-detail-cancellation", () => ({
  loadBookingDetailCancellation: async () => ({ cancellationSchedule: null, cancellationHasNoPayment: false }),
}));
vi.mock("../_lib/booking-detail-review-notices", () => ({ bookingReviewNoticesFor: () => ({}) }));
vi.mock("@/components/booking-editor", () => ({ BookingEditor: page.none }));
vi.mock("@/components/scroll-to-hash", () => ({ ScrollToHash: page.none }));
vi.mock("@/components/section-nav", () => ({ SectionNav: page.none }));
vi.mock("../_components/booking-help-extras", () => ({ BookingHelpExtras: page.none }));
vi.mock("../_components/booking-notes-and-history", () => ({ BookingNotesAndHistory: page.none }));
vi.mock("../_components/booking-cancellation-outcome", () => ({ BookingCancellationOutcome: page.none }));
vi.mock("../_components/booking-lifecycle-actions", () => ({ BookingLifecycleActions: page.none }));
vi.mock("../_components/booking-stay-preferences", () => ({ BookingStayPreferences: page.none }));
vi.mock("../_components/booking-review-notices", () => ({ BookingReviewNotices: page.none }));
vi.mock("../_components/booking-linked-party-sections", () => ({ BookingLinkedPartySections: page.none }));
vi.mock("../_components/booking-consent-cards", () => ({ BookingConsentCards: page.none }));
vi.mock("../_components/booking-status-section", () => ({ BookingStatusSection: page.none }));
vi.mock("../_components/booking-admin-tools-section", () => ({ BookingAdminToolsSection: page.none }));

import BookingDetailPage from "../page";

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const REASON = "Lodge A: this booking needs a paid-up adult member staying with the party.";

async function htmlFor(id: string, role: "USER" | "ADMIN_READONLY" = "USER") {
  page.session = { user: { id, role: "USER", accessRoles: [{ role }] } };
  return renderToStaticMarkup(await BookingDetailPage({ params: Promise.resolve({ id: "b1" }) }));
}

beforeEach(() => {
  page.blocked.mockReset().mockResolvedValue(new Map([["b1", { reasons: [REASON], otherLodgeOpen: false }]]));
  page.booking = {
    id: "b1", memberId: "owner", organisationId: null, lodgeId: "a", status: "WAITLISTED", deletedAt: null, payment: null,
    checkIn: day("2026-09-01"), checkOut: day("2026-09-03"), createdAt: day("2026-06-01"), noEmails: false, finalPriceCents: 10_000,
    guests: [{ id: "g1", memberId: "owner", consentStatus: null }, { id: "g2", memberId: "invited", consentStatus: "CONFIRMED" }],
  };
});

it("gives an invited guest no reason, and does not look for one", async () => {
  const html = await htmlFor("invited");
  expect(html).toContain("On the Waitlist");
  expect(html).not.toContain("No offer for now");
  expect(html).not.toContain("paid-up adult");
  expect(page.blocked).not.toHaveBeenCalled();
});

it("gives the owner the reason and what to do", async () => {
  const html = await htmlFor("owner");
  expect(html).toContain(REASON);
  expect(html).toContain("To change your dates or your party, ask a booking officer.");
});

it("tells a view-only officer who can change the booking, not that they can", async () => {
  const html = await htmlFor("viewer", "ADMIN_READONLY");
  expect(html).toContain(REASON);
  expect(html).toContain("A booking officer can change the dates or the party for them.");
  expect(html).not.toContain("You can change");
});
