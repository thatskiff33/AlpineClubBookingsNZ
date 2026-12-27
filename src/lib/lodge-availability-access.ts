import "server-only";

import type { Session } from "next-auth";
import { NextResponse } from "next/server";

import { hasAdminAreaAccess } from "@/lib/admin-permissions";
import { isMemberEligibleToBookLodge, LODGE_BOOKING_REFUSED_MESSAGE } from "@/lib/lodge-access";
import { memberOnlySessionUser } from "@/lib/mcp-connection-request";
import { prisma } from "@/lib/prisma";

/**
 * The 403 for a signed-in user who may not read `lodgeId`'s free beds, or null
 * when they may. The one rule for the month read (`/api/availability`) and the
 * stay check (`/api/availability/check`).
 *
 * A BOOKING_RESTRICTION-ed member must not read a forbidden lodge's
 * availability, mirroring the booking create path (assertMemberMayBookLodge).
 * That path waives it for a booking made on someone's behalf. These reads
 * cannot tell whom the stay is for, and the booking desk needs both, so anyone
 * who can view bookings is answered: they see every lodge's occupancy already.
 * An AI app connection acts as the member only (`INV-MCP-006`), so it is still
 * refused. The officer's own booking is still refused by the quote and the
 * create, which do not use this.
 */
export async function refuseRestrictedLodgeAvailability(
  request: Request,
  sessionUser: Session["user"],
  lodgeId: string,
): Promise<NextResponse | null> {
  const user = memberOnlySessionUser(request, sessionUser);
  if (hasAdminAreaAccess(user, { area: "bookings", level: "view" })) return null;
  if (await isMemberEligibleToBookLodge(prisma, user.id, lodgeId)) return null;
  return NextResponse.json({ error: LODGE_BOOKING_REFUSED_MESSAGE }, { status: 403 });
}
