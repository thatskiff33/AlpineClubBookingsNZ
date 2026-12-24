/**
 * What a MEMBER is told when a read or write on their own pages is refused with
 * nothing better than the bare word "Forbidden" (#5347). A member holds no
 * admin role, so these never say "your admin role": the shared admin sentences
 * (`ADMIN_FORBIDDEN_SAVE_REASON`, the cards' view-forbidden copy) are wrong for
 * them. A refusal that carries its own sentence ("Account is deactivated",
 * "Password change required") keeps it; these are only for the bare one.
 */

/**
 * The profile's Account Activity timeline. `GET /api/member/audit-log` answers
 * the signed-in member's own rows only and sends a worded 403 for every refusal
 * it makes, so a bare one is a proxy's or a stale session's, and the member
 * cannot fix it by asking for a role.
 */
export const MEMBER_ACTIVITY_VIEW_FORBIDDEN =
  "Your account activity could not be shown because access was refused. Sign out and back in, or contact the club if this keeps happening.";

/**
 * The rooms to choose from, refused with a bare 403. The member route answers
 * that only for a booking the member does not own, but the page that shows the
 * picker already checked the owner, so a signed-in session has changed since.
 */
export const MEMBER_ROOM_OPTIONS_FORBIDDEN =
  "The rooms to choose from could not be shown because access was refused. Sign out and back in, or contact the club if this keeps happening.";

/**
 * A room request the server refused as not the member's to change. The member
 * route (`PUT` or `DELETE /api/bookings/[id]/requested-room`) answers a bare
 * "Forbidden" 403 when the signed-in member does not own the booking
 * (`writeRequestedRoom` in `src/lib/requested-room-write.ts`).
 */
export const MEMBER_ROOM_REQUEST_NOT_YOURS =
  "Your room request was not saved. Only the member who made this booking can change its room request.";
