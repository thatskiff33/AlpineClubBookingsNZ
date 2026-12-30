/**
 * What a member and an officer read when nights of a waitlisted stay have passed
 * (`INV-CAP-044`): the offer email, the offer card and the officers' waitlist all
 * take their words from here. Pure, so the browser can use it.
 */
import {
  addCalendarDays,
  calendarDateOfDateOnlyInstant,
  calendarDateParts,
  calendarMonthOf,
  countClubNights,
  formatClubLongDayMonth,
  type CalendarDate,
  type ClubDateFormat,
} from "@/lib/club-time";
import type { ClubFormat } from "@/lib/club-format";
import { formatCents } from "@/lib/utils";

/** The card's and the accept's words when the nights moved under an offer. */
export const WAITLIST_OFFER_DATES_CHANGED = "The dates of this offer have changed";
export const WAITLIST_OFFER_NOT_BOOKED_YET = "Nothing is booked yet.";

/**
 * What an offer says when the club must approve it, which
 * `waitlistOfferWaitsForReview` decides. A free one that waits has nothing to pay.
 */
export function waitlistReviewNote({ reviewBeforePayment, priceCents }: {
  reviewBeforePayment: boolean | undefined;
  priceCents: number;
}): string | null {
  if (!reviewBeforePayment) return null;
  return `The club must approve this booking before ${priceCents > 0 ? "you can pay" : "it is confirmed"}.`;
}

/**
 * What an offer at another lodge says when invited members will be asked again
 * (`INV-GUEST-021`), before the member accepts. Until they answer, no rule counts
 * them, so the club may need to approve; `waitlistReviewNote` says when it must.
 */
export function waitlistMembersAskedAgainNote({ membersAskedAgain, reviewBeforePayment }: {
  membersAskedAgain?: boolean;
  reviewBeforePayment?: boolean;
}): string | null {
  if (!membersAskedAgain) return null;
  const asked = "The members you invited will be asked again, because this is a different lodge";
  return reviewBeforePayment ? `${asked}.` : `${asked}. The club may need to approve the booking.`;
}

/** Told to the member as a count only: names stay in the audit record. */
export function departedGuestsNote(count: number) {
  if (!count) return null;
  return count === 1
    ? "1 guest whose nights have passed is no longer on this booking."
    : `${count} guests whose nights have passed are no longer on this booking.`;
}

/**
 * "This offer now starts on 3 September", when the first night left is after
 * tonight: with a gap in the party's nights, tonight has not passed. Else null.
 */
export function laterStart(checkIn: Date, today: CalendarDate | undefined, format: ClubDateFormat, opening = "This offer now starts") {
  const first = calendarDateOfDateOnlyInstant(checkIn);
  return today && first > today ? `${opening} on ${formatClubLongDayMonth(first, format)}` : null;
}

/** A waitlisted stay as stored: date-only instants, `requestedCheckIn` null until a night passes. */
export interface WaitlistStayDates {
  requestedCheckIn?: Date | null;
  /** The club's day, so a gap in the party's nights is not read as nights passed. */
  today?: CalendarDate;
  checkIn: Date;
  checkOut: Date;
}

/** "1 to 4 September", or "30 August to 2 September", in the order the club's locale writes a date. */
function daysJoined(from: CalendarDate, to: CalendarDate, joiner: string, format: ClubDateFormat): string {
  const start = formatClubLongDayMonth(from, format);
  const end = formatClubLongDayMonth(to, format);
  const day = String(calendarDateParts(from).day);
  // Only a locale that writes the day first and bare can leave the month to the end.
  const sameMonth =
    calendarMonthOf(from) === calendarMonthOf(to) && start.startsWith(`${day} `);
  return `${sameMonth ? day : start} ${joiner} ${end}`;
}

export function waitlistStayRange(checkIn: Date, checkOut: Date, format: ClubDateFormat): string {
  return daysJoined(
    calendarDateOfDateOnlyInstant(checkIn),
    calendarDateOfDateOnlyInstant(checkOut),
    "to",
    format,
  );
}

/** "The night of 1 September has passed", or null when the whole stay is still to come. */
export function waitlistNightsPassed(
  { requestedCheckIn, checkIn, today }: WaitlistStayDates,
  format: ClubDateFormat,
): string | null {
  if (!requestedCheckIn || requestedCheckIn.getTime() >= checkIn.getTime()) return null;
  const later = laterStart(checkIn, today, format);
  if (later) return later;
  const first = calendarDateOfDateOnlyInstant(requestedCheckIn);
  const last = addCalendarDays(calendarDateOfDateOnlyInstant(checkIn), -1);
  const passed = countWaitlistNights(requestedCheckIn, checkIn);
  if (passed === 1) return `The night of ${formatClubLongDayMonth(first, format)} has passed`;
  return `The nights of ${daysJoined(first, last, passed === 2 ? "and" : "to", format)} have passed`;
}

function countWaitlistNights(checkIn: Date, checkOut: Date): number {
  return countClubNights(
    calendarDateOfDateOnlyInstant(checkIn),
    calendarDateOfDateOnlyInstant(checkOut),
  );
}

/**
 * "You asked for 1 to 4 September. The night of 1 September has passed, so this
 * offer is for the nights left." Null when the whole stay is still to come. No
 * count: these dates do not say whether the party has a gap in its nights.
 */
export function waitlistNightsPassedNote(
  stay: WaitlistStayDates,
  format: ClubDateFormat,
): string | null {
  const passed = waitlistNightsPassed(stay, format);
  if (passed === null || !stay.requestedCheckIn) return null;
  const left = countWaitlistNights(stay.checkIn, stay.checkOut) === 1 ? "night" : "nights";
  return (
    `You asked for ${waitlistStayRange(stay.requestedCheckIn, stay.checkOut, format)}. ` +
    (laterStart(stay.checkIn, stay.today, format) ? `${passed}.` : `${passed}, so this offer is for the ${left} left.`)
  );
}

/**
 * What the approval email adds when approving took nights or guests off a stay
 * from the waitlist: "The night of 1 September has passed, so your booking is now
 * for 2 to 4 September, for $100.00." `requestedCheckIn` here is the check-in the
 * booking had until the approval. Null when nothing came off.
 */
export function waitlistApprovedStayNote(
  stay: WaitlistStayDates & { priceCents: number; removedGuestCount: number },
  format: ClubFormat,
): string | null {
  const passed = waitlistNightsPassed(stay, format);
  const terms = `for ${waitlistStayRange(stay.checkIn, stay.checkOut, format)}, for ${formatCents(stay.priceCents, format)}.`;
  const later = laterStart(stay.checkIn, stay.today, format, "Your booking now starts");
  return [
    passed && (later ? `${later}. It is ${terms}` : `${passed}, so your booking is now ${terms}`),
    departedGuestsNote(stay.removedGuestCount),
  ].filter(Boolean).join(" ") || null;
}
