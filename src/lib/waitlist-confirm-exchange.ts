import { parseOptionalJsonRequestBody } from "@/lib/api-json";
import { formatDateOnly } from "@/lib/date-only";
import { NextResponse } from "@/lib/member-booking-connection-reply";
import { waitlistConfirmRequestSchema } from "@/lib/waitlist-confirm-request";
import type { offerNightsChanged } from "@/lib/waitlist-offer-checks";

/** What the member sent with their accept: the check-in they were shown, if any. */
export async function readWaitlistConfirmRequest(request: Request) {
  const jsonBody = await parseOptionalJsonRequestBody(request, { whenAbsent: {} });
  if (!jsonBody.ok) return jsonBody;
  const parsed = waitlistConfirmRequestSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return {
      ok: false as const,
      response: NextResponse.json({ error: "Invalid input", details: parsed.error.flatten() }, { status: 400 }),
    };
  }
  return { ok: true as const, shownCheckIn: parsed.data.checkIn };
}

/** The nights and price the member is asked to confirm again, once a night has passed (`INV-CAP-044`). */
export function nightsChangedAnswer(
  changed: ReturnType<typeof offerNightsChanged>["nightsChanged"] | undefined,
) {
  if (!changed) return {};
  return {
    checkIn: formatDateOnly(changed.checkIn),
    checkOut: formatDateOnly(changed.checkOut),
    priceCents: changed.priceCents,
    removedGuestCount: changed.removedGuests.length,
    reviewBeforePayment: changed.reviewBeforePayment,
    // An offer at another lodge only, which an app connection cannot accept.
    ...(changed.membersAskedAgain === undefined ? {} : { membersAskedAgain: changed.membersAskedAgain }),
  };
}
