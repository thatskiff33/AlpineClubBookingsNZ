import type { FreedBookingNights } from "@/lib/booking-edit-freed-nights";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { processWaitlistForDates } from "@/lib/waitlist";

/**
 * Offer the bed an edit freed to the waitlist (ALP-1219).
 *
 * Call it only once the edit has committed: the pass takes the global lock and
 * the lodge keys in a transaction of its own. Call it after the edit's payment
 * steps, so one that needs the global lock does not wait for it, and in a
 * `finally` where one of them can throw, so a failure cannot lose it. It is not
 * awaited and its own failure is only logged, so it never fails a saved edit, as
 * on the cancel paths. An edit that freed nothing starts no pass.
 */
export function startWaitlistPassForFreedNights(
  bookingId: string,
  freed: FreedBookingNights | null | undefined,
  format: ClubFormat,
): void {
  if (!freed) return;
  processWaitlistForDates(freed, format).catch((err) =>
    logger.error({ err, bookingId }, "Failed to process waitlist after a booking edit freed a bed"),
  );
}
