import type { GroupPaymentMode } from "@/components/book/booking-wizard-types";

/**
 * Best-effort: opens the group so the share link is waiting on the booking page.
 * A booking that is not committed yet (a non-member hold, or an admin review)
 * can't anchor a group, so false lets the wizard tell the member instead of
 * silently dropping their choice. It never throws: the booking exists, and its
 * caller must still move on to it.
 */
export async function openGroupTrip(
  organiserBookingId: string,
  paymentMode: GroupPaymentMode,
): Promise<boolean> {
  try {
    const res = await fetch("/api/group-bookings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ organiserBookingId, paymentMode }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
