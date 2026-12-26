import { NextRequest, NextResponse } from "next/server";
import { checkCapacity, getLodgeCapacity } from "@/lib/capacity";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { hasAdminAreaAccess } from "@/lib/admin-permissions";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { isMemberEligibleToBookLodge } from "@/lib/lodge-access";
import { getDefaultLodgeId } from "@/lib/lodges";
import { formatDateOnly } from "@/lib/date-only";
import { availabilityCheckQuerySchema } from "@/lib/booking-stay-check-query";
import { STAY_AVAILABILITY_CONNECTION_SHAPE } from "@/lib/connection-shapes-bookings";
import { connectionJson, memberOnlySessionUser } from "@/lib/mcp-connection-request";

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const inactiveResponse = await requireActiveSessionUser(session.user.id);
  if (inactiveResponse) {
    return inactiveResponse;
  }

  const parsed = availabilityCheckQuerySchema.safeParse({
    checkIn: request.nextUrl.searchParams.get("checkIn"),
    checkOut: request.nextUrl.searchParams.get("checkOut"),
    lodgeId: request.nextUrl.searchParams.get("lodgeId") ?? undefined,
  });

  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid query parameters", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { checkIn, checkOut, lodgeId: requestedLodgeId } = parsed.data;

  if (checkOut <= checkIn) {
    return NextResponse.json({ error: "checkOut must be after checkIn" }, { status: 400 });
  }

  let lodgeId: string;
  if (requestedLodgeId) {
    const lodge = await prisma.lodge.findUnique({
      where: { id: requestedLodgeId },
      select: { id: true, active: true },
    });
    if (!lodge || !lodge.active) {
      return NextResponse.json({ error: "Unknown or inactive lodgeId" }, { status: 400 });
    }
    lodgeId = lodge.id;
  } else {
    lodgeId = await getDefaultLodgeId(prisma);
  }

  // A BOOKING_RESTRICTION-ed member must not read a forbidden lodge's
  // availability, mirroring the booking create path (assertMemberMayBookLodge).
  // That path waives it for a booking made on someone's behalf. This read cannot
  // tell whom the stay is for, and the booking desk cannot go past the dates
  // without it (ALP-1184), so anyone who can view bookings is answered: they see
  // every lodge's occupancy already. Their own booking is still refused by the
  // quote and the create.
  const user = memberOnlySessionUser(request, session.user);
  if (
    !hasAdminAreaAccess(user, { area: "bookings", level: "view" }) &&
    !(await isMemberEligibleToBookLodge(prisma, session.user.id, lodgeId))
  ) {
    return NextResponse.json(
      { error: "This member cannot book the selected lodge." },
      { status: 403 }
    );
  }

  // The asking member is passed as the party (#3817 review): a ticked custodian
  // booking themselves takes the one space their tick already holds
  // (`INV-DATE-030`), so without this the member wizard would read that night as
  // full and steer them to the waitlist. ADVISORY ONLY — the booking's own
  // admission passes its real party and decides. When the member books only for
  // others, or an admin books on behalf of someone else through this route,
  // the figure can show one space more (or, for a custodian booked by an
  // admin, one fewer) than the admission will; the admission is the authority.
  const [result, lodgeCapacity] = await Promise.all([
    checkCapacity(lodgeId, checkIn, checkOut, 1, undefined, undefined, [
      session.user.id,
    ]),
    getLodgeCapacity(lodgeId),
  ]);

  // Also the AI app action `check_stay_availability` (ALP-794), which is sent
  // the same figures through its allow-list.
  return connectionJson(request, {
    // The SELECTED lodge's effective capacity (#2930). Sent explicitly because
    // every client of this route needs the denominator and the alternative is
    // the club-identity figure, which is one lodge's number used for all of
    // them: a capped or secondary lodge then renders free-bed counts and
    // fullness against the wrong ceiling. `getLodgeCapacity` is the one
    // resolver (`INV-CAP-003`) and this is the same value `checkCapacity`
    // computed its own `availableBeds` from, so the two cannot disagree.
    //
    // It discloses nothing a member could not already derive: the #155 payload
    // contract makes `occupiedBeds + availableBeds === lodgeCapacity` true on
    // EVERY night including a held one, which is exactly why the derivation is
    // safe and why stating it is too.
    lodgeCapacity,
    minAvailable: result.minAvailable,
    // `wholeLodgeHeld` is deliberately NOT projected. `checkCapacity` has
    // already pinned a held night to a full lodge at zero available beds
    // (`INV-CAP-021`, `INV-CAP-038`, ADR-001 decision 6), so what a member
    // reads here is byte-identical for a held night and a genuinely full one.
    // Adding the flag would hand back the distinction the pin exists to remove.
    nightDetails: result.nightDetails.map((n) => ({
      date: formatDateOnly(n.date),
      occupiedBeds: n.occupiedBeds,
      availableBeds: n.availableBeds,
    })),
  }, STAY_AVAILABILITY_CONNECTION_SHAPE);
}
