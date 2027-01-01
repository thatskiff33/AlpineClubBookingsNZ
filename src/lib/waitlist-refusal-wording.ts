/**
 * The words for a lodge that cannot offer a waiting member a place
 * (`INV-CAP-046`, `INV-CAP-047`), shared by the booking page, the officers'
 * Waitlist page and the member's email. Pure, so the browser can use it. None of
 * it says whose subscription is unpaid.
 */
import type { ClubDateFormat } from "@/lib/club-time";
import { waitlistStayRange } from "@/lib/waitlist-nights-passed-wording";

/** A rule `waitlistStayRefusal` refuses by, with what the words need. The codes are stored on `WaitlistRefusalReceipt`: never rename one. */
export type WaitlistRefusedRule =
  /** The longest minimum the stay falls short of. */
  | { code: "MINIMUM_STAY"; minimumNights: number }
  /** `askedAgain`: an invited member would be asked again there, so does not count yet (`INV-GUEST-021`). */
  | { code: "PAID_UP_ADULT"; askedAgain: boolean };
export type WaitlistRefusalCode = WaitlistRefusedRule["code"];

export function waitlistPaidUpAdultReason({ askedAgain }: { askedAgain: boolean }): string {
  const reason = "this booking needs a paid-up adult member staying with the party.";
  return askedAgain ? `${reason} An invited member does not count until they agree to stay at this lodge.` : reason;
}

/** What a waiting member can do about it. */
export const WAITLIST_REFUSAL_NEXT_STEP =
  "You keep your place in the queue. To change your dates or your party, ask a booking officer.";

/**
 * The email's one sentence of fact: the lodge, the dates and the rule. An edited
 * email must keep it whole, and the email retry job compares a stored copy with
 * it, so everything that can go out of date is in here. The minimum is not tied to
 * the dates shown: the rule can count a night that has passed (`INV-CAP-044`).
 */
export function waitlistRefusalNote(
  { lodgeName, rule, checkIn, checkOut }: { lodgeName: string; rule: WaitlistRefusedRule; checkIn: Date; checkOut: Date },
  format: ClubDateFormat,
): string {
  const why = rule.code === "MINIMUM_STAY"
    ? `its minimum stay is ${rule.minimumNights} nights, and yours is shorter.`
    : waitlistPaidUpAdultReason(rule);
  return `${lodgeName} cannot offer you a place for ${waitlistStayRange(checkIn, checkOut, format)}: ${why}`;
}
