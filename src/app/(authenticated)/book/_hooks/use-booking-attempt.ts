"use client";

import { useBookingAttemptKey, type AttemptKeyStore } from "@/hooks/use-booking-attempt-key";
import type { BookingAttemptInput, SavedBookingReply } from "@/lib/booking-create-attempt";
import { createServerFault, type BookingWrite } from "../_lib/create-server-fault";
import { readJsonOrNull } from "../_lib/read-json-or-null";

/**
 * What the server said. `serverFault` is the sentence for a 5xx, else null. Null
 * in place of the whole reply means it could not be read, and a lost one rejects:
 * after either, nobody knows yet whether the booking was made.
 */
type PressReply =
  | { booking: SavedBookingReply }
  | { booking: null; data: Record<string, unknown>; serverFault: string | null }
  | null;

/**
 * Sends the wizard's create, waitlist and draft presses under the one key
 * `useBookingAttemptKey` holds, kept in `store` with the member's work.
 * `shown` is what the page was showing when the button was pressed.
 */
export function useBookingAttempt(store: AttemptKeyStore) {
  const startPress = useBookingAttemptKey(store);

  return async function press(
    write: BookingWrite,
    body: Record<string, unknown>,
    shown: Omit<BookingAttemptInput, "key">,
  ): Promise<PressReply> {
    const attempt = startPress();
    const res = await fetch("/api/bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, attempt: { ...shown, key: attempt.key } }),
    });
    const data = await readJsonOrNull(res);
    // A gateway's error page, or a 200 with no booking id. Never `/bookings/undefined`.
    if (!data || (res.ok && typeof data.id !== "string")) return null;

    const serverFault = createServerFault(write, res.status, data, attempt.replyMissing);
    // Only the busy 503 keeps its own words, and it made nothing.
    attempt.answered({ status: res.status, data }, serverFault === null || serverFault === data.error);
    if (res.ok) return { booking: data as unknown as SavedBookingReply };
    return { booking: null, data, serverFault };
  };
}
