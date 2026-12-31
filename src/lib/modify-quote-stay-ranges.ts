import { NextResponse } from "next/server";

import { BookingGuestStayRangeValidationError } from "@/lib/booking-guest-stay-range-input";
import {
  resolveModificationStayRanges,
  type LiveGuestStayRow,
  type ResolvedModificationStayRanges,
  type StayRangeDeltaInput,
} from "@/lib/booking-modification-stay-ranges";

type PreviewStayRangeResolution<Guest extends LiveGuestStayRow> =
  | { ok: true; ranges: ResolvedModificationStayRanges<Guest> }
  | { ok: false; response: NextResponse };

/**
 * The route boundary for the shared resolver (#2563).
 *
 * The resolver raises a STRUCTURED `BookingGuestStayRangeValidationError` — the
 * same error the apply path maps to `ApiError(message, 400)` in
 * `resolveStayRangesOrApiError` — and this adapter maps that one error type onto
 * the preview route's 400 body. The message is the resolver's, verbatim, so the member
 * reads the same refusal (including the same "Guest N: ..." index) from the
 * preview and from the save; the presentation lives here and the business rule
 * lives in the resolver, in one place.
 */
export function resolveStayRangesForPreview<Guest extends LiveGuestStayRow>(args: {
  booking: { checkIn: Date; checkOut: Date };
  guests: ReadonlyArray<Guest>;
  input: StayRangeDeltaInput;
  requested: { checkIn: Date; checkOut: Date };
}): PreviewStayRangeResolution<Guest> {
  try {
    return { ok: true, ranges: resolveModificationStayRanges(args) };
  } catch (error) {
    if (error instanceof BookingGuestStayRangeValidationError) {
      return {
        ok: false,
        response: NextResponse.json({ error: error.message }, { status: 400 }),
      };
    }
    throw error;
  }
}
