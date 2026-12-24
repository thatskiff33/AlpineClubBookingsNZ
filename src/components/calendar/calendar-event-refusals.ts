import { readLoadedObject } from "@/hooks/loaded-reply";
import { writeForAudience, type RefusalAudience, type WriteWording } from "@/hooks/refused-write";
import { ApiRefusalError, refusalMessageOr } from "@/lib/api-error-message";
import { MEMBER_CALENDAR_CHANGE_FORBIDDEN, MEMBER_MEETING_JOIN_FORBIDDEN } from "@/lib/member-refusal-copy";

/**
 * How the calendar event dialog words a refused or unanswered request (#5347).
 *
 * Every refusal the create, edit and delete routes send comes before anything
 * is written, so a 4xx keeps the route's sentence. A server fault or a lost
 * answer is unconfirmed, because it can follow the commit.
 *
 * None of these says a retry is safe. A create carries an `idempotencyKey` that
 * lives only as long as the dialog is open: a second Save in the same dialog
 * answers with the FIRST event, so anything typed in between is dropped without
 * a word, and after a reload a new key adds a second event.
 */
const CALENDAR_WRITES = {
  create: {
    failed: "Could not save the event. Please try again.",
    outcome: "the event was added",
    check: "Reload the calendar and look for the event before adding it again, or it may be added twice.",
  },
  edit: {
    failed: "Could not save the event. Please try again.",
    outcome: "your changes to this event were saved",
    check: "Reload the calendar and check the event before saving again.",
  },
  delete: {
    failed: "Could not delete the event. Please try again.",
    outcome: "the event was deleted",
    check: "Reload the calendar to see whether it is still there before trying again.",
  },
} satisfies Record<string, WriteWording>;

export const calendarWrite = (audience: RefusalAudience, write: keyof typeof CALENDAR_WRITES): WriteWording =>
  writeForAudience(audience, { ...CALENDAR_WRITES[write], moduleGated: true }, MEMBER_CALENDAR_CHANGE_FORBIDDEN);

export const MEETING_JOIN_FAILED = "Could not open the meeting. Please try again.";

/** The join route lets in committee members too, so Lodge edit is not the only way. */
export const ADMIN_MEETING_JOIN_FORBIDDEN =
  "You cannot open this meeting. It needs Lodge edit access or an active committee role. Refresh the page to see the latest permissions.";

/**
 * The join link for one meeting, or the reason there is none. The route saves
 * nothing but an audit row, so it is worded as a read: asking again is safe.
 */
export async function requestMeetingLink(
  eventId: string,
  audience: RefusalAudience,
): Promise<{ joinUrl: string } | { refusal: string }> {
  try {
    const { joinUrl } = await readLoadedObject(
      await fetch(`/api/calendar/events/${eventId}/join`, { method: "POST" }),
      MEETING_JOIN_FAILED,
      audience === "admin" ? ADMIN_MEETING_JOIN_FORBIDDEN : MEMBER_MEETING_JOIN_FORBIDDEN,
    );
    if (typeof joinUrl !== "string" || !joinUrl) throw new ApiRefusalError(MEETING_JOIN_FAILED);
    return { joinUrl };
  } catch (err) {
    return { refusal: refusalMessageOr(err, MEETING_JOIN_FAILED) };
  }
}
