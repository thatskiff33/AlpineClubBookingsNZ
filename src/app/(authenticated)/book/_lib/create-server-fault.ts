import { writeOutcomeSentence } from "@/hooks/refused-write";
import { unconfirmedServerWriteMessage } from "@/lib/unverified-write-copy";

/** Where the member finds out whether a wizard write landed (#4942). */
export const CHECK_MY_BOOKINGS = "Open My Bookings to check before trying again.";

/** What each wizard write may have done, read as "whether {outcome}". */
export const BOOKING_WRITE_OUTCOME = {
  create: "your booking was created",
  waitlist: "you were added to the waitlist or booked",
  draft: "your draft was saved",
} as const;
export type BookingWrite = keyof typeof BOOKING_WRITE_OUTCOME;

/**
 * The sentence for a wizard write the server answered with a fault, or `null`
 * for any other status, whose reply is worded as before (ALP-1082). A 500 can
 * follow the commit, so its "Failed to create booking" must not reach a member,
 * who would press again and book twice. `contended` keeps the busy 503's own
 * "Nothing was saved, so please try again in a moment", unless an earlier press
 * with the same key never got its reply (`earlierReplyMissing`): that press may
 * have been saved, so the reassurance would be wrong (`INV-PAY-181`).
 */
export function createServerFault(
  write: BookingWrite,
  status: number,
  body: unknown,
  earlierReplyMissing = false,
): string | null {
  if (status < 500) return null;
  const unconfirmed = unconfirmedServerWriteMessage(BOOKING_WRITE_OUTCOME[write], CHECK_MY_BOOKINGS);
  // A fault never reads `failed`; the type asks for it, so it gets the honest sentence too.
  return writeOutcomeSentence(status, body, { failed: unconfirmed, unconfirmed, contended: !earlierReplyMissing });
}
