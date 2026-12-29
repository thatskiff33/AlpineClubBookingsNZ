import type { Prisma } from "@prisma/client";
import { carriesUnvaluedStoredNight } from "@/lib/stored-night-price-write";
import { bookingOwner } from "@/lib/booking-owner";
import { bookingPromoEmailFields } from "@/lib/booking-promo-email-options";
import { getProvisionalNonMemberChildSummary } from "@/lib/booking-split-summary";
import type { ClubFormat } from "@/lib/club-format";
import type { CalendarDate } from "@/lib/club-time";
import { sendBookingConfirmedEmail } from "@/lib/email";
import logger from "@/lib/logger";
import type { SubscriptionLockoutMode } from "@/lib/membership-lockout-settings";
import {
  WAITLIST_REPRICE_INCLUDE,
  repriceWaitlistCandidate,
  type WaitlistStayLeft,
} from "@/lib/waitlist-nights-left";

/** What an officer's force-confirm (`POST /api/admin/bookings/[id]/force-confirm`) reads. */
export const FORCE_CONFIRM_INCLUDE = {
  ...WAITLIST_REPRICE_INCLUDE,
  member: true,
  // #3369: the owner may be an Organisation; bookingOwner() reads both.
  organisation: { select: { name: true, email: true } },
} satisfies Prisma.BookingInclude;

/**
 * Nights have passed and the ones left have no price: nothing was written
 * (`INV-CAP-044`). No reprice fills a blank stored price (`INV-MOD-028`), so that
 * party has to be booked afresh, and `rebook` says how from where it stands.
 */
export function nightsLeftUnpriced(
  guests: ForceConfirmBooking["guests"],
  rebook = "cancel this entry and make a new booking for the nights left. The waitlist place will be lost.",
) {
  return {
    error: carriesUnvaluedStoredNight(guests)
      ? `A night left has no stored price after an edit. Nothing was changed. Check availability, then ${rebook}`
      : "Some nights of this stay have passed, and the nights left could not be priced. Nothing was changed. Check the lodge's season rates for those nights, then try again.",
    code: "NIGHTS_LEFT_UNPRICED",
    status: 409,
  };
}

type ForceConfirmBooking = Prisma.BookingGetPayload<{ include: typeof FORCE_CONFIRM_INCLUDE }>;

/**
 * Shorten a waitlisted booking an officer confirms by hand to its nights left, at
 * their price (`INV-CAP-044`), and read it back. Null, with nothing written, when
 * they have no price. No minimum stay is asked, as before. The
 * caller holds `lock(1)` and the lodge key, and read `pricing` before its transaction.
 */
export async function bookNightsLeftByHand(
  tx: Prisma.TransactionClient,
  waiting: ForceConfirmBooking,
  stay: WaitlistStayLeft<ForceConfirmBooking["guests"][number]>,
  lodgeId: string,
  todayAtClub: CalendarDate,
  pricing: {
    format: ClubFormat;
    yearEndMonth: number;
    subscriptionLockoutMode: SubscriptionLockoutMode;
  },
): Promise<ForceConfirmBooking | null> {
  const priceCents = await repriceWaitlistCandidate(
    tx, waiting, stay, lodgeId, todayAtClub,
    pricing.format, pricing.yearEndMonth, pricing.subscriptionLockoutMode,
  );
  if (priceCents === null) return null;
  return tx.booking.findUniqueOrThrow({ where: { id: waiting.id }, include: FORCE_CONFIRM_INCLUDE });
}

/** The confirmation email for a force-confirm that settled at $0. Sent after the commit. */
export async function sendForceConfirmedEmail(booking: ForceConfirmBooking, format: ClubFormat) {
  // Split-booking parent (#738/#1942): describe the provisional non-member
  // child so the force-confirm confirmation explains the separate later
  // charge. Read-only; null on non-split bookings.
  const provisionalGuests = await getProvisionalNonMemberChildSummary({
    id: booking.id,
    memberId: bookingOwner(booking).memberId,
  });
  sendBookingConfirmedEmail(
    { bookingId: booking.id, recipientMemberId: bookingOwner(booking).memberId },
    bookingOwner(booking).member.email,
    bookingOwner(booking).member.firstName,
    booking.checkIn,
    booking.checkOut,
    booking.guests.length,
    booking.finalPriceCents,
    format,
    {
      lodgeId: booking.lodgeId,
      ...(provisionalGuests ? { provisionalGuests } : {}),
      ...bookingPromoEmailFields(booking),
    },
  ).catch((err) =>
    logger.error({ err, bookingId: booking.id }, "Failed to send confirmation after force-confirm"),
  );
}
