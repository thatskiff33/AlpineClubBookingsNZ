/**
 * What a MEMBER is told when a read or write on their own pages is refused with
 * nothing better than the bare word "Forbidden" (#5347). A member holds no
 * admin role, so these never say "your admin role": the shared admin sentences
 * (`ADMIN_FORBIDDEN_SAVE_REASON`, the cards' view-forbidden copy) are wrong for
 * them. A refusal that carries its own sentence ("Account is deactivated",
 * "Password change required") keeps it; these are only for the bare one.
 */

/** What a member can do about an access refusal no role would fix. */
const SIGN_IN_AGAIN = "Sign out and back in, or contact the club if this keeps happening.";

/**
 * The profile's Account Activity timeline. `GET /api/member/audit-log` answers
 * the signed-in member's own rows only and sends a worded 403 for every refusal
 * it makes, so a bare one is a proxy's or a stale session's, and the member
 * cannot fix it by asking for a role.
 */
export const MEMBER_ACTIVITY_VIEW_FORBIDDEN =
  `Your account activity could not be shown because access was refused. ${SIGN_IN_AGAIN}`;

/**
 * The rooms to choose from, refused with a bare 403. The member route answers
 * that only for a booking the member does not own, but the page that shows the
 * picker already checked the owner, so a signed-in session has changed since.
 */
export const MEMBER_ROOM_OPTIONS_FORBIDDEN =
  `The rooms to choose from could not be shown because access was refused. ${SIGN_IN_AGAIN}`;

/**
 * A room request the server refused as not the member's to change. The member
 * route (`PUT` or `DELETE /api/bookings/[id]/requested-room`) answers a bare
 * "Forbidden" 403 when the signed-in member does not own the booking
 * (`writeRequestedRoom` in `src/lib/requested-room-write.ts`).
 */
export const MEMBER_ROOM_REQUEST_NOT_YOURS =
  "Your room request was not saved. Only the member who made this booking can change its room request.";

/**
 * A calendar event refused with a bare 403 on the member calendar, which only
 * adds events. `POST /api/calendar/events` lets in active committee members and
 * officers with Lodge edit (`canManageCalendarEvents`), and the page checked
 * that when it opened, so the committee role or access has changed since.
 */
export const MEMBER_CALENDAR_CHANGE_FORBIDDEN =
  "The calendar was not changed. Only committee members and lodge officers can add events to it.";

/** The meeting link, which `POST /api/calendar/events/[id]/join` gives the same people. */
export const MEMBER_MEETING_JOIN_FORBIDDEN =
  "The meeting was not opened. Only committee members and lodge officers can open a meeting from the calendar.";

/**
 * The member's own profile photo. `POST` and `DELETE /api/members/[id]/photo`
 * let a member change their own, so a bare 403 on it is a proxy's, or the
 * sign-in has changed to somebody else since the page opened.
 */
export const MEMBER_PHOTO_CHANGE_FORBIDDEN =
  `Your photo was not changed because access was refused. ${SIGN_IN_AGAIN}`;

/**
 * A change to the member's own booking: its notes, arrival time, cancellation,
 * deletion, draft confirmation or switch to Internet Banking, and opening it as
 * a group or changing who can join. A bare 403 from those routes is only for
 * somebody who does not own the booking, or a proxy's, and the page checked the
 * owner when it opened, so the sign-in has changed since.
 */
export const MEMBER_BOOKING_CHANGE_FORBIDDEN =
  `Your booking was not changed because access was refused. ${SIGN_IN_AGAIN}`;

/** The refund figures shown before a member cancels, refused the same way. */
export const MEMBER_CANCEL_PREVIEW_FORBIDDEN =
  `The cancellation details could not be shown because access was refused. ${SIGN_IN_AGAIN}`;

/** The estimated price of the guests a member is asking the club to add, refused the same way. */
export const MEMBER_CHANGE_ESTIMATE_FORBIDDEN =
  `The price could not be worked out because access was refused. ${SIGN_IN_AGAIN}`;

/**
 * A refund appeal, a change request or a booking-rule exception request, which
 * ask the club for something and change nothing themselves.
 */
export const MEMBER_REQUEST_FORBIDDEN =
  `Your request was not sent because access was refused. ${SIGN_IN_AGAIN}`;

/**
 * An organiser settling their group's combined bill. The same request is also how
 * the card asks about a payment just made, so this never says nothing was paid.
 */
export const MEMBER_GROUP_SETTLE_FORBIDDEN =
  `Your group's bill could not be checked because access was refused. ${SIGN_IN_AGAIN}`;
