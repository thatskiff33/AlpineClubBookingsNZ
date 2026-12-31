import { formatAgeTierName } from "@/lib/age-tier-name";
import type { AgeUpEvent } from "@/lib/policies/subscription";

/** What the age-up planner (`subscription-age-up-billing.ts`) tells an officer about an age-up it cannot settle or is unsure of. */
/** A warning for the preview to raise; the billing module adds the code and fingerprint. */
export interface AgeUpWarning {
  /**
   * `settle-in-xero`: nothing is raised for the age-up; `check-joined-date`:
   * it is raised, counted from a birthday that may predate the member joining.
   */
  kind: "settle-in-xero" | "check-joined-date";
  memberId: string;
  membershipTypeId: string | null;
  message: string;
  context: Record<string, unknown>;
}

export function memberName(member: WarnedMember): string {
  return `${member.firstName} ${member.lastName}`.trim();
}

export function describeChange(event: Pick<AgeUpEvent, "fromTier" | "toTier" | "ageUpDate">): string {
  return `age group changed from ${formatAgeTierName(event.fromTier)} to ${formatAgeTierName(event.toTier)} on ${event.ageUpDate}`;
}

type WarnedMember = { firstName: string; lastName: string };

/** Nothing is raised for this age-up: why, and what the officer does instead. */
export function settleAgeUpWarning(
  member: WarnedMember & { id: string },
  type: { id: string } | null,
  event: AgeUpEvent,
  why: string,
  advice = "Settle the age-group change in Xero.",
): AgeUpWarning {
  return {
    kind: "settle-in-xero",
    memberId: member.id,
    membershipTypeId: type?.id ?? null,
    message: `${memberName(member)}'s ${describeChange(event)}, but ${why}. ${advice}`,
    context: {
      memberName: memberName(member),
      ageUpDate: event.ageUpDate,
      fromAgeTier: event.fromTier,
      toAgeTier: event.toTier,
    },
  };
}
