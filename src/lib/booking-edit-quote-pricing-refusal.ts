import { NextResponse } from "@/lib/member-booking-reply";

import { NegativeEditedHeadlineError } from "@/lib/edit-night-valuation";
import { missingNightlyRateResponse } from "@/lib/missing-nightly-rate-response";

/**
 * What both pricing passes of the edit quote answer the same way: an edit that
 * would carry a frozen headline below zero, in the words the save refuses it
 * with, and a guest-night with no rate. Null for anything else, which each pass
 * answers itself.
 */
export function editQuotePricingRefusalResponse(
  error: unknown,
  { forOfficer }: { readonly forOfficer: boolean },
): NextResponse | null {
  if (error instanceof NegativeEditedHeadlineError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return missingNightlyRateResponse(error, "Booking edit quote refused: no nightly rate", { forOfficer });
}
