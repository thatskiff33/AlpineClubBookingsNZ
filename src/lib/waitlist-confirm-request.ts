import { z } from "zod";

import { parsedDateOnlySchema } from "@/lib/date-only-schema";

/**
 * The body of `POST /api/bookings/[id]/waitlist-confirm`: the check-in the member
 * was looking at. When it is no longer the offer's, nothing is booked and they
 * are asked again at the nights left (`INV-CAP-044`). A caller that sends none is
 * asked again whenever a night of the stay has passed, until it sends the new one.
 */
export const waitlistConfirmRequestSchema = z.object({
  checkIn: parsedDateOnlySchema.optional(),
});
