import { wordedForbiddenRefusal } from "@/lib/api-error-message";
import { writeOutcomeSentence } from "@/hooks/refused-write";
import { MEMBER_ROOM_REQUEST_NOT_YOURS } from "@/lib/member-refusal-copy";
import { unconfirmedServerWriteMessage } from "@/lib/unverified-write-copy";

/**
 * How the requested-room editor words a refused save or clear (#5347). One
 * editor serves two routes, so the sentence follows who is using it:
 *
 *  - `admin`: `PUT` or `DELETE /api/admin/bookings/[id]/requested-room`, gated
 *    on Bookings edit. A bare 403 is the shared save reason (the admin role can
 *    view the booking but not change it).
 *  - `member`: `PUT` or `DELETE /api/bookings/[id]/requested-room`. The only
 *    bare 403 it sends is `writeRequestedRoom`'s "Forbidden" for a booking the
 *    member does not own, so it says that, never "your admin role".
 *
 * A worded 403 keeps its sentence on both. A 4xx keeps the route's sentence
 * (an unknown room, a lodge's allocation already made). Both routes answer a
 * busy transaction with the worded 503 ("nothing was saved"), which is kept.
 * Any other 5xx is unconfirmed: the write is one transaction and a connection
 * lost at commit can still reach the generic 500.
 */
export type RoomRequestAudience = "admin" | "member";

export const ROOM_REQUEST_FAILED = "Could not save your room request. Please try again.";

export const ROOM_REQUEST_RELOAD_TO_CHECK =
  "Reload the page to see what the club's records hold before trying again.";

export const ROOM_REQUEST_UNCONFIRMED = unconfirmedServerWriteMessage(
  "your room request was saved",
  ROOM_REQUEST_RELOAD_TO_CHECK,
);

export function roomRequestRefusalSentence(
  audience: RoomRequestAudience,
  status: number,
  body: unknown,
): string {
  if (audience === "member" && status === 403) {
    return wordedForbiddenRefusal(body)?.message ?? MEMBER_ROOM_REQUEST_NOT_YOURS;
  }
  return writeOutcomeSentence(status, body, {
    failed: ROOM_REQUEST_FAILED,
    unconfirmed: ROOM_REQUEST_UNCONFIRMED,
    contended: true,
  });
}
