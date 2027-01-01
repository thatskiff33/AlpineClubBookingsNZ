import type { Booking, BookingGuest } from "@prisma/client";
import { bookingOwner } from "@/lib/booking-owner";
import { clubFinancialYearEndMonth } from "@/lib/financial-year-server";
import { loadMemberGuestReplacementPolicy } from "@/lib/member-guest-add-policy";
import { peekSubscriptionLockoutMode } from "@/lib/member-subscription-eligibility";
import { prisma } from "@/lib/prisma";
import { resolveWaitlistMinimumStayBasis } from "@/lib/waitlist-minimum-stay-policy";
import { waitlistStayLeft } from "@/lib/waitlist-nights-left";
import { waitlistStayRefusal } from "@/lib/waitlist-stay-refusal";

type Entry = Pick<Booking, "id" | "status" | "memberId" | "createdById" | "checkIn" | "checkOut" | "waitlistRequestedCheckIn"> & {
  guests: Array<Pick<BookingGuest, "stayStart" | "stayEnd" | "isMember" | "memberId" | "consentStatus"> & {
    nights: { stayDate: Date }[];
  }>;
};

export async function waitlistOfferBlocked(entries: readonly Entry[], today: Date) {
  const notes = new Map<string, string[]>();
  const waiting = new Map(entries.filter(entry => entry.status === "WAITLISTED").map(entry => [entry.id, entry]));
  if (!waiting.size) return notes;

  const lodge = { select: { id: true, name: true, active: true } } as const;
  const targets = await prisma.booking.findMany({
    where: { id: { in: [...waiting.keys()] }, status: "WAITLISTED" },
    select: { id: true, lodge, waitlistAlternateLodges: { select: { lodge } } },
  });
  const [settings, activePolicies, mode, yearEndMonth, memberGuestPolicy] = await Promise.all([
    prisma.waitlistMinimumStayPolicy.findMany({ select: { scopeKey: true, basis: true } }),
    prisma.minimumStayPolicy.findMany({ where: { active: true } }),
    peekSubscriptionLockoutMode(), clubFinancialYearEndMonth(), loadMemberGuestReplacementPolicy(),
  ]);
  for (const target of targets) {
    const entry = waiting.get(target.id)!;
    const stay = waitlistStayLeft(entry, today);
    if (!stay) continue;
    const reasons: string[] = [];
    for (const choice of [target.lodge, ...target.waitlistAlternateLodges.map(row => row.lodge)]) {
      if (!choice.active) continue;
      const decision = await waitlistStayRefusal(prisma, {
        lodgeId: choice.id, cross: choice.id !== target.lodge.id, createdById: entry.createdById,
        ownerMemberId: bookingOwner(entry).memberId, stay, mode, yearEndMonth, memberGuestPolicy,
        basis: resolveWaitlistMinimumStayBasis(settings, choice.id).basis, activePolicies,
      });
      if (decision.kind === "OK") continue;
      const reason = decision.kind === "MINIMUM_STAY"
        ? "This stay is shorter than the lodge’s minimum."
        : "This booking needs a paid-up adult member staying with the party.";
      reasons.push(`${choice.name}: ${reason}`);
    }
    if (reasons.length) notes.set(entry.id, reasons);
  }
  return notes;
}
