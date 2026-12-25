"use client";

import { useBookingAttemptKey } from "@/hooks/use-booking-attempt-key";
import type { BookingAttemptInput } from "@/lib/booking-create-attempt";
import {
  CREATE_SERVER_UNCONFIRMED,
  DRAFT_SERVER_UNCONFIRMED,
  postBooking,
  type BookingReply,
} from "../_lib/booking-create-refusals";

/**
 * Sends the desk's Confirm and draft presses under one key (`INV-PAY-181`). The
 * key outlives a change of member: after a lost reply the server still knows
 * which booking this page made, and the officer may not. `shown` is what the
 * page was showing when the button was pressed.
 */
export function useDeskBookingPress() {
  const startPress = useBookingAttemptKey();

  return async function press(
    payload: Record<string, unknown>,
    shown: Omit<BookingAttemptInput, "key">,
    draft: boolean,
  ): Promise<BookingReply> {
    const attempt = startPress();
    const reply = await postBooking({ ...payload, attempt: { ...shown, key: attempt.key } }, draft);
    if (reply.kind === "saved") {
      attempt.answered({ status: 200, data: { id: reply.id } }, false);
      return reply;
    }
    // Status 0: the reply was lost or could not be read.
    if (reply.status === 0) return reply;
    const unconfirmed = draft ? DRAFT_SERVER_UNCONFIRMED : CREATE_SERVER_UNCONFIRMED;
    attempt.answered(reply, reply.message !== unconfirmed);
    // A busy 503 says nothing was saved, which an earlier unanswered press may have been.
    return attempt.replyMissing && reply.status === 503 ? { ...reply, message: unconfirmed } : reply;
  };
}
