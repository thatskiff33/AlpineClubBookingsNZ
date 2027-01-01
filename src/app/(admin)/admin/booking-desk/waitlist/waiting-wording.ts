import type { ClubDateFormat } from "@/lib/club-time";
import { parseDateOnly } from "@/lib/date-only";
import { laterStart, waitlistNightsPassed, waitlistStayRange } from "@/lib/waitlist-nights-passed-wording";
import type { CalendarDate } from "@/lib/club-time";
import type { WaitlistOfferBlock } from "@/lib/waitlist-offer-blocked";
import type { WaitlistPausedReason } from "@/lib/waitlist-queue";

/**
 * What the Waitlist page says about an entry that is waiting. A pause is worded
 * only from the reason the server read with the position (ALP-1211).
 */
export function formatWaitingContext(entry: {
  waitlistPosition: number | null;
  waitlistPausedReason: WaitlistPausedReason | null;
  offerBlock?: WaitlistOfferBlock | null;
}) {
  // #2258: a silenced entry is deliberately excluded from offers, so it will sit
  // here indefinitely. Say so plainly — otherwise it reads as an ordinary entry
  // waiting its turn, and an officer wonders why it is never offered. While
  // silenced it shows no position and is not counted in the positions of the
  // members behind it; clearing the switch puts it back in its original place
  // (owner decision, 22 Nov 2026, #5402; `INV-LOCKOUT-060`).
  if (entry.waitlistPausedReason === "silenced") {
    return "Silenced — will not be offered while emails are off";
  }

  if (entry.waitlistPausedReason === "alternates_only") {
    if (entry.offerBlock && !entry.offerBlock.otherLodgeOpen) {
      return "This lodge is deactivated. The entry keeps its original join time.";
    }
    return "This lodge is deactivated. The member may still get offers at other open lodges they chose. The entry keeps its original join time.";
  }

  if (entry.waitlistPausedReason === "lodge_deactivated") {
    return "Offers paused while this lodge is deactivated. The entry keeps its original join time.";
  }

  if (entry.waitlistPosition) {
    return `Position #${entry.waitlistPosition} waiting for capacity`;
  }

  // No number and no reason: the entry changed between the two reads. Never
  // say it is paused without being told so.
  return "Waiting for capacity";
}

/** The dates of an entry as the server answers them, `YYYY-MM-DD`. */
export interface WaitlistStayFields {
  checkIn: string;
  checkOut: string;
  /** Null once every night has passed. */
  firstNightLeft: string | null;
  /** The check-in asked for, once a night has passed. */
  requestedCheckIn: string | null;
  waitlistPausedReason?: WaitlistPausedReason | null;
  /** Which of its lodges a rule blocks (`INV-CAP-046`); null when none does. */
  offerBlock?: WaitlistOfferBlock | null;
}

/**
 * The nights left beside the nights asked for (`INV-CAP-044`), or null while the
 * whole stay is still to come. The server says which nights are left; nothing
 * here works out the day.
 */
export function describeNightsLeft(entry: WaitlistStayFields, format: ClubDateFormat, today?: CalendarDate) {
  const askedFrom = parseDateOnly(entry.requestedCheckIn ?? entry.checkIn);
  const checkOut = parseDateOnly(entry.checkOut);
  const askedFor = waitlistStayRange(askedFrom, checkOut, format);
  if (entry.firstNightLeft === null) {
    return { nightsLeft: null, askedFor, note: "Every night of this stay has passed. It will not be offered." };
  }
  if (!entry.requestedCheckIn) return null;
  const firstLeft = parseDateOnly(entry.firstNightLeft);
  const passed =
    laterStart(firstLeft, today, format, "The nights left start") ??
    waitlistNightsPassed({ requestedCheckIn: askedFrom, checkIn: firstLeft, checkOut }, format);
  return {
    nightsLeft: waitlistStayRange(firstLeft, checkOut, format),
    askedFor,
    note: `${passed}. An offer covers only the nights left.`,
  };
}

/** An entry is repriced only when it is offered or accepted, so a night that passed since is still in its price. */
export function priceIncludesPastNights(entry: WaitlistStayFields): boolean {
  return Boolean(entry.firstNightLeft) && entry.firstNightLeft !== entry.checkIn;
}
