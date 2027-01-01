/**
 * What re-pricing a booking's party reads and writes beside the night prices, shared by
 * the guest removal, the waitlist's shortened stay and the review price re-base: the
 * lodge's season rates, and the booking's promo codes worked out again. Apart from the
 * removal, which books a hold left free and so reaches the waitlist's own modules.
 */
import type { MemberGuestConsentStatus, Prisma } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { bookingPromoRedemptions } from "@/lib/booking-promo-redemptions";
import { promoArrivalDate, repriceBookingPromotions } from "@/lib/booking-promotions";
import type { CalendarDate } from "@/lib/club-time";
import { getDefaultLodgeId, lodgeNullTolerantScope } from "@/lib/lodges";
import { toSeasonRateData } from "@/lib/policies/booking-route-decisions";
import type { SeasonRateData } from "@/lib/pricing";

export async function loadSeasonRateData(
  tx: Prisma.TransactionClient,
  lodgeId?: string,
): Promise<SeasonRateData[]> {
  const seasons = await tx.season.findMany({
    where: { active: true, ...(lodgeId ? lodgeNullTolerantScope(lodgeId) : {}) },
    include: { membershipTypeRates: true },
  });

  // #2756: through the shared mapper, which carries the season's `type`. Mapped
  // by hand without it, `summerOnly` — the schema DEFAULT — could never be
  // satisfied, so the guest-removal reprice and the waitlist confirm that shares
  // this loader both priced at the full rate whatever the club had configured.
  return toSeasonRateData(seasons);
}

export async function recalculateBookingPromo({
  tx,
  bookingId,
  booking,
  newTotalPriceCents,
  guestNightRates,
  todayAtClub,
}: {
  tx: Prisma.TransactionClient;
  bookingId: string;
  booking: Prisma.BookingGetPayload<{
    include: {
          promoRedemptions: {
            include: {
              guestTargets: { select: { bookingGuestId: true } };
              promoCode: {
                include: {
                  assignments: { select: { memberId: true } };
                  lodges: { select: { lodgeId: true } };
                };
              };
            };
          };
    };
  }>;
  newTotalPriceCents: number;
  guestNightRates: Array<{
    bookingGuestId?: string | null;
    memberId: string | null;
    isMember: boolean;
    perNightRates: number[];
    /** #3276: REQUIRED, so an adjustment row can be attributed to a night by date. */
    nightDates: Date[];
    firstNight?: Date | null;
    /** #3827 (D-3813-4): REQUIRED — only a guest actually staying can benefit. */
    consentStatus: MemberGuestConsentStatus | null;
  }>;
  /**
   * The club's own calendar day (#3123, `INV-CONFIG-002`), resolved by whichever
   * caller opened the transaction `tx` belongs to, BEFORE it opened it.
   *
   * REQUIRED. `INV-LOCK-004` names the club timezone as one of only two reads
   * that cannot take a transaction client, and both callers hold the per-lodge
   * capacity key and the promo row lock here. It decides the promotion's
   * validity window inside `validateAndCalculatePromoDiscount`.
   */
  todayAtClub: CalendarDate;
}) {
  // #3827: every code the booking carries, in its stored order, through the
  // one re-price (`booking-promotions.ts`) — which row-locks every code in one
  // sorted call and re-reads each counter under it (INV-MONEY-023). The
  // per-lodge capacity lock is already held, so the order stays lodge -> promo
  // rows. A code that no longer applies is released on its own.
  const redemptions = bookingPromoRedemptions(booking).filter(
    (redemption) => redemption.promoCode,
  );
  return repriceBookingPromotions(tx, {
    bookingId,
    redemptions,
    memberId: bookingOwner(booking).memberId,
    bookingCheckIn: promoArrivalDate(booking),
    totalPriceCents: newTotalPriceCents,
    guests: guestNightRates,
    lodgeId:
      redemptions.length > 0 ? booking.lodgeId ?? (await getDefaultLodgeId(tx)) : booking.lodgeId,
    todayAtClub,
  });
}
