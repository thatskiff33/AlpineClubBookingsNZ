import { z } from "zod";

/**
 * One press of a create button, as the page and `POST /api/bookings` both see it
 * (ALP-1093, `INV-PAY-181`): what the page sends, the two refusals a repeat can
 * get, their wording, and when a page's key is finished with. The server half is
 * `booking-create-replay.ts`. Browser-safe: this module reaches no server code.
 */

/**
 * `key` names the press. `quotedPriceCents` and `useCredit` are what the page
 * was showing; the server only compares them with the first press, and never
 * prices from them.
 */
export const bookingAttemptSchema = z.object({
  key: z.string().uuid(),
  quotedPriceCents: z.number().int().min(0).optional(),
  useCredit: z.boolean().optional(),
});
export type BookingAttemptInput = z.infer<typeof bookingAttemptSchema>;

/** An earlier press with this key asked for something else. */
export const BOOKING_ATTEMPT_DIFFERENT_CODE = "BOOKING_ATTEMPT_DIFFERENT";
/** The booking an earlier press made is cancelled, removed or changed since. */
export const BOOKING_ATTEMPT_ENDED_CODE = "BOOKING_ATTEMPT_ENDED";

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

/** `stay` is the first booking's own dates, worded for the club. */
export function differentAttemptMessage(stay: string): string {
  return `An earlier press on this page already made a booking for ${stay}. Its details or price differ from what this page shows now. Nothing new was booked. Open that booking to check it, or press again to make a separate booking.`;
}

export function endedAttemptMessage(how: BookingAttemptEnd): string {
  return `Your earlier press made this booking, and it has since been ${how}. Nothing new was booked. Press again to book.`;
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

/** The earlier booking a refused repeat may open, or null. */
export function earlierBookingIdFrom(data: unknown): string | null {
  const bookingId = replyField(data, "bookingId");
  return isAttemptRefusal(data) && typeof bookingId === "string" ? bookingId : null;
}
