/**
 * What the offer pass and both accept paths ask about a waitlist entry whose
 * first night may have passed (`INV-CAP-044`): which nights the minimum stay
 * counts, and what a member is told when the nights moved under their offer.
 * The nights themselves are `waitlistStayLeft`'s (`waitlist-nights-left.ts`).
 */
import { BookingStatus, WaitlistMinimumStayBasis, type Booking, type Prisma } from "@prisma/client";

import { logAudit } from "@/lib/audit";
import type { AdultSupervisionMode } from "@/lib/adult-supervision";
import { waitlistOfferAsksMembersAgain, waitlistOfferWaitsForReview } from "@/lib/booking-review";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import type { MemberGuestReplacementPolicy } from "@/lib/member-guest-consent-replace";
import { formatCents } from "@/lib/utils";
import { WAITLIST_OFFER_NIGHTS_CHANGED_CODE } from "@/lib/waitlist-confirm-recovery-contract";
import { readWaitlistMinimumStayBasis } from "@/lib/waitlist-minimum-stay-policy";
import { offerEmailLookupStart } from "@/lib/waitlist-offer-email-state";
import {
  WAITLIST_OFFER_DATES_CHANGED,
  WAITLIST_OFFER_NOT_BOOKED_YET,
  waitlistStayRange,
} from "@/lib/waitlist-nights-passed-wording";
import type { WaitlistStayLeft } from "@/lib/waitlist-nights-left";

type StayRange = Pick<WaitlistStayLeft<unknown>, "checkIn" | "checkOut" | "requestedCheckIn" | "nightsGone">;

type GuestName = { firstName: string; lastName: string };

/** The guests a shortened stay left behind, named as a guest removal's audit row names one. */
export function guestNames(guests: readonly GuestName[]): string[] {
  return guests.map((guest) => `${guest.firstName} ${guest.lastName}`);
}

export function removedGuestsAuditField(removedGuests: string[]): { removedGuests?: string[] } {
  return removedGuests.length > 0 ? { removedGuests } : {};
}

/** The audit rows that record guests coming off a stay on offer: when it is made, and when it shortens. */
const OFFER_GUESTS_REMOVED_ACTIONS = ["waitlist.offer_sent", "waitlist.offer_nights_changed"];

/**
 * How many guests have come off the offer a booking holds now, for the member's
 * card. No column keeps it, so it is read back from the rows above. They carry the
 * database's clock, so the window opens as early as the offer email's does.
 */
export async function waitlistRemovedGuestCount(
  db: Pick<Prisma.TransactionClient, "auditLog">,
  booking: Pick<Booking, "id" | "status" | "waitlistRequestedCheckIn" | "waitlistOfferedAt">,
): Promise<number> {
  if (booking.status !== BookingStatus.WAITLIST_OFFERED || !booking.waitlistRequestedCheckIn || !booking.waitlistOfferedAt) return 0;
  const rows = await db.auditLog.findMany({
    where: {
      targetId: booking.id,
      action: { in: OFFER_GUESTS_REMOVED_ACTIONS },
      createdAt: { gte: offerEmailLookupStart(booking.waitlistOfferedAt) },
    },
    select: { metadata: true },
  });
  return rows.reduce((count, { metadata }) => {
    const { removedGuests } = (metadata ?? {}) as ReturnType<typeof removedGuestsAuditField>;
    return count + (removedGuests?.length ?? 0);
  }, 0);
}

/**
 * One offer pass's minimum-stay question. Each lodge's setting is read once, on
 * the pass's own connection, for the lodge being offered. Answers the basis to
 * stamp on the offer, or null when the nights left are too few to offer there.
 * Only a shortened stay is checked here. The accept checks every stay.
 */
export function minimumStayForOfferPass(tx: Prisma.TransactionClient) {
  const settings = new Map<string, WaitlistMinimumStayBasis>();
  return async (stay: StayRange, lodgeId: string): Promise<WaitlistMinimumStayBasis | null> => {
    const basis = settings.get(lodgeId) ?? (await readWaitlistMinimumStayBasis(tx, lodgeId));
    settings.set(lodgeId, basis);
    if (basis === WaitlistMinimumStayBasis.NIGHTS_ASKED_FOR || stay.requestedCheckIn === null) {
      return basis;
    }
    const { validateMinimumStay } = await import("@/lib/booking-policies");
    const { valid } = await validateMinimumStay(stay.checkIn, stay.checkOut, lodgeId, tx);
    return valid ? basis : null;
  };
}

/** The member's sentence when the nights left, not a changed rule, are too few. */
const NIGHTS_LEFT_TOO_FEW_ERROR =
  "A night of your stay has passed, and the nights left are fewer than the lodge's " +
  "minimum stay, so this offer can no longer be confirmed. You've been returned to the waitlist.";

/**
 * The accept's minimum-stay check (#2363), run BEFORE its transaction opens. It
 * counts the nights the offer's own stamp says, never the live setting; an offer
 * from before the stamp existed counts the nights asked for. Null when it passes.
 */
export async function offerMinimumStayRefusal(args: {
  bookingId: string;
  offer: { waitlistOfferMinimumStayBasis: WaitlistMinimumStayBasis | null };
  stay: StayRange;
  lodgeId: string;
  /** What the member is told when it is the rule that no longer allows the stay. */
  ruleError: string;
  logMessage: string;
}): Promise<{ success: false; error: string; code: "MINIMUM_STAY_VIOLATION" } | null> {
  const { bookingId, stay, lodgeId } = args;
  const { validateMinimumStay } = await import("@/lib/booking-policies");
  const { aggregatePolicyExceptionViolations } = await import("@/lib/booking-policy-exceptions");
  const countsNightsLeft =
    args.offer.waitlistOfferMinimumStayBasis === WaitlistMinimumStayBasis.NIGHTS_LEFT;
  const checked = await validateMinimumStay(
    countsNightsLeft ? stay.checkIn : (stay.requestedCheckIn ?? stay.checkIn),
    stay.checkOut,
    lodgeId,
  );
  if (checked.valid) return null;
  logger.warn(
    {
      bookingId,
      offerLodgeId: lodgeId,
      violations: aggregatePolicyExceptionViolations(checked.violations).violations.map((violation) => ({
        policyId: violation.policyId,
        policyVersion: violation.policyVersion,
      })),
    },
    args.logMessage,
  );
  return {
    success: false,
    error: countsNightsLeft && stay.nightsGone ? NIGHTS_LEFT_TOO_FEW_ERROR : args.ruleError,
    code: "MINIMUM_STAY_VIOLATION",
  };
}

/** The accept's answer when no night of the stay is left. Nothing is written. */
export const WAITLIST_STAY_FINISHED_REFUSAL = Object.freeze({
  success: false as const,
  error: "Every night of this stay has passed, so this offer can no longer be confirmed.",
});

/**
 * The accept's answer when an officer has turned the party down: the booking is
 * being cancelled, so nothing may ask for that review again. Nothing is written.
 */
export const WAITLIST_REVIEW_DECLINED_REFUSAL = Object.freeze({
  success: false as const,
  error: "The club has declined this booking, so this offer can no longer be confirmed. Please contact the club.",
});

/**
 * The accept's answer when the nights are not the ones the member was looking at:
 * the offer stands on its own deadline, nothing is booked, and they are asked
 * again at the nights and price here. Returned, never thrown, because the
 * transaction that shortened the stay has to commit. The sentence names the terms
 * and says to reload: a page from before the card could show them prints only it.
 */
export function offerNightsChanged(
  stay: Pick<StayRange, "checkIn" | "checkOut" | "nightsGone"> & { departed: readonly GuestName[]; guests: Parameters<typeof waitlistOfferWaitsForReview>[0]["guests"] },
  priceCents: number,
  format: ClubFormat,
  booking: Omit<Parameters<typeof waitlistOfferWaitsForReview>[0], "guests" | "checkIn" | "checkOut">,
  memberGuestPolicy: MemberGuestReplacementPolicy,
  /** The choice for children with no adult at the lodge making the offer. */
  supervisionMode: AdultSupervisionMode,
) {
  const offered = { ...booking, checkIn: stay.checkIn, checkOut: stay.checkOut, guests: stay.guests };
  return {
    success: false as const,
    error:
      `${WAITLIST_OFFER_DATES_CHANGED}. ${WAITLIST_OFFER_NOT_BOOKED_YET} ` +
      `It now covers ${waitlistStayRange(stay.checkIn, stay.checkOut, format)}, for ` +
      `${formatCents(priceCents, format)}. Reload the page, then confirm if that suits you.`,
    code: WAITLIST_OFFER_NIGHTS_CHANGED_CODE,
    nightsChanged: {
      checkIn: stay.checkIn,
      checkOut: stay.checkOut,
      priceCents,
      reviewBeforePayment: waitlistOfferWaitsForReview(offered, priceCents, memberGuestPolicy, supervisionMode),
      /** Set for an offer at another lodge only. */
      membersAskedAgain: booking.waitlistOfferedLodgeId ? waitlistOfferAsksMembersAgain(offered, memberGuestPolicy) : undefined,
      /** False when only the page was out of date, so this answer wrote nothing. */
      shortened: stay.nightsGone,
      /** For the audit record only: the member's answer leaves it out. */
      removedGuests: guestNames(stay.departed),
    },
  };
}

/** After the accept's commit: the record of a stay it shortened without booking it. */
export function auditOfferNightsChanged(
  bookingId: string,
  memberId: string,
  changed: ReturnType<typeof offerNightsChanged>["nightsChanged"] | undefined,
): void {
  if (!changed?.shortened) return;
  logAudit({
    action: "waitlist.offer_nights_changed",
    memberId,
    targetId: bookingId,
    subjectMemberId: memberId,
    entityType: "Booking",
    entityId: bookingId,
    category: "booking",
    outcome: "success",
    summary: "Waitlist offer changed to the nights left",
    details: "A night had passed when the member confirmed, so nothing was booked and they were asked again",
    metadata: {
      checkIn: changed.checkIn.toISOString(),
      checkOut: changed.checkOut.toISOString(),
      priceCents: changed.priceCents,
      ...removedGuestsAuditField(changed.removedGuests),
    },
  });
}

/**
 * Whether the member may be confirming nights they were not shown: their page
 * named another first night, or named none (a page or app from before it was sent)
 * and the stay is shorter than the one they asked for.
 */
export function shownNightsAreStale(
  shownCheckIn: Date | undefined,
  stay: Pick<StayRange, "checkIn" | "requestedCheckIn">,
): boolean {
  if (!shownCheckIn) return stay.requestedCheckIn !== null;
  return shownCheckIn.getTime() !== stay.checkIn.getTime();
}
