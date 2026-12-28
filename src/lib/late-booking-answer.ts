import { isMemberCancellableBookingStatus } from "@/lib/booking-cancel-eligibility";
import { canModifyBookingStatusForRole } from "@/lib/booking-edit-policy";
import { formatStayDateOrNull, type ClubDateFormat } from "@/lib/club-time";

/**
 * What a booking page says when an answer lands after the booking on it has
 * changed: one set of words for the member wizard and the booking desk
 * (`INV-SSOT-001`). `watchQuote` in `use-booking-price.ts` is the test of
 * whether an answer is late; this says it in words.
 */

/** What was pressed: Confirm, Save as Draft, Join Waitlist, or a request to a Booking Officer. */
export type BookingPressAction = "confirm" | "draft" | "waitlist" | "request";

const PRESS_WORDS: Record<BookingPressAction, { tried: string; it: string; made: string }> = {
  confirm: { tried: "make a booking", it: "booking", made: "the booking you confirmed" },
  draft: { tried: "save a draft", it: "draft", made: "the draft you saved" },
  waitlist: {
    tried: "join the waitlist",
    it: "booking",
    // The beds may have come free, so it is not always a waitlist place.
    made: "the booking you asked for when you pressed Join Waitlist",
  },
  request: { tried: "send a request to a Booking Officer", it: "request", made: "the request you sent" },
};

/**
 * A lodge night held as `yyyy-MM-dd`. A malformed one renders as itself rather
 * than throwing while the dates are still being chosen (#3511).
 */
export function formatLodgeNight(value: string | null, format: ClubDateFormat): string {
  return formatStayDateOrNull(value, format) ?? value ?? "";
}

/** "1 Aug 2026 to 3 Aug 2026 at River Lodge". A club with one lodge passes no lodge name. */
export function stayInWords(
  checkIn: string | null,
  checkOut: string | null,
  lodgeName: string | null,
  format: ClubDateFormat,
): string {
  const nights = `${formatLodgeNight(checkIn, format)} to ${formatLodgeNight(checkOut, format)}`;
  return lodgeName === null ? nights : `${nights} at ${lodgeName}`;
}

const NAME_LIST = new Intl.ListFormat("en-NZ", { type: "conjunction" });
const MOST_NAMES = 3;

/** Names, not a count: a party with one guest swapped for another is the same size. */
export function partyInWords(guests: ReadonlyArray<{ firstName: string; lastName: string }>): string {
  const names = guests.map(({ firstName, lastName }) => `${firstName} ${lastName}`.trim());
  if (names.length <= MOST_NAMES) return NAME_LIST.format(names);
  return NAME_LIST.format([...names.slice(0, MOST_NAMES - 1), `${names.length - MOST_NAMES + 1} others`]);
}

/**
 * A refusal that lands after the page has left the booking it is about. It names
 * that booking, because another may be on the page, and says the buttons act on
 * what is shown now, because `message` may ask for another press. It gives no
 * advice of its own: `message` may say to check for the booking first (`INV-PAY-182`).
 */
export function lateRefusal(message: string, action: BookingPressAction, bookedFor: string, stay: string): string {
  const { tried, it } = PRESS_WORDS[action];
  return `The page has changed since you tried to ${tried} for ${bookedFor}, ${stay}, and its buttons act on what it shows now. About that ${it}: ${message}`;
}

/** Why the buttons of the booking on the page do nothing while an earlier press is unanswered. */
export function stillWaitingForEarlier(action: BookingPressAction, bookedFor: string): string {
  return `Still waiting for an answer about the earlier ${PRESS_WORDS[action].it} for ${bookedFor}. You cannot confirm or save this one until it arrives.`;
}

/**
 * How the member gets their change onto a booking in this status, by the same
 * rules as the buttons on its page.
 */
function howToChange(status: string): string {
  if (canModifyBookingStatusForRole(status, "MEMBER")) return "choose Edit Booking on its page";
  if (isMemberCancellableBookingStatus(status)) return "choose Cancel Booking on its page, then book again";
  return "contact the club";
}

/**
 * The booking WAS made, and opens in place of the one the member had moved on
 * to. True however they left it: changed, gone back a step, or on another page.
 */
export function lateSuccess(action: BookingPressAction, bookedFor: string, stay: string, status: string): string {
  return `This is ${PRESS_WORDS[action].made} for ${bookedFor}, ${stay}. Anything you changed on the page after that is not part of it. To change it, ${howToChange(status)}.`;
}

/** A request to a Booking Officer that WAS sent, told while the page shows something else. */
export function lateRequestSent(bookedFor: string, stay: string): string {
  return `Your request to a Booking Officer for ${bookedFor}, ${stay}, was sent. Anything you changed on the page after that is not part of it. You can follow it under My booking-rule requests on My Bookings.`;
}
