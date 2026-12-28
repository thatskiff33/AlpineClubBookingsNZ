import type { FreedBookingNights } from "@/lib/booking-edit-freed-nights";
import type { ClubFormat } from "@/lib/club-format";
import logger from "@/lib/logger";
import { processWaitlistForDates } from "@/lib/waitlist";

/**
 * Offer the bed an edit freed to the waitlist (ALP-1219).
 *
 * Call it only once the edit has committed: the pass takes the global lock and
 * the lodge keys in a transaction of its own. Call it last, in a `finally`: a
 * payment step that needs the global lock then does not wait for it, and a step
 * that throws cannot lose it. It is not awaited and a failure is
 * only logged, so it never fails a saved edit, as on the cancel and date-change
 * paths. An edit that freed nothing starts no pass.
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
