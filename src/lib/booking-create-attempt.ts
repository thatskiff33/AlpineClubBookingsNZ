import { z } from "zod";

/**
 * One press of a create button, as the page and `POST /api/bookings` both see it
 * (ALP-1093, `INV-PAY-182`): what the page sends, the two refusals a repeat can
 * get, their wording, and when a page's key is finished with. The server half is
 * `booking-create-replay.ts`. Browser-safe: this module reaches no server code.
 */

/**
 * `key` names the press. `quotedPriceCents` and `useCredit` are what the page
 * was showing; the server only compares them with the first press, and never
 * prices from them. The price has no floor: refusing an odd one here would refuse
 * the booking over a figure nothing is charged from.
 */
export const bookingAttemptSchema = z.object({
  key: z.string().uuid(),
  quotedPriceCents: z.number().int().optional(),
  useCredit: z.boolean().optional(),
});
export type BookingAttemptInput = z.infer<typeof bookingAttemptSchema>;

/** An earlier press with this key asked for something else. */
export const BOOKING_ATTEMPT_DIFFERENT_CODE = "BOOKING_ATTEMPT_DIFFERENT";
/** The booking an earlier press made is cancelled, removed or changed since. */
export const BOOKING_ATTEMPT_ENDED_CODE = "BOOKING_ATTEMPT_ENDED";
/** The create's busy 503: its transaction rolled back, so this press saved nothing. */
export const BOOKING_CREATE_CONTENDED_CODE = "BOOKING_CREATE_CONTENDED";

/** What a 200 answer to a repeated press carries beside the booking. */
export interface BookingReplay {
  /** What the booking owes now, for the pay step; 0 once nothing is owed. */
  amountOwedCents: number;
  /** The first press already opened the booking as a Group Trip. */
  hasGroup: boolean;
}

/** The booking a create route saved, or found from the first press. */
export interface SavedBookingReply {
  id: string;
  status: string;
  /** Set when an earlier press made the booking. */
  replay?: BookingReplay;
}

export type BookingAttemptEnd = "cancelled" | "removed" | "changed";

/** The button beside a refusal that names a booking, as its sentence calls it. */
export const OPEN_EARLIER_BOOKING = "Open that booking";
const OPEN_OR_PRESS_AGAIN = `${OPEN_EARLIER_BOOKING} to check it, or press again to make a separate booking.`;

/** What the first press did, by where its booking stands now. */
function whatThePressDid(status: string): string {
  if (status === "DRAFT") return "saved a draft";
  return status === "WAITLISTED" || status === "WAITLIST_OFFERED" ? "joined the waitlist" : "made a booking";
}

/**
 * `stay` is the first booking's own dates, worded for the club. `bookedFor` is its
 * member's name, given only to an officer booking for somebody.
 */
export function differentAttemptMessage(status: string, stay: string, bookedFor: string | null = null): string {
  const did = bookedFor ? `${whatThePressDid(status)} in ${bookedFor}'s name` : whatThePressDid(status);
  return `An earlier press on this page already ${did} for ${stay}. This press was for something different, or at a different price. Nothing new was booked. ${OPEN_OR_PRESS_AGAIN}`;
}

/** `bookedFor` as above. */
export function endedAttemptMessage(how: BookingAttemptEnd, bookedFor: string | null = null): string {
  const next = how === "changed" ? OPEN_OR_PRESS_AGAIN : "Press again to make a new one.";
  return `An earlier press on this page went through, but what it made${bookedFor ? ` in ${bookedFor}'s name` : ""} has since been ${how}. Nothing new was booked. ${next}`;
}

function replyField(data: unknown, field: string): unknown {
  return data !== null && typeof data === "object" ? (data as Record<string, unknown>)[field] : undefined;
}

function isAttemptRefusal(data: unknown): boolean {
  const code = replyField(data, "code");
  return code === BOOKING_ATTEMPT_DIFFERENT_CODE || code === BOOKING_ATTEMPT_ENDED_CODE;
}

/**
 * THE ONE TEST of whether a reply finishes a page's key, so its next press is a
 * new one: the server answered for this key with a booking, or refused it for
 * the booking it made. Nothing else does. A changed party, date or price keeps
 * the key, and so does any other refusal, a 503 or a lost reply: the page cannot
 * know whether the earlier press was booked, and the server can.
 */
export function replySettlesKey(reply: { status: number; data: unknown }): boolean {
  const saved = reply.status >= 200 && reply.status < 300 && typeof replyField(reply.data, "id") === "string";
  return saved || isAttemptRefusal(reply.data);
}

/**
 * Whether this press saved nothing for certain: a refusal, or the busy 503. Any
 * other server fault can follow the commit.
 */
export function replySavedNothing(reply: { status: number; data: unknown }): boolean {
  if (reply.status >= 500) return isBusyReply(reply);
  return reply.status >= 400;
}

/** The busy 503, which alone tells the person that nothing was saved. */
export function isBusyReply(reply: { status: number; data: unknown }): boolean {
  return reply.status === 503 && replyField(reply.data, "code") === BOOKING_CREATE_CONTENDED_CODE;
}

/** The booking a page offers to open, for as long as `message` is what it shows. */
export interface EarlierBooking {
  id: string;
  message: string;
}

/** The earlier booking a refused repeat may open, or null. */
export function earlierBookingFrom(data: unknown, message: string): EarlierBooking | null {
  const id = replyField(data, "bookingId");
  return isAttemptRefusal(data) && typeof id === "string" ? { id, message } : null;
}
