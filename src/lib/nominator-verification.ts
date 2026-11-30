import "server-only";

import { CLUB_NAME } from "@/config/club-identity";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubCurrentSeasonYear } from "@/lib/financial-year-server";
import {
  cleanString,
  MembershipApplicationError,
} from "@/lib/member-application-fields";
import { MEMBER_LEVEL_ROLE_VALUES } from "@/lib/member-roles";
import { resolveMembershipTypePolicyForMember } from "@/lib/membership-type-policy";
import { getSlotEmailField } from "@/lib/nomination-slots";
import { checkNominatorEligibility } from "@/lib/nominator-eligibility";
import { prisma } from "@/lib/prisma";

/*
  Whether an email can be used as a nominator, and what each audience is told
  when it cannot (#5612). Split out of `nomination.ts`, which uses it for the
  public application form and the admin replace-nominator action.
*/

export interface VerifiedNominator {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
}

/**
 * Whether one email can be used as a nominator, and, when it cannot, why, in
 * words only an OFFICER may see (#5612).
 *
 * `officerMessage` can carry the member's full name and the reasons they cannot
 * nominate yet. It reaches a response only through
 * {@link verifyNominatorForOfficer}, whose one caller,
 * `replaceMemberApplicationNominator`, is reached only from the admin replace
 * route behind `requireAdmin` with membership edit. The public application form goes
 * through {@link verifyNominatorsForApplicant}, which drops it and answers every
 * refusal with {@link applicantNominatorRefusal}.
 */
type NominatorAssessment =
  | { usable: true; nominator: VerifiedNominator }
  | { usable: false; officerMessage: string };

/**
 * The ONE sentence an applicant is shown for a nominator email that cannot be
 * used (#5612, owner decision 30 Nov 2026: hide the name and the reason).
 *
 * It names only the email the applicant typed, and it is the same whether no
 * such member exists, the member is not active or paid up, or the member is not
 * yet eligible to nominate. An anonymous applicant is never told another
 * member's name or standing. What is left, that an applicant learns whether an
 * email can be used at all, is the accepted risk recorded in
 * `docs/SECURITY-ATTACK-SURFACE.md`.
 */
function applicantNominatorRefusal(email: string) {
  return `${email} cannot be used as a nominator. Check the address, or choose another current ${CLUB_NAME} member.`;
}

/**
 * The officer's refusal for an email with no usable member account or no paid
 * subscription: one sentence for both, as before #5612.
 */
function officerNotActivePaidUpRefusal(normalizedEmail: string): NominatorAssessment {
  return {
    usable: false,
    officerMessage: `${normalizedEmail} is not an active, paid-up ${CLUB_NAME} member`,
  };
}

async function assessNominator(email: string): Promise<NominatorAssessment> {
  const seasonYear = await clubCurrentSeasonYear(await readClubTimeZoneOutsideRequest());
  const normalizedEmail = cleanString(email).toLowerCase();

  const nominator = await prisma.member.findFirst({
    where: {
      email: normalizedEmail,
      active: true,
      canLogin: true,
      role: { in: [...MEMBER_LEVEL_ROLE_VALUES, "ADMIN"] },
    },
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      joinedDate: true,
      createdAt: true,
      subscriptions: {
        where: {
          seasonYear,
          status: "PAID",
        },
        select: { id: true },
        take: 1,
      },
    },
  });

  // The identity gates (active / canLogin / member-level role) are enforced by
  // the query above, so a missing candidate is always a genuinely ineligible
  // email — reject it before any paid-up reasoning.
  if (!nominator) {
    return officerNotActivePaidUpRefusal(normalizedEmail);
  }

  // Paid-up determination aligns the nominator check with the booking side
  // (E14 #1944): a membership type whose subscriptionBehavior is NOT_REQUIRED
  // (Life, honorary) is paid-up-equivalent with no PAID subscription row, the
  // same precedent booking-member-guest-subscriptions.ts already honours via
  // resolveMembershipTypePoliciesForMembers. Every other type still requires a
  // current-season PAID subscription exactly as before.
  //
  // DELIBERATELY NARROW: the booking side ALSO exempts un-subscribed junior age
  // tiers (requiresPaidSubscriptionForAgeTier). That exemption is NOT applied to
  // nominators — nominating is an adult-member act, and widening nomination
  // eligibility to un-subscribed junior tiers is an owner policy decision that
  // is out of scope for #1944. Only the membership-type NOT_REQUIRED rule is
  // extended here.
  const membershipTypePolicy = await resolveMembershipTypePolicyForMember(prisma, {
    memberId: nominator.id,
    seasonYear,
  });
  const paidUp =
    membershipTypePolicy?.subscriptionBehavior === "NOT_REQUIRED" ||
    nominator.subscriptions.length > 0;

  if (!paidUp) {
    return officerNotActivePaidUpRefusal(normalizedEmail);
  }

  // Nomination eligibility gate: a member can only nominate once their own
  // induction is signed off and they meet the minimum tenure / nights stayed
  // (admin-configurable). Existing members who predate the gate are grandfathered.
  const eligibility = await checkNominatorEligibility({
    id: nominator.id,
    joinedDate: nominator.joinedDate,
    createdAt: nominator.createdAt,
  });

  if (!eligibility.eligible) {
    const reasonText = eligibility.reasons.join("; and ");
    return {
      usable: false,
      officerMessage: `${nominator.firstName} ${nominator.lastName} is not yet eligible to nominate a new member because ${reasonText}.`,
    };
  }

  return {
    usable: true,
    nominator: {
      id: nominator.id,
      email: nominator.email,
      firstName: nominator.firstName,
      lastName: nominator.lastName,
    },
  };
}

/**
 * The officer's check: a refusal keeps the member's name and the reason, which
 * the officer choosing a replacement nominator needs. Only call this behind an
 * officer access check.
 */
export async function verifyNominatorForOfficer(email: string): Promise<VerifiedNominator> {
  const assessment = await assessNominator(email);
  if (!assessment.usable) {
    throw new MembershipApplicationError(assessment.officerMessage, 422);
  }
  return assessment.nominator;
}

/**
 * The public form's check of both nominator emails (#5612).
 *
 * Both are assessed in full before anything is reported, and every email that
 * cannot be used is reported, in slot order, each under its own field with the
 * same sentence. Rejecting on the first check to fail would let WHICH email is
 * reported depend on which check finished first, and that differs by the
 * nominator's standing. What is reported therefore depends only on which of the
 * two emails can be used.
 */
export async function verifyNominatorsForApplicant(
  nominator1Email: string,
  nominator2Email: string,
): Promise<[VerifiedNominator, VerifiedNominator]> {
  const [first, second] = await Promise.all([
    assessNominator(nominator1Email),
    assessNominator(nominator2Email),
  ]);

  if (!first.usable || !second.usable) {
    const details: Record<string, string[]> = {};
    if (!first.usable) {
      details[getSlotEmailField("nominator1")] = [applicantNominatorRefusal(nominator1Email)];
    }
    if (!second.usable) {
      details[getSlotEmailField("nominator2")] = [applicantNominatorRefusal(nominator2Email)];
    }
    throw new MembershipApplicationError(
      Object.values(details).flat().join(" "),
      422,
      details,
    );
  }

  return [first.nominator, second.nominator];
}
