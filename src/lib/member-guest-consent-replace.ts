/**
 * What a member guest's consent becomes when a booking is replaced by a new one
 * at another lodge (`INV-GUEST-021`): the cross-lodge waitlist accept (ADR-004)
 * books the same party afresh and cancels the waitlist entry.
 *
 * Consent is never transitive across bookings (`INV-GUEST-011`), so a yes given
 * for one lodge is asked again for the other. A question still open stays open on
 * its own deadline, a no or a lapse stays what it was, and `null` (nobody had to
 * be asked) stays null. A missing answer is never read as a yes.
 *
 * Pure but for `closeReplacedConsentRequests`, which writes through the caller's
 * transaction. The policy is read by `loadMemberGuestReplacementPolicy`, before
 * any transaction opens (`INV-LOCK-004`).
 */
import type { MemberGuestConsentStatus, Prisma } from "@prisma/client";

import type { ClubTimeZone } from "@/lib/club-time";
import type { MemberGuestConsentWritePlanEntry } from "@/lib/member-guest-add-policy";
import {
  buildMemberGuestConsentWrite,
  computeMemberGuestConsentExpiry,
  MEMBER_GUEST_CONSENT_MIN_HOLD_MS,
  type GuestWithConsent,
  type MemberGuestConsentColumns,
} from "@/lib/member-guest-consent";

/** The club's member-guest settings a replacement booking is judged by. */
export interface MemberGuestReplacementPolicy {
  /** The club asks a member before they are added (`MemberGuestSettings`). */
  approvalRequired: boolean;
  pendingHoldExpiryDays: number;
  /** The module is on, so a request can be sent and answered. */
  membersCanAnswer: boolean;
}

/** The consent a guest will hold on the new booking, from the one they hold now. */
export function consentAtAnotherLodge(
  status: MemberGuestConsentStatus | null,
  { approvalRequired }: Pick<MemberGuestReplacementPolicy, "approvalRequired">,
): MemberGuestConsentStatus | null {
  return status === "CONFIRMED" && approvalRequired ? "PENDING" : status;
}

/** A party as the new booking will hold it, for every rule that counts agreed adults. */
export function guestsAtAnotherLodge<Guest extends GuestWithConsent>(
  guests: readonly Guest[],
  policy: Pick<MemberGuestReplacementPolicy, "approvalRequired">,
): Guest[] {
  return guests.map((guest) => ({
    ...guest,
    consentStatus: consentAtAnotherLodge(guest.consentStatus, policy),
  }));
}

/**
 * Whether moving would turn a yes into a question nobody can answer: the club asks
 * first, but has switched member guests off. Such a party is not offered another
 * lodge, where the member would be paid for and never counted as coming.
 */
export function losesAgreementAtAnotherLodge(
  guests: readonly GuestWithConsent[],
  policy: MemberGuestReplacementPolicy,
): boolean {
  return !policy.membersCanAnswer && needsFreshAgreement(guests, policy);
}

/** Whether moving asks a member who had agreed to agree again. */
export function needsFreshAgreement(guests: readonly GuestWithConsent[], policy: MemberGuestReplacementPolicy): boolean {
  return guests.some(({ consentStatus }) => consentStatus !== consentAtAnotherLodge(consentStatus, policy));
}

/** Raised in the create's transaction, which rolls back; the accept answers it. */
export class MemberGuestsSwitchedOffError extends Error {}

/** Whether the new booking puts the question to any invited member. */
export function asksMembersAtAnotherLodge(
  guests: readonly GuestWithConsent[],
  policy: MemberGuestReplacementPolicy,
): boolean {
  return (
    policy.membersCanAnswer &&
    guestsAtAnotherLodge(guests, policy).some((guest) => guest.consentStatus === "PENDING")
  );
}

export interface ReplacementConsentPlan {
  /** The columns each new guest row is created with, by the row it replaces. */
  columnsByGuestId: Map<string, MemberGuestConsentColumns>;
  /** Who is asked or told once the new booking has committed. */
  entriesByMemberId: Map<string, MemberGuestConsentWritePlanEntry>;
}

/** Every consent column the new booking's guests start with, and who hears about it. */
export function planReplacementConsent({
  guests,
  policy,
  timeZone,
  now,
  bookingCheckIn,
}: {
  guests: ReadonlyArray<MemberGuestConsentColumns & { id: string; memberId: string | null }>;
  policy: MemberGuestReplacementPolicy;
  /** The club's persisted zone (`INV-CONFIG-002`). */
  timeZone: ClubTimeZone;
  now: Date;
  bookingCheckIn: Date;
}): ReplacementConsentPlan {
  const plan: ReplacementConsentPlan = { columnsByGuestId: new Map(), entriesByMemberId: new Map() };
  for (const guest of guests) {
    if (guest.consentStatus === null) continue;
    const write = replacementWrite(guest);
    plan.columnsByGuestId.set(guest.id, write.columns);
    // With the module off the request's link answers 404, so nobody is written to.
    if (write.entry && guest.memberId && policy.membersCanAnswer) {
      plan.entriesByMemberId.set(guest.memberId, { targetMemberId: guest.memberId, ...write.entry });
    }
  }
  return plan;

  function replacementWrite(guest: MemberGuestConsentColumns): {
    columns: MemberGuestConsentColumns;
    entry: Omit<MemberGuestConsentWritePlanEntry, "targetMemberId"> | null;
  } {
    if (guest.consentStatus === "CONFIRMED") {
      const { columns, notification, subState } = buildMemberGuestConsentWrite({
        scope: "BEYOND_FAMILY",
        approvalRequired: consentAtAnotherLodge(guest.consentStatus, policy) === "PENDING",
        actor: { kind: "MEMBER" },
        now,
        consentExpiresAt: computeMemberGuestConsentExpiry({
          now,
          pendingHoldExpiryDays: policy.pendingHoldExpiryDays,
          bookingCheckIn,
          timeZone,
        }),
      });
      return { columns, entry: { notification, subState } };
    }
    const stored: MemberGuestConsentColumns = {
      consentStatus: guest.consentStatus,
      consentRequestedAt: guest.consentRequestedAt,
      consentRespondedAt: guest.consentRespondedAt,
      consentRespondedByMemberId: guest.consentRespondedByMemberId,
      consentExpiresAt: guest.consentExpiresAt,
    };
    if (guest.consentStatus !== "PENDING") return { columns: stored, entry: null };
    // Same deadline, but never one already gone by the time the email lands.
    const soonest = now.getTime() + MEMBER_GUEST_CONSENT_MIN_HOLD_MS;
    return {
      columns: {
        ...stored,
        consentExpiresAt: new Date(Math.max(guest.consentExpiresAt?.getTime() ?? 0, soonest)),
      },
      entry: { notification: "CONSENT_REQUEST", subState: "AWAITING_TARGET" },
    };
  }
}

/**
 * Close the open requests on a booking the accept has just cancelled, in the same
 * transaction, so its links stop working and the nightly expiry job never picks it
 * up. Status-guarded: an answer already given stands. Tells nobody, because the
 * live booking's own request speaks to them.
 */
export async function closeReplacedConsentRequests(
  tx: Pick<Prisma.TransactionClient, "bookingGuest">,
  bookingId: string,
): Promise<void> {
  await tx.bookingGuest.updateMany({
    where: { bookingId, consentStatus: "PENDING" },
    data: { consentStatus: "EXPIRED" },
  });
}
