import { wordedForbiddenRefusal } from "@/lib/api-error-message";
import type { WriteReply, WriteWording } from "@/hooks/refused-write";
import { MEMBER_ROOM_REQUEST_NOT_YOURS } from "@/lib/member-refusal-copy";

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

/** The save and the clear in the editor's own words, for `sendWrite`. */
export const ROOM_REQUEST_WRITE: WriteWording = {
  failed: "Could not save your room request. Please try again.",
  outcome: "your room request was saved",
  check: "Reload the page to see what the club's records hold before trying again.",
  contended: true,
};

/** The sentence for a save that did not come back saved: a member's 403 has its own. */
export function roomRequestRefusalMessage(
  audience: RoomRequestAudience,
  reply: Extract<WriteReply, { ok: false }>,
): string {
  return audience === "member" && reply.status === 403
    ? (wordedForbiddenRefusal(reply.body)?.message ?? MEMBER_ROOM_REQUEST_NOT_YOURS)
    : reply.message;
}
