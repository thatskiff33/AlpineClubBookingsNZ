import { hashActionToken, isActionTokenFormat } from "@/lib/action-tokens";
import { parseNonMemberJoinGuests } from "@/lib/group-booking";
import { assessJoiningParty } from "@/lib/group-join-supervision";
import { getDefaultLodgeId } from "@/lib/lodges";
import { prisma } from "@/lib/prisma";

/**
 * The dates the confirm page tells a sign-up about before they press Confirm
 * (`INV-HOST-060`): only for a link still live and unused, and never whose they are.
 * The confirm judges the saved booking again.
 */
export async function resolveGroupJoinVerificationNights(token: string): Promise<string[]> {
  if (!isActionTokenFormat(token)) return [];
  const join = await prisma.groupBookingJoin.findUnique({
    where: { verificationTokenHash: hashActionToken(token) },
    select: {
      isMember: true,
      bookingId: true,
      verificationTokenExpiresAt: true,
      guestsSnapshot: true,
      groupBooking: {
        select: { organiserBooking: { select: { checkIn: true, checkOut: true, lodgeId: true } } },
      },
    },
  });
  if (
    !join ||
    join.isMember ||
    join.bookingId ||
    !join.verificationTokenExpiresAt ||
    join.verificationTokenExpiresAt.getTime() < Date.now()
  ) {
    return [];
  }
  const { organiserBooking } = join.groupBooking;
  const guests = parseNonMemberJoinGuests(join.guestsSnapshot);
  const lodgeId = organiserBooking.lodgeId ?? (await getDefaultLodgeId(prisma));
  return (await assessJoiningParty(lodgeId, guests, organiserBooking)).nights;
}
