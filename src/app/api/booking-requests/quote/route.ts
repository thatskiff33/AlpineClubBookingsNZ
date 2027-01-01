import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { assessPlannedParty } from "@/lib/adult-supervision-party";
import { plannedSupervisionGuests } from "@/lib/booking-create-guests";
import {
  assertRequestedLodgeActive,
  bookingRequestGuestSchema,
  BookingRequestError,
  calculateIndicativeNonMemberPriceCents,
  getBookingRequestSettings,
} from "@/lib/booking-request";
import { getDefaultLodgeCapacity, getLodgeCapacity } from "@/lib/lodge-capacity";
import { applyRateLimit, rateLimiters } from "@/lib/rate-limit";
import { parsedDateOnlySchema } from "@/lib/date-only-schema";
import { lodgeGuestLimitMessage } from "@/lib/lodge-booking-readiness";
import { parseJsonRequestBody } from "@/lib/api-json";
import { BOOKING_HORIZON_DAYS } from "@/lib/booking-horizon";
import { countNightsDateOnly } from "@/lib/date-only";
import { prisma } from "@/lib/prisma";

const quoteSchema = z.object({
  checkIn: parsedDateOnlySchema,
  checkOut: parsedDateOnlySchema,
  // Lodge the stay is requested at; omitted prices the club's default lodge.
  lodgeId: z.string().min(1).optional(),
  guests: z.array(bookingRequestGuestSchema).min(1).max(200),
});

/**
 * Public indicative pricing quote for the non-member booking request form.
 * Only returns a price when the admin has enabled "show pricing to
 * non-members" — otherwise the form must submit as a Request for Price.
 *
 * Either way it answers the nights a child has no adult (`INV-HOST-061`): dates
 * only, and information only, because the request can still be sent.
 */
export async function POST(request: NextRequest) {
  const rateLimited = await applyRateLimit(rateLimiters.bookingQuery, request);
  if (rateLimited) return rateLimited;

  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON payload",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = quoteSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten().fieldErrors },
      { status: 422 }
    );
  }

  const { checkIn, checkOut, guests } = parsed.data;

  if (checkOut <= checkIn) {
    return NextResponse.json({ error: "Check-out must be after check-in" }, { status: 400 });
  }
  // Before any night is listed: anybody can ask, and a mistyped year lists millions for each child.
  if (countNightsDateOnly(checkIn, checkOut) > BOOKING_HORIZON_DAYS) {
    return NextResponse.json({ error: `A stay longer than ${BOOKING_HORIZON_DAYS} nights cannot be quoted` }, { status: 400 });
  }

  try {
    // A provided lodgeId must name an ACTIVE lodge (400 otherwise); omitted
    // prices against the club's default lodge.
    const lodgeId = await assertRequestedLodgeActive(parsed.data.lodgeId);

    const lodgeCapacity = lodgeId
      ? await getLodgeCapacity(lodgeId)
      : await getDefaultLodgeCapacity();
    if (guests.length > lodgeCapacity) {
      return NextResponse.json(
        { error: lodgeGuestLimitMessage(lodgeCapacity, (limit) => `A booking request cannot exceed ${limit} guests`) },
        { status: 400 }
      );
    }

    // The public form links nobody, so the age typed is the only one there is.
    const unlinked = guests.map((guest) => ({ ...guest, member: null }));
    const [settings, { nights: uncoveredNights }] = await Promise.all([
      getBookingRequestSettings(),
      assessPlannedParty(prisma, lodgeId, plannedSupervisionGuests(unlinked), { checkIn, checkOut }),
    ]);
    if (!settings.showPricingToNonMembers) {
      return NextResponse.json({ showPricing: false, indicativePriceCents: null, uncoveredNights });
    }

    const indicativePriceCents = await calculateIndicativeNonMemberPriceCents({
      checkIn,
      checkOut,
      guests,
      lodgeId,
    });

    return NextResponse.json({ showPricing: true, indicativePriceCents, uncoveredNights });
  } catch (err) {
    if (err instanceof BookingRequestError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    throw err;
  }
}
