import { hashActionToken, isActionTokenFormat } from "@/lib/action-tokens";
import { parseNonMemberJoinGuests } from "@/lib/group-booking";
import type { GroupJoinStanding } from "@/lib/group-join-standing";
import { assessJoiningParty, readJoinStanding } from "@/lib/group-join-supervision";
import { getDefaultLodgeId } from "@/lib/lodges";
import { prisma } from "@/lib/prisma";

/** What the confirm page says on opening: where a used link's booking stands, or the dates to show first. */
export interface GroupJoinLinkState {
  standing: GroupJoinStanding | null;
  noAdultNights: string[];
}

const NOTHING_TO_SAY: GroupJoinLinkState = { standing: null, noAdultNights: [] };

/**
 * `INV-HOST-060`. The dates are for a link still live and unused, and never say whose
 * they are; the confirm judges the saved booking again. A used link says where its
 * booking stands, as pressing Confirm would, so it promises no payment that is not due.
 */
export async function resolveGroupJoinLinkState(token: string): Promise<GroupJoinLinkState> {
  if (!isActionTokenFormat(token)) return NOTHING_TO_SAY;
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
  if (!join || join.isMember) return NOTHING_TO_SAY;
  if (join.bookingId) return { ...NOTHING_TO_SAY, standing: await readJoinStanding(join.bookingId) };
  if (
    !join.verificationTokenExpiresAt ||
    join.verificationTokenExpiresAt.getTime() < Date.now()
  ) {
    return NOTHING_TO_SAY;
  }
  const { organiserBooking } = join.groupBooking;
  const guests = parseNonMemberJoinGuests(join.guestsSnapshot);
  const lodgeId = organiserBooking.lodgeId ?? (await getDefaultLodgeId(prisma));
  return { standing: null, noAdultNights: (await assessJoiningParty(lodgeId, guests, organiserBooking)).nights };
}
