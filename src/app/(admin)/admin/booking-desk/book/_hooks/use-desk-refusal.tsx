"use client";

import { useState } from "react";
import Link from "next/link";
import type { ActionFailure } from "@/hooks/use-action-failure";
import { adminHref } from "@/lib/admin-hubs";
import { earlierBookingFrom, OPEN_EARLIER_BOOKING, type EarlierBooking } from "@/lib/booking-create-attempt";

/**
 * A refused Confirm or draft in the page's error banner, and the link beside it:
 * the booking an earlier press made, or Xero setup when the admin-audience
 * `reason` of a XERO_LOCK_DATE_CHECK_FAILED 503 (#2105) says to reconnect. The
 * link shows only while its own message is the one in the banner.
 */
export function useDeskRefusal(actionFailure: ActionFailure) {
  const [refusal, setRefusal] = useState<{
    message: string;
    earlierBooking: EarlierBooking | null;
    reason: unknown;
  } | null>(null);
  const shown = refusal?.message === actionFailure.error ? refusal : null;

  function showRefusal(message: string, data: Record<string, unknown>) {
    setRefusal({ message, earlierBooking: earlierBookingFrom(data, message), reason: data.reason });
    actionFailure.fail(message);
  }

  const refusalLink = shown?.earlierBooking ? (
    <Link href={`/bookings/${shown.earlierBooking.id}`} className="font-medium underline">
      {OPEN_EARLIER_BOOKING}
    </Link>
  ) : shown?.reason === "reconnect_required" ? (
    <Link href={adminHref("xero-setup")} className="font-medium underline">
      Go to Xero setup
    </Link>
  ) : null;

  return { showRefusal, refusalLink };
}
