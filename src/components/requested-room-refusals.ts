import { readLoadedList } from "@/hooks/loaded-reply";
import { writeForAudience, type RefusalAudience, type WriteWording } from "@/hooks/refused-write";
import { MEMBER_ROOM_OPTIONS_FORBIDDEN, MEMBER_ROOM_REQUEST_NOT_YOURS } from "@/lib/member-refusal-copy";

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
export type RoomRequestAudience = RefusalAudience;

/** The save and the clear in the editor's own words, for `sendWrite`. */
export const ROOM_REQUEST_WRITE: WriteWording = {
  failed: "Could not save your room request. Please try again.",
  outcome: "your room request was saved",
  check: "Reload the page to see what the club's records hold before trying again.",
  contended: true,
};

/** {@link ROOM_REQUEST_WRITE} for whoever is saving: a member's bare 403 has its own sentence. */
export const roomRequestWrite = (audience: RoomRequestAudience): WriteWording =>
  writeForAudience(audience, ROOM_REQUEST_WRITE, MEMBER_ROOM_REQUEST_NOT_YOURS);

export const ROOM_OPTIONS_LOAD_FAILED = "The rooms to choose from could not be loaded. Reload the page to try again.";

/** Officers reach the options through Bookings edit, not through owning the booking. */
export const ADMIN_ROOM_OPTIONS_FORBIDDEN =
  "Your admin role cannot load the rooms for this booking. Bookings edit access is required. Refresh the page to see the latest permissions.";

/**
 * The rooms from `GET /api/bookings/[id]/requested-room/options`, or the refusal
 * to show ({@link readLoadedList}): a refused or unreadable reply must not look
 * like a lodge with no rooms (#5347).
 */
export async function readRoomOptions<TRoom>(response: Response, audience: RoomRequestAudience): Promise<TRoom[]> {
  return readLoadedList<TRoom>(
    response,
    "rooms",
    ROOM_OPTIONS_LOAD_FAILED,
    audience === "admin" ? ADMIN_ROOM_OPTIONS_FORBIDDEN : MEMBER_ROOM_OPTIONS_FORBIDDEN,
  );
}
