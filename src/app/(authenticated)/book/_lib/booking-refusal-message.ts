import { apiErrorMessageFromBody } from "@/lib/api-error-message";
import { GUEST_MEMBER_NOT_ALLOWED_CODE, MEMBER_GUEST_NOT_ADDABLE_CODE } from "@/lib/booking-guests";
import { MEMBER_GUEST_CROSS_FAMILY_REFUSAL_MESSAGE } from "@/lib/member-guest-refusal";

/** What a refusal with this code says when the server sent no sentence of its own. */
const UNWORDED: Record<string, string> = {
  [MEMBER_GUEST_NOT_ADDABLE_CODE]: MEMBER_GUEST_CROSS_FAMILY_REFUSAL_MESSAGE,
  GUEST_PROFILE_REQUIRED: "Some member guests need their details completed or confirmed before booking.",
  BOOKING_MEMBER_NIGHT_CONFLICT: "Someone in this party is already booked on one or more of these nights.",
};

/**
 * The one sentence a refused quote or booking is told in, whether it is shown in
 * the wizard's error box or, once the booking on the page has changed, as being
 * about the earlier one (ALP-1163).
 */
export function bookingRefusalMessage(data: Record<string, unknown>, fallback: string): string {
  if (data.code === GUEST_MEMBER_NOT_ALLOWED_CODE) {
    // MEDIUM-4. The club turned the member-guest module off between this page
    // loading and the booker submitting (or a client sent a member id it was
    // never offered). The server's refusal is `"Invalid guest member
    // reference"` — deliberately byte-for-byte what it was before the feature
    // existed, which MG2 pins by test — so it is a developer-facing string
    // that must not be shown to a member. The code is what lets the wizard say
    // something a person can act on without the server changing its wording.
    return "One of the members on this booking can't be added any more. Refresh the page and try again — if it keeps happening, ask the club.";
  }
  return apiErrorMessageFromBody(data, UNWORDED[String(data.code)] ?? fallback);
}
