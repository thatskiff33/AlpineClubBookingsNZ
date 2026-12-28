import { exactContains } from "@/lib/prisma-exact-prefix";
import { z } from "zod";
import type { AgeTier } from "@prisma/client";
import { isPrismaKnownUniqueConstraintError } from "@/lib/prisma-known-errors";
import { UNUSABLE_PLACEHOLDER_PASSWORD_HASH } from "@/lib/password-hashing";
import { canJoinFamilyByLogin, ensureFamilyGroupMember, lockFamilyGroup, lockFamilyJoiner } from "@/lib/family-group-membership";
import { prisma } from "@/lib/prisma";
import { logAudit } from "@/lib/audit";
import type { reviewFamilyGroupRequestSchema } from "@/lib/admin-membership-api/family-groups";
import logger from "@/lib/logger";
import {
  computeAgeTier,
  computeAgeTierWithSettings,
  getAgeTierSettings,
  getSeasonStartDate,
  type AgeTierSettingData,
} from "@/lib/age-tier";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubToday, type CalendarDate, type ClubTimeZone } from "@/lib/club-time";
import {
  buildParentLinks,
  matchParentLinkIdForNotification,
  NO_INHERITABLE_EMAIL_SOURCE_MESSAGE,
  resolveInheritedEmailSourceId,
} from "@/lib/member-parent-links";
import {
  checkParentLinkDepthAndCycle,
  describeParentSideDepth,
  exceedsFamilyLinkGenerationLimit,
  FAMILY_LINK_GENERATION_LIMIT_ERROR,
} from "@/lib/member-family-link-depth";
import { validateInheritEmailSource } from "@/lib/member-email-inheritance";
import { formatMemberIdentityAge } from "@/lib/member-age";
import {
  sendChildRequestApprovedEmail,
  sendChildRequestRejectedEmail,
  sendFamilyGroupInvitationEmail,
  sendGroupCreateApprovedEmail,
  sendGroupCreateRejectedEmail,
} from "@/lib/email";
import { acquireMemberLifecycleLocks } from "@/lib/member-lifecycle-lock";
import { acquireMemberPartnerLinkLocks } from "@/lib/member-partner-lock";
import { clubCurrentSeason } from "@/lib/financial-year-server";
import {
  MEMBER_PARTNER_RELATIONSHIP_SELECT,
  MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
  acquireMemberParentPartnerPairLocks,
  hasAnyPartnerRelationship,
  isMemberParentPartnerExclusionViolation,
  memberHasPartnerRelationshipWith,
} from "@/lib/member-parent-partner-exclusivity";

export const REVIEWED_REQUEST_TYPES = [
  "JOIN_REQUEST",
  "CHILD_REQUEST",
  "ADULT_REQUEST",
  "REMOVAL_REQUEST",
  "GROUP_CREATE",
] as const;

const CHILD_REQUEST_AGE_TIERS: AgeTier[] = ["INFANT", "CHILD", "YOUTH"];

class ReviewRequestError extends Error {
  constructor(
    message: string,
    public readonly status: 404 | 409 | 422 = 422
  ) {
    super(message);
  }
}

type JsonRouteResult = {
  body: unknown;
  init?: ResponseInit;
};

function cleanOptionalString(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function jsonResult(body: unknown, init?: ResponseInit): JsonRouteResult {
  return { body, init };
}

export type ReviewFamilyGroupRequestInput = z.infer<
  typeof reviewFamilyGroupRequestSchema
>;

function getSameDayRange(date: Date) {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);

  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 1);

  return { gte: start, lt: end };
}

function getRequestName(request: {
  type: string;
  childFirstName?: string | null;
  childLastName?: string | null;
  requestedFirstName?: string | null;
  requestedLastName?: string | null;
}) {
  if (request.type === "CHILD_REQUEST") {
    return [request.childFirstName, request.childLastName].filter(Boolean).join(" ").trim();
  }
  return [request.requestedFirstName, request.requestedLastName].filter(Boolean).join(" ").trim();
}

/**
 * `seasonStart` is passed in (CT-4, #2870): the club's season needs database
 * reads and this runs synchronously in a `.map`, so the caller resolves it once
 * per page, which also stops two rows on one screen judging two seasons.
 */
function getChildRequestTierMetadata(
  request: { type: string; childDateOfBirth?: Date | null },
  ageTierSettings: AgeTierSettingData[],
  seasonStart: Date
) {
  if (request.type !== "CHILD_REQUEST" || !request.childDateOfBirth) {
    return {
      requestedAgeTier: null,
      requestedAgeTierLabel: null,
      canCreateMemberFromRequest: false,
    };
  }

  const requestedAgeTier = computeAgeTierWithSettings(
    request.childDateOfBirth,
    seasonStart,
    ageTierSettings
  );
  const setting = ageTierSettings.find((candidate) => candidate.tier === requestedAgeTier);

  return {
    requestedAgeTier,
    requestedAgeTierLabel: setting?.label ?? requestedAgeTier,
    canCreateMemberFromRequest:
      setting?.familyGroupRequestCreateMemberAllowed === true,
  };
}

async function findPotentialMemberMatches(
  request: {
    type: string;
    familyGroupId: string;
    requesterId: string;
    childFirstName?: string | null;
    childLastName?: string | null;
    childDateOfBirth?: Date | null;
    requestedFirstName?: string | null;
    requestedLastName?: string | null;
    requestedDateOfBirth?: Date | null;
    requestedEmail?: string | null;
  },
  /**
   * The club's calendar day, resolved once by the caller (#3123). Required
   * rather than defaulted, and threaded rather than re-read: the same zone read
   * already answers this list's season start, and two reads on one path can
   * disagree across club midnight.
   */
  clubDay: CalendarDate,
) {
  if (request.type !== "CHILD_REQUEST" && request.type !== "ADULT_REQUEST") {
    return [];
  }

  const firstName =
    request.type === "CHILD_REQUEST"
      ? request.childFirstName
      : request.requestedFirstName;
  const lastName =
    request.type === "CHILD_REQUEST"
      ? request.childLastName
      : request.requestedLastName;
  const dateOfBirth =
    request.type === "CHILD_REQUEST"
      ? request.childDateOfBirth
      : request.requestedDateOfBirth;

  if (!firstName || !lastName) {
    return [];
  }

  const members = await prisma.member.findMany({
    where: {
      AND: [
        { firstName: exactContains(firstName.trim(), "insensitive") },
        { lastName: exactContains(lastName.trim(), "insensitive") },
        ...(dateOfBirth ? [{ dateOfBirth: getSameDayRange(dateOfBirth) }] : []),
        ...(request.type === "ADULT_REQUEST"
          ? [
              { ageTier: "ADULT" as AgeTier },
              { active: true },
              { archivedAt: null },
            ]
          : []),
        ...(request.type === "CHILD_REQUEST"
          ? [
              { ageTier: { in: CHILD_REQUEST_AGE_TIERS } },
              { active: true },
              { archivedAt: null },
            ]
          : []),
        ...(request.type === "ADULT_REQUEST" && request.requestedEmail
          ? [{ email: { equals: request.requestedEmail, mode: "insensitive" as const } }]
          : []),
      ],
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      ageTier: true,
      active: true,
      canLogin: true,
      parentMemberId: true,
      secondaryParentId: true,
      inheritEmailFromId: true,
      parent: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          ageTier: true,
          active: true,
          canLogin: true,
          inheritEmailFromId: true,
        },
      },
      secondaryParent: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          ageTier: true,
          active: true,
          canLogin: true,
          inheritEmailFromId: true,
        },
      },
      dateOfBirth: true,
      familyGroupMemberships: {
        where: { familyGroupId: request.familyGroupId },
        select: { familyGroupId: true },
      },
      ...MEMBER_PARTNER_RELATIONSHIP_SELECT,
    },
    orderBy: [{ active: "desc" }, { lastName: "asc" }, { firstName: "asc" }],
    take: 10,
  });

  return members.map((member) => ({
    id: member.id,
    firstName: member.firstName,
    lastName: member.lastName,
    email: member.email,
    ageTier: member.ageTier,
    active: member.active,
    canLogin: member.canLogin,
    // #2568: the calculated age replaces the stored date of birth. The admin is
    // deciding WHICH of several similarly-named records to link, and the age is
    // all that decision needs — so `dateOfBirth` is read here (it is also the
    // match filter above) and never leaves the server.
    ageLabel: formatMemberIdentityAge(member.dateOfBirth, clubDay),
    parentLinks: buildParentLinks(member),
    alreadyInGroup: member.familyGroupMemberships.length > 0,
    ineligibleReason:
      request.type === "CHILD_REQUEST" &&
      memberHasPartnerRelationshipWith(member, request.requesterId)
        ? MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE
        : undefined,
  }));
}

/**
 * Swap a person's stored date of birth for the calculated age label (#2568).
 *
 * The date of birth is destructured OUT of the result, so a caller cannot
 * accidentally forward it: the compiler stops it, not a code review.
 */
function replaceDateOfBirthWithAge<T extends { dateOfBirth: Date | null }>(
  person: T,
  clubDay: CalendarDate
): Omit<T, "dateOfBirth"> & { ageLabel: string } {
  const { dateOfBirth, ...rest } = person;
  return { ...rest, ageLabel: formatMemberIdentityAge(dateOfBirth, clubDay) };
}

export async function listAdminFamilyGroupRequests(): Promise<JsonRouteResult> {
  const ageTierSettings = await getAgeTierSettings();
  const requests = await prisma.familyGroupJoinRequest.findMany({
    where: {
      status: "PENDING",
      type: { in: [...REVIEWED_REQUEST_TYPES] },
    },
    include: {
      // #2568: `dateOfBirth` is selected for the three people this review is
      // ABOUT — the requester, the member being removed, and the partner an
      // approval would invite — solely so the age can be calculated below. None
      // of these payloads carries the date itself.
      requester: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          dateOfBirth: true,
        },
      },
      subjectMember: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          ageTier: true,
          active: true,
          dateOfBirth: true,
        },
      },
      invitedMember: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          ageTier: true,
          active: true,
          dateOfBirth: true,
        },
      },
      familyGroup: {
        select: {
          id: true,
          name: true,
          memberships: {
            where: { member: { active: true, archivedAt: null } },
            select: {
              member: {
                select: { id: true, firstName: true, lastName: true, email: true, ageTier: true },
              },
            },
          },
        },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  // ONE zone read for the list (CT-4, #2870; #3123): a tier decides a price band and an
  // age label WHICH person a reviewer sees, so every row gets one season and one club day.
  const clubZone = await readClubTimeZoneOutsideRequest();
  const clubSeasonStart = await clubSeasonStartIn(clubZone);
  const clubDay = clubToday(clubZone);

  const mapped = await Promise.all(
    requests.map(async (request) => ({
      ...request,
      ...getChildRequestTierMetadata(request, ageTierSettings, clubSeasonStart),
      // #2568: swap each person's stored date of birth for the calculated age
      // before the payload leaves the server. The spread above would otherwise
      // carry `dateOfBirth` straight through on all three relations.
      requester: replaceDateOfBirthWithAge(request.requester, clubDay),
      subjectMember: request.subjectMember
        ? replaceDateOfBirthWithAge(request.subjectMember, clubDay)
        : null,
      invitedMember: request.invitedMember
        ? replaceDateOfBirthWithAge(request.invitedMember, clubDay)
        : null,
      // The age implied by the date of birth the requester DECLARED for the
      // person being added. That declared value stays on the payload (the card
      // has always shown it, and it is what an admin checks a candidate record
      // against) — this is the same value expressed as an age, so the two never
      // have to be reconciled by hand.
      childAgeLabel:
        request.type === "CHILD_REQUEST"
          ? formatMemberIdentityAge(request.childDateOfBirth, clubDay)
          : null,
      requestedAgeLabel:
        request.type === "ADULT_REQUEST"
          ? formatMemberIdentityAge(request.requestedDateOfBirth, clubDay)
          : null,
      familyGroup: {
        ...request.familyGroup,
        // Deliberately NO age on the group's existing members: this is the
        // routine roster of the group, not a member whose identity is being
        // confirmed (#2568 scope).
        members: request.familyGroup.memberships.map((membership) => membership.member),
        memberships: undefined,
      },
      matchingMembers: await findPotentialMemberMatches(request, clubDay),
    }))
  );

  return jsonResult({ requests: mapped });
}

async function clubSeasonStartIn(zone: ClubTimeZone): Promise<Date> {
  const { seasonYear, yearEndMonth } = await clubCurrentSeason(zone);
  return getSeasonStartDate(seasonYear, yearEndMonth);
}

async function validateLinkedMemberForRequest(params: {
  linkedMemberId: string;
  requestType: string;
}) {
  const linkedMember = await prisma.member.findUnique({
    where: { id: params.linkedMemberId },
    select: {
      id: true,
      ageTier: true,
      active: true,
      archivedAt: true,
      canLogin: true,
      parentMemberId: true,
      secondaryParentId: true,
      inheritEmailFromId: true,
      parent: { select: { id: true, inheritEmailFromId: true } },
      secondaryParent: { select: { id: true, inheritEmailFromId: true } },
      // #2255: the `dependents` / `secondaryDependents` probes are gone with the
      // rule they armed. Depth and cycles are decided by the bounded walks in
      // member-family-link-depth.ts, inside the approval transaction.
    },
  });

  if (!linkedMember) {
    return { error: "Selected member record not found", status: 404 as const };
  }
  const error = joinRequestError(params.requestType, linkedMember);
  if (error) return { error, status: 422 as const };
  return { memberId: linkedMember.id, member: linkedMember };
}

function joinRequestError(type: string, member: {
  active: boolean; archivedAt: Date | null; ageTier: AgeTier | null; canLogin?: boolean;
} | undefined) {
  const current = member?.active && !member.archivedAt;
  if (type === "CHILD_REQUEST") {
    return current && member.ageTier && CHILD_REQUEST_AGE_TIERS.includes(member.ageTier)
      ? null : "Selected member must be an active infant, child, or youth";
  }
  if (!current || member.ageTier !== "ADULT") {
    return type === "GROUP_CREATE" ? "Group creation requests can only be approved for active adult requesters."
      : "Selected member must be an active adult";
  }
  return type === "ADULT_REQUEST" && member.canLogin
    ? "Same-email adult requests must link to a non-login adult member" : null;
}

export async function reviewAdminFamilyGroupRequest(params: {
  adminMemberId: string;
  data: ReviewFamilyGroupRequestInput;
}): Promise<JsonRouteResult> {
  const { adminMemberId, data } = params;
  const { requestId, action } = data;
  const linkedMemberId = data.linkedMemberId?.trim();
  const rejectionReason = data.rejectionReason?.trim();

  const request = await prisma.familyGroupJoinRequest.findUnique({
    where: { id: requestId },
    include: {
      requester: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          ageTier: true,
          active: true,
          archivedAt: true,
          inheritEmailFromId: true,
          phoneCountryCode: true,
          phoneAreaCode: true,
          phoneNumber: true,
          streetAddressLine1: true,
          streetAddressLine2: true,
          streetCity: true,
          streetRegion: true,
          streetPostalCode: true,
          streetCountry: true,
          postalAddressLine1: true,
          postalAddressLine2: true,
          postalCity: true,
          postalRegion: true,
          postalPostalCode: true,
          postalCountry: true,
        },
      },
      familyGroup: { select: { id: true, name: true } },
      subjectMember: { select: { id: true, firstName: true, lastName: true } },
    },
  });

  if (!request) {
    return jsonResult({ error: "Request not found" }, { status: 404 });
  }

  if (request.status !== "PENDING") {
    return jsonResult({ error: "Request has already been reviewed" }, { status: 422 });
  }

  if (request.type === "ADULT_INVITE") {
    return jsonResult(
      { error: "Adult invitations are managed by the invited member, not admin review." },
      { status: 422 }
    );
  }

  if (request.type === "GROUP_CREATE") {
    return reviewGroupCreateRequest({
      adminMemberId,
      action,
      rejectionReason,
      notifyMember: data.notifyMember,
      request: {
        id: request.id,
        familyGroupId: request.familyGroupId,
        requesterId: request.requesterId,
        invitedMemberId: request.invitedMemberId,
        requester: request.requester,
        familyGroup: request.familyGroup,
      },
    });
  }

  if (action === "approve") {
    let affectedMemberId = request.requesterId;
    let childMemberCreateData: {
      email: string;
      firstName: string;
      lastName: string;
      dateOfBirth: Date;
      ageTier: AgeTier;
      active: true;
      canLogin: false;
      role: "USER";
      parentMemberId: string;
      inheritParentEmail: boolean;
      inheritEmailFromId: string | null;
      inheritEmailChoiceId: string | null;
      passwordHash: string;
      emailVerified: true;
      phoneCountryCode: string | null;
      phoneAreaCode: string | null;
      phoneNumber: string | null;
      streetAddressLine1: string | null;
      streetAddressLine2: string | null;
      streetCity: string | null;
      streetRegion: string | null;
      streetPostalCode: string | null;
      streetCountry: string | null;
      postalAddressLine1: string | null;
      postalAddressLine2: string | null;
      postalCity: string | null;
      postalRegion: string | null;
      postalPostalCode: string | null;
      postalCountry: string | null;
    } | null = null;
    let adultMemberCreateData: {
      email: string;
      firstName: string;
      lastName: string;
      dateOfBirth: Date;
      ageTier: AgeTier;
      active: true;
      canLogin: false;
      passwordHash: string;
      emailVerified: true;
    } | null = null;
    let childMemberForParentLink: {
      id: string;
      parentMemberId: string | null;
      secondaryParentId: string | null;
      inheritEmailFromId: string | null;
      parent: { id: string; inheritEmailFromId: string | null } | null;
      secondaryParent: { id: string; inheritEmailFromId: string | null } | null;
    } | null = null;
    let requesterForParentLink = {
      active: request.requester.active,
      archivedAt: request.requester.archivedAt,
      ageTier: request.requester.ageTier,
      inheritEmailFromId: request.requester.inheritEmailFromId,
    };

    if (request.type === "CHILD_REQUEST") {
      // A CHILD_REQUEST bundled with a GROUP_CREATE targets a group that has
      // no memberships until the group creation request itself is approved.
      // Approving the child first would attach a dependant to a group with no
      // adult admin, so the group creation request must be approved first.
      // A legacy group emptied by removals gets the same 422 but actionable
      // copy (there is no group creation request to approve).
      const groupMembershipCount = await prisma.familyGroupMember.count({
        where: { familyGroupId: request.familyGroupId },
      });
      if (groupMembershipCount === 0) {
        const pendingGroupCreate = await prisma.familyGroupJoinRequest.findFirst({
          where: {
            familyGroupId: request.familyGroupId,
            type: "GROUP_CREATE",
            status: "PENDING",
          },
          select: { id: true },
        });
        return jsonResult(
          {
            error: pendingGroupCreate
              ? "Approve the group creation request for this family group first."
              : "This family group has no members; reject this request or re-establish the group first.",
          },
          { status: 422 }
        );
      }

      if (linkedMemberId && data.createNewMember) {
        return jsonResult(
          { error: "Choose an existing child member or create a new dependant, not both." },
          { status: 422 }
        );
      }

      if (data.createNewMember) {
        if (
          request.requester.active === false ||
          request.requester.archivedAt ||
          request.requester.ageTier !== "ADULT"
        ) {
          return jsonResult(
            { error: "Child requests can only be approved for active adult requesters." },
            { status: 422 }
          );
        }
        if (!request.childFirstName || !request.childLastName || !request.childDateOfBirth) {
          return jsonResult(
            { error: "Legacy child requests without DOB must link to an existing member or be rejected." },
            { status: 422 }
          );
        }

        const ageTierSettings = await getAgeTierSettings();
        const childRequestTier = getChildRequestTierMetadata(
          request,
          ageTierSettings,
          await clubSeasonStartIn(await readClubTimeZoneOutsideRequest()),
        );
        if (
          !childRequestTier.requestedAgeTier ||
          !childRequestTier.canCreateMemberFromRequest
        ) {
          return jsonResult(
            {
              error:
                "This age tier is not configured to allow admin-created members from family group requests. Link an existing member or reject the request.",
            },
            { status: 422 }
          );
        }

        // #2255: same transitive resolution as every other link path — the
        // requester may be a middle generation with no mailbox of their own.
        //
        // The OPT-OUT is honoured here too. This branch used to resolve
        // inheritance unconditionally, which was harmless while resolution
        // could not fail; once a chain with no reachable mailbox became a hard
        // 422, "approve without inheriting" — which the operator guide promises
        // and the link-existing branch has always supported — stopped being
        // reachable on the create branch, and an admin with a placeholder-only
        // family had no way through at all. Same wire contract as the sibling
        // branch: `inheritEmailFromId: ""` means "use the child's own email"
        // (the request-review UI's `<option value="">`), and an ABSENT field
        // still means "inherit", so no client changes and no rolling-deploy
        // break.
        const optedOutOfInheritance =
          Object.prototype.hasOwnProperty.call(data, "inheritEmailFromId") &&
          !data.inheritEmailFromId?.trim();

        let inheritEmailFromId: string | null = null;
        if (!optedOutOfInheritance) {
          inheritEmailFromId = (
            await resolveInheritedEmailSourceId(prisma, request.requesterId)
          ).sourceId;
          if (!inheritEmailFromId) {
            return jsonResult(
              { error: NO_INHERITABLE_EMAIL_SOURCE_MESSAGE },
              { status: 422 }
            );
          }
          const validation = await validateInheritEmailSource({
            inheritEmailFromId,
          });
          if (!validation.ok) {
            return jsonResult({ error: validation.error }, { status: validation.status });
          }
        }

        childMemberCreateData = {
          email: request.requester.email.toLowerCase().trim(),
          firstName: request.childFirstName.trim(),
          lastName: request.childLastName.trim(),
          dateOfBirth: request.childDateOfBirth,
          ageTier: childRequestTier.requestedAgeTier,
          active: true,
          canLogin: false,
          role: "USER",
          parentMemberId: request.requesterId,
          inheritParentEmail: !optedOutOfInheritance,
          inheritEmailFromId,
          // #2716: pointer and CHOICE written together. Under one hop the
          // resolved mailbox IS the requester, who is this child's parent.
          inheritEmailChoiceId: inheritEmailFromId,
          passwordHash: UNUSABLE_PLACEHOLDER_PASSWORD_HASH,
          emailVerified: true,
          phoneCountryCode: cleanOptionalString(request.requester.phoneCountryCode),
          phoneAreaCode: cleanOptionalString(request.requester.phoneAreaCode),
          phoneNumber: cleanOptionalString(request.requester.phoneNumber),
          streetAddressLine1: cleanOptionalString(request.requester.streetAddressLine1),
          streetAddressLine2: cleanOptionalString(request.requester.streetAddressLine2),
          streetCity: cleanOptionalString(request.requester.streetCity),
          streetRegion: cleanOptionalString(request.requester.streetRegion),
          streetPostalCode: cleanOptionalString(request.requester.streetPostalCode),
          streetCountry: cleanOptionalString(request.requester.streetCountry),
          postalAddressLine1: cleanOptionalString(request.requester.postalAddressLine1),
          postalAddressLine2: cleanOptionalString(request.requester.postalAddressLine2),
          postalCity: cleanOptionalString(request.requester.postalCity),
          postalRegion: cleanOptionalString(request.requester.postalRegion),
          postalPostalCode: cleanOptionalString(request.requester.postalPostalCode),
          postalCountry: cleanOptionalString(request.requester.postalCountry),
        };
      } else if (!linkedMemberId) {
        return jsonResult(
          { error: "Select the member record to link before approving this infant/child/youth request." },
          { status: 422 }
        );
      } else {
        const linked = await validateLinkedMemberForRequest({
          linkedMemberId,
          requestType: request.type,
        });
        if ("error" in linked) {
          return jsonResult({ error: linked.error }, { status: linked.status });
        }
        affectedMemberId = linked.memberId;
        childMemberForParentLink = linked.member;
      }
    }

    if (request.type === "ADULT_REQUEST") {
      if (linkedMemberId && data.createNewMember) {
        return jsonResult(
          { error: "Choose an existing member or create a new member, not both." },
          { status: 422 }
        );
      }

      if (linkedMemberId) {
        const linked = await validateLinkedMemberForRequest({
          linkedMemberId,
          requestType: request.type,
        });
        if ("error" in linked) {
          return jsonResult({ error: linked.error }, { status: linked.status });
        }
        affectedMemberId = linked.memberId;
      } else if (data.createNewMember) {
        if (
          !request.requestedFirstName ||
          !request.requestedLastName ||
          !request.requestedDateOfBirth ||
          !request.requestedEmail
        ) {
          return jsonResult(
            { error: "Adult request is missing required member details." },
            { status: 422 }
          );
        }

        const ageTier = await computeAgeTier(
          request.requestedDateOfBirth,
          await clubSeasonStartIn(await readClubTimeZoneOutsideRequest()),
        );
        if (ageTier !== "ADULT") {
          return jsonResult(
            { error: "Requested member is not an adult for the current season." },
            { status: 422 }
          );
        }

        adultMemberCreateData = {
          email: request.requestedEmail.toLowerCase().trim(),
          firstName: request.requestedFirstName.trim(),
          lastName: request.requestedLastName.trim(),
          dateOfBirth: request.requestedDateOfBirth,
          ageTier,
          active: true,
          canLogin: false,
          passwordHash: UNUSABLE_PLACEHOLDER_PASSWORD_HASH,
          emailVerified: true,
        };
      } else {
        return jsonResult(
          { error: "Select an existing adult member or choose to create a new non-login adult." },
          { status: 422 }
        );
      }
    }

    if (request.type === "REMOVAL_REQUEST") {
      if (!request.subjectMemberId) {
        return jsonResult(
          { error: "Removal request is missing the member to remove." },
          { status: 422 }
        );
      }
      affectedMemberId = request.subjectMemberId;
    }

    try {
      await prisma.$transaction(async (tx) => {
        // #1936: take the member-lifecycle advisory lock for the member this
        // request links into (or removes from) the group, so this write
        // serializes with the application-approval mapping transaction, whose
        // in-any-family-group collision guard re-reads targets under the same
        // lock. A FamilyGroupMember insert does not bump Member.updatedAt, so
        // the mapping preview token alone cannot catch that race. Members
        // created inside this transaction need no lock — their ids are not
        // visible to any concurrent mapping yet. Single key today; keep any
        // future multi-member variant in sorted key order.
        const parentLinkPair = childMemberForParentLink
          ? ([request.requesterId, childMemberForParentLink.id] as const)
          : null;
        const parentLinkMemberIds = parentLinkPair ? [...parentLinkPair] : [];
        await acquireMemberLifecycleLocks(tx, [
          affectedMemberId,
          ...parentLinkMemberIds,
        ]);
        if (parentLinkPair) {
          await acquireMemberPartnerLinkLocks(tx, parentLinkMemberIds);
          await acquireMemberParentPartnerPairLocks(tx, [parentLinkPair]);

          // The preflight selected the candidate for user feedback, but the
          // relationship decision is made again through this transaction only
          // after lifecycle then partner locks (INV-LOCK-002/004).
          const [freshRequester, freshChild] = await Promise.all([
            tx.member.findUnique({
              where: { id: request.requesterId },
              select: {
                active: true,
                archivedAt: true,
                ageTier: true,
                inheritEmailFromId: true,
              },
            }),
            tx.member.findUnique({
              where: { id: parentLinkPair[1] },
              select: {
                id: true,
                ageTier: true,
                active: true,
                archivedAt: true,
                canLogin: true,
                parentMemberId: true,
                secondaryParentId: true,
                inheritEmailFromId: true,
                parent: { select: { id: true, inheritEmailFromId: true } },
                secondaryParent: {
                  select: { id: true, inheritEmailFromId: true },
                },
              },
            }),
          ]);
          if (
            !freshRequester ||
            !freshRequester.active ||
            freshRequester.archivedAt ||
            freshRequester.ageTier !== "ADULT"
          ) {
            throw new ReviewRequestError(
              "Child requests can only be approved for active adult requesters.",
            );
          }
          const error = joinRequestError(request.type, freshChild ?? undefined);
          if (error || !freshChild) throw new ReviewRequestError(error ?? "Selected member record not found");
          requesterForParentLink = freshRequester;
          childMemberForParentLink = freshChild;

          if (
            await hasAnyPartnerRelationship(
              tx,
              request.requesterId,
              freshChild.id,
            )
          ) {
            throw new ReviewRequestError(
              MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE,
            );
          }
        }

        if (childMemberCreateData) {
          // #2255: creating the child under the requester is a parent-link
          // write, so it takes the cap too. A member that does not exist yet has
          // no dependants, so only the requester's own ancestor chain can breach
          // it — but it can, and this path never saw the old guard at all.
          const parentSide = await describeParentSideDepth(
            tx,
            childMemberCreateData.parentMemberId,
          );
          if (
            exceedsFamilyLinkGenerationLimit({
              parentAncestorGenerations: parentSide.ancestorGenerations,
              childDescendantGenerations: 0,
            })
          ) {
            throw new ReviewRequestError(FAMILY_LINK_GENERATION_LIMIT_ERROR);
          }

          const created = await tx.member.create({
            data: childMemberCreateData,
            select: { id: true },
          });
          affectedMemberId = created.id;
        }

        if (adultMemberCreateData) {
          const created = await tx.member.create({
            data: adultMemberCreateData,
            select: { id: true },
          });
          affectedMemberId = created.id;
        }

        // Before the member's own row is written below, never after: this can
        // wait for a family edit that goes on to update that row (ALP-1253).
        if (request.type !== "REMOVAL_REQUEST") {
          await ensureFamilyGroupMember(tx, {
            familyGroupId: request.familyGroupId,
            memberId: affectedMemberId,
          });
          if (request.type === "JOIN_REQUEST") {
            if (!canJoinFamilyByLogin(await lockFamilyJoiner(tx, affectedMemberId))) {
              throw new ReviewRequestError("Only members with an active login can join a family by request.");
            }
          } else if (linkedMemberId) {
            const error = joinRequestError(request.type, await lockFamilyJoiner(tx, affectedMemberId));
            if (error) throw new ReviewRequestError(error);
          }
        }

        if (request.type === "CHILD_REQUEST" && childMemberForParentLink) {
          if (
            requesterForParentLink.active === false ||
            requesterForParentLink.archivedAt ||
            requesterForParentLink.ageTier !== "ADULT"
          ) {
            throw new ReviewRequestError("Child requests can only be approved for active adult requesters.");
          }
          const requesterAlreadyLinked =
            childMemberForParentLink.parentMemberId === request.requesterId ||
            childMemberForParentLink.secondaryParentId === request.requesterId;
          const linkAsSecondary =
            Boolean(childMemberForParentLink.parentMemberId) &&
            childMemberForParentLink.parentMemberId !== request.requesterId;
          if (
            !requesterAlreadyLinked &&
            childMemberForParentLink.parentMemberId &&
            childMemberForParentLink.secondaryParentId
          ) {
            throw new ReviewRequestError("Selected child member already has two parents linked.");
          }

          // #2255 (D9): the old "Selected child member already has dependants."
          // refusal was doing two jobs at once — it capped the chain AND, as a
          // side effect, made a cycle impossible, because a requester who was
          // already a descendant of this child could only be reached through the
          // child's own dependants. Relaxing the cap removes that cover, so BOTH
          // jobs are now stated outright, against the transaction's own view.
          // Skipped when the link already exists: this branch then only rewrites
          // email inheritance, and re-judging an existing link would block that
          // on data that predates the cap rather than on anything being created.
          if (!requesterAlreadyLinked) {
            const linkVerdict = await checkParentLinkDepthAndCycle(tx, {
              parentId: request.requesterId,
              childId: childMemberForParentLink.id,
            });
            if (linkVerdict) {
              throw new ReviewRequestError(linkVerdict.error);
            }
          }

          const parentLinksAfterSave = [
            ...(childMemberForParentLink.parent
              ? [childMemberForParentLink.parent]
              : []),
            ...(childMemberForParentLink.secondaryParent
              ? [childMemberForParentLink.secondaryParent]
              : []),
            {
              id: request.requesterId,
              inheritEmailFromId: requesterForParentLink.inheritEmailFromId,
            },
          ];
          const explicitInheritEmailFromId =
            Object.prototype.hasOwnProperty.call(data, "inheritEmailFromId")
              ? data.inheritEmailFromId?.trim() || null
              : request.requesterId;
          const selectedNotificationParentId = matchParentLinkIdForNotification(
            parentLinksAfterSave,
            explicitInheritEmailFromId
          );
          if (selectedNotificationParentId === undefined) {
            throw new ReviewRequestError("Notification email recipient must be one of the linked parents.");
          }
          // #2716: resolve ONE HOP from the chosen parent. `null` here is the
          // deliberate "use the child's own email" option (an empty
          // `inheritEmailFromId`, see the schema note); a chosen parent with no
          // address of their own is a refusal, not a silent fallback to the same
          // thing — and no longer a reason to look further up the family, which
          // is what the retired transitive walk did.
          const resolvedInheritEmailFromId = selectedNotificationParentId
            ? (await resolveInheritedEmailSourceId(tx, selectedNotificationParentId))
                .sourceId
            : null;
          if (selectedNotificationParentId && !resolvedInheritEmailFromId) {
            throw new ReviewRequestError(NO_INHERITABLE_EMAIL_SOURCE_MESSAGE);
          }
          if (resolvedInheritEmailFromId) {
            const validation = await validateInheritEmailSource(
              {
                memberId: childMemberForParentLink.id,
                inheritEmailFromId: resolvedInheritEmailFromId,
              },
              tx
            );
            if (!validation.ok) {
              throw new ReviewRequestError(validation.error, validation.status);
            }
          }

          await tx.member.update({
            where: { id: childMemberForParentLink.id },
            data: {
              ...(!requesterAlreadyLinked
                ? linkAsSecondary
                  ? { secondaryParent: { connect: { id: request.requesterId } } }
                  : { parent: { connect: { id: request.requesterId } } }
                : {}),
              inheritParentEmail: Boolean(resolvedInheritEmailFromId),
              inheritEmailFrom: resolvedInheritEmailFromId
                ? { connect: { id: resolvedInheritEmailFromId } }
                : { disconnect: true },
              // #2716: the CHOICE travels with the pointer on every write.
              inheritEmailChoice: resolvedInheritEmailFromId
                ? { connect: { id: resolvedInheritEmailFromId } }
                : { disconnect: true },
            },
          });
        }

        if (request.type === "REMOVAL_REQUEST") {
          await lockFamilyGroup(tx, request.familyGroupId);
          await tx.familyGroupMember.deleteMany({
            where: {
              familyGroupId: request.familyGroupId,
              memberId: affectedMemberId,
            },
          });
          // Billing-family removal sweep (#1932, E6): if the removed member had
          // chosen this group as their billing family, clear it in the same
          // transaction so it never points at a family they left.
          await tx.member.updateMany({
            where: { id: affectedMemberId, billingFamilyGroupId: request.familyGroupId },
            data: { billingFamilyGroupId: null },
          });
        }

        await tx.familyGroupJoinRequest.update({
          where: { id: requestId },
          data: {
            status: "APPROVED",
            reviewedAt: new Date(),
            reviewedBy: adminMemberId,
            ...(request.type === "CHILD_REQUEST" || request.type === "ADULT_REQUEST"
              ? { linkedMemberId: affectedMemberId }
              : {}),
          },
        });
      });
    } catch (error) {
      if (isMemberParentPartnerExclusionViolation(error)) {
        return jsonResult(
          { error: MEMBER_PARENT_PARTNER_CONFLICT_MESSAGE },
          { status: 409 },
        );
      }
      if (error instanceof ReviewRequestError) {
        return jsonResult({ error: error.message }, { status: error.status });
      }
      throw error;
    }

    const auditAction =
      request.type === "CHILD_REQUEST"
        ? "FAMILY_GROUP_CHILD_REQUEST_APPROVED"
        : request.type === "ADULT_REQUEST"
          ? "FAMILY_GROUP_ADULT_REQUEST_APPROVED"
          : request.type === "REMOVAL_REQUEST"
            ? "FAMILY_GROUP_REMOVAL_REQUEST_APPROVED"
            : "FAMILY_GROUP_JOIN_APPROVED";

    // #1789 honesty rule: only record the notify choice when a requester email
    // was actually suppressed. Only the CHILD_REQUEST approval sends a
    // requester email from this path, so the field is recorded only when that
    // send would otherwise have fired.
    const childApproveNotifyAuditFields =
      request.type === "CHILD_REQUEST" &&
      request.requester &&
      data.notifyMember === false
        ? { notifyMember: false }
        : {};

    logAudit({
      action: auditAction,
      memberId: adminMemberId,
      targetId: affectedMemberId,
      subjectMemberId: affectedMemberId,
      entityType: "FamilyGroupJoinRequest",
      entityId: requestId,
      category: "family",
      outcome: "success",
      summary: "Family group request approved",
      details: JSON.stringify({
        familyGroupId: request.familyGroupId,
        requestId,
        requestType: request.type,
        linkedMemberId:
          request.type === "CHILD_REQUEST" || request.type === "ADULT_REQUEST"
            ? affectedMemberId
            : undefined,
        ...childApproveNotifyAuditFields,
      }),
      metadata: {
        familyGroupId: request.familyGroupId,
        requestType: request.type,
        linkedMemberId:
          request.type === "CHILD_REQUEST" || request.type === "ADULT_REQUEST"
            ? affectedMemberId
            : null,
        ...childApproveNotifyAuditFields,
      },
    });

    logger.info(
      {
        requestId,
        requesterId: request.requesterId,
        familyGroupId: request.familyGroupId,
        requestType: request.type,
        affectedMemberId,
      },
      "Family group request approved"
    );

    // #1789: the requester's decision email is suppressed when the admin chose
    // not to notify (default = notify).
    if (
      request.type === "CHILD_REQUEST" &&
      request.requester &&
      data.notifyMember !== false
    ) {
      const childName = getRequestName(request);
      sendChildRequestApprovedEmail(
        request.requester.email,
        request.requester.firstName,
        childName || "your child",
        request.familyGroup?.name ?? "your family group"
      ).catch((err) => {
        logger.error({ err, requestId }, "Failed to send child request approved email");
      });
    }
  } else {
    await prisma.familyGroupJoinRequest.update({
      where: { id: requestId },
      data: {
        status: "REJECTED",
        reviewedAt: new Date(),
        reviewedBy: adminMemberId,
      },
    });

    const auditAction =
      request.type === "CHILD_REQUEST"
        ? "FAMILY_GROUP_CHILD_REQUEST_REJECTED"
        : request.type === "ADULT_REQUEST"
          ? "FAMILY_GROUP_ADULT_REQUEST_REJECTED"
          : request.type === "REMOVAL_REQUEST"
            ? "FAMILY_GROUP_REMOVAL_REQUEST_REJECTED"
            : "FAMILY_GROUP_JOIN_REJECTED";

    // #1789 honesty rule: only the CHILD_REQUEST rejection sends a requester
    // email from this path, so record the suppression only when that send would
    // otherwise have fired.
    const childRejectNotifyAuditFields =
      request.type === "CHILD_REQUEST" &&
      request.requester &&
      data.notifyMember === false
        ? { notifyMember: false }
        : {};

    logAudit({
      action: auditAction,
      memberId: adminMemberId,
      targetId: request.subjectMemberId ?? request.requesterId,
      subjectMemberId: request.subjectMemberId ?? request.requesterId,
      entityType: "FamilyGroupJoinRequest",
      entityId: requestId,
      category: "family",
      outcome: "success",
      summary: "Family group request rejected",
      details: JSON.stringify({
        familyGroupId: request.familyGroupId,
        requestId,
        requestType: request.type,
        rejectionReason: rejectionReason || undefined,
        ...childRejectNotifyAuditFields,
      }),
      metadata: {
        familyGroupId: request.familyGroupId,
        requestType: request.type,
        rejectionReason: rejectionReason || null,
        ...childRejectNotifyAuditFields,
      },
    });

    logger.info(
      { requestId, requesterId: request.requesterId, requestType: request.type },
      "Family group request rejected"
    );

    // #1789: the requester's rejection email is suppressed when the admin chose
    // not to notify (default = notify).
    if (
      request.type === "CHILD_REQUEST" &&
      request.requester &&
      data.notifyMember !== false
    ) {
      const childName = getRequestName(request);
      sendChildRequestRejectedEmail(
        request.requester.email,
        request.requester.firstName,
        childName || "your child",
        rejectionReason || undefined
      ).catch((err) => {
        logger.error({ err, requestId }, "Failed to send child request rejected email");
      });
    }
  }

  return jsonResult({ success: true, action });
}

/**
 * Review a member-initiated "create family group from scratch" request
 * (#1681). The group row already exists but is memberless; approval creates
 * the requester's ADMIN membership and auto-files the partner ADULT_INVITE,
 * rejection cascade-rejects the bundled pending CHILD_REQUESTs and leaves the
 * memberless group row inert (deleting it would cascade away the request
 * history — see docs/DOMAIN_INVARIANTS.md).
 */
async function reviewGroupCreateRequest(params: {
  adminMemberId: string;
  action: "approve" | "reject";
  rejectionReason?: string;
  // #1789: admin per-decision email choice. Absent/undefined = notify
  // (default), false = suppress the requester's decision email. The
  // token-bearing partner invite sent on approval is never gated by this.
  notifyMember?: boolean;
  request: {
    id: string;
    familyGroupId: string;
    requesterId: string;
    invitedMemberId: string | null;
    requester: {
      id: string;
      firstName: string;
      lastName: string;
      email: string;
      ageTier: AgeTier | null;
      active: boolean;
      archivedAt: Date | null;
    };
    familyGroup: { id: string; name: string | null } | null;
  };
}): Promise<JsonRouteResult> {
  const { adminMemberId, action, rejectionReason, request } = params;
  const requestId = request.id;
  const groupName = request.familyGroup?.name ?? "Unnamed Group";
  const requesterName =
    `${request.requester.firstName} ${request.requester.lastName}`.trim();
  // #1789 honesty rule: the requester's approval/rejection email always sends
  // on this path unless the admin opted out, so record the notify choice only
  // when it was suppressed. The partner invite send is unaffected.
  const notifyAuditFields =
    params.notifyMember === false ? { notifyMember: false } : {};

  if (action === "approve") {
    const error = joinRequestError("GROUP_CREATE", request.requester);
    if (error) return jsonResult({ error }, { status: 422 });

    // The requester must still be group-less: they may have accepted an
    // unrelated invitation (or been added by an admin) since submitting.
    const existingMembership = await prisma.familyGroupMember.findFirst({
      where: { memberId: request.requesterId },
      select: { familyGroupId: true },
    });
    if (existingMembership) {
      return jsonResult(
        {
          error:
            "The requester has joined a family group since submitting this request. Reject this group creation request instead.",
        },
        { status: 422 }
      );
    }

    // Re-check partner eligibility at approval time; if the partner became
    // ineligible, skip the invite (audited) without blocking group approval.
    let partner: { id: string; firstName: string; lastName: string; email: string } | null = null;
    let partnerInviteSkippedReason: string | null = null;
    if (request.invitedMemberId) {
      const candidate = await prisma.member.findUnique({
        where: { id: request.invitedMemberId },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          active: true,
          archivedAt: true,
          canLogin: true,
          ageTier: true,
          familyGroupMemberships: {
            where: { familyGroupId: request.familyGroupId },
            select: { familyGroupId: true },
          },
        },
      });
      if (!candidate || !candidate.active || candidate.archivedAt) {
        partnerInviteSkippedReason = "partner_not_active";
      } else if (!candidate.canLogin) {
        partnerInviteSkippedReason = "partner_cannot_login";
      } else if (candidate.ageTier !== "ADULT") {
        partnerInviteSkippedReason = "partner_not_adult";
      } else if (candidate.familyGroupMemberships.length > 0) {
        partnerInviteSkippedReason = "partner_already_in_group";
      } else {
        const pendingInvite = await prisma.familyGroupJoinRequest.findFirst({
          where: {
            familyGroupId: request.familyGroupId,
            invitedMemberId: candidate.id,
            type: "ADULT_INVITE",
            status: "PENDING",
          },
          select: { id: true },
        });
        if (pendingInvite) {
          partnerInviteSkippedReason = "invite_already_pending";
        } else {
          partner = candidate;
        }
      }
    }

    let invitationId: string | null = null;
    try {
      await prisma.$transaction(async (tx) => {
        // #1936: member-lifecycle lock on the requester being linked into the
        // new group — serializes with the application-approval mapping
        // transaction's in-any-family-group guard (see the join-request
        // review transaction above for the full rationale).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`member-lifecycle:${request.requesterId}`}))`;

        // GROUP_CREATE approval creates the requester's membership. It used to
        // write role ADMIN to mark them the group's lead; #2520 removed that
        // write, because the column granted nothing (#2284), and then dropped
        // the column itself (20260803030000). There is deliberately no "group admin"
        // concept left to seed: every adult login co-member of a family group
        // is equal (see the family authorisation boundary in
        // docs/DOMAIN_INVARIANTS.md).
        await tx.familyGroupMember.create({
          data: {
            familyGroupId: request.familyGroupId,
            memberId: request.requesterId,
          },
          // Result discarded — narrow the implicit RETURNING (#2130 house rule).
          select: { id: true },
        });

        const refusal = joinRequestError("GROUP_CREATE", await lockFamilyJoiner(tx, request.requesterId, partner?.id));
        if (refusal) throw new ReviewRequestError(refusal);
        await tx.familyGroupJoinRequest.update({
          where: { id: requestId },
          data: {
            status: "APPROVED",
            reviewedAt: new Date(),
            reviewedBy: adminMemberId,
          },
        });

        if (partner) {
          const invitation = await tx.familyGroupJoinRequest.create({
            data: {
              familyGroupId: request.familyGroupId,
              requesterId: request.requesterId,
              type: "ADULT_INVITE",
              invitedMemberId: partner.id,
            },
            select: { id: true },
          });
          invitationId = invitation.id;
        }
      });
    } catch (error) {
      if (error instanceof ReviewRequestError) return jsonResult({ error: error.message }, { status: error.status });
      // Concurrent double-approve: a second admin's membership create hits
      // the (familyGroupId, memberId) unique constraint after the first
      // admin's transaction committed. State is already correct (first admin
      // won), so surface a normal review error instead of a 500.
      if (isPrismaKnownUniqueConstraintError(error)) {
        return jsonResult(
          {
            error:
              "The requester already has a membership in this family group — this request has likely just been approved by another admin.",
          },
          { status: 422 }
        );
      }
      throw error;
    }

    logAudit({
      action: "FAMILY_GROUP_CREATE_APPROVED",
      memberId: adminMemberId,
      targetId: request.familyGroupId,
      subjectMemberId: request.requesterId,
      entityType: "FamilyGroupJoinRequest",
      entityId: requestId,
      category: "family",
      outcome: "success",
      summary: "Family group creation request approved",
      details: JSON.stringify({
        familyGroupId: request.familyGroupId,
        requestId,
        requestType: "GROUP_CREATE",
        partnerMemberId: request.invitedMemberId,
        partnerInviteSkipped: Boolean(request.invitedMemberId && !invitationId),
        partnerInviteSkippedReason,
        invitationId,
        ...notifyAuditFields,
      }),
      metadata: {
        familyGroupId: request.familyGroupId,
        requestType: "GROUP_CREATE",
        partnerMemberId: request.invitedMemberId,
        partnerInviteSkipped: Boolean(request.invitedMemberId && !invitationId),
        partnerInviteSkippedReason,
        invitationId,
        ...notifyAuditFields,
      },
    });

    if (partner && invitationId) {
      logAudit({
        action: "FAMILY_GROUP_INVITE_SENT",
        memberId: adminMemberId,
        targetId: request.familyGroupId,
        subjectMemberId: partner.id,
        entityType: "FamilyGroupJoinRequest",
        entityId: invitationId,
        category: "family",
        outcome: "success",
        summary: "Family group invitation sent",
        details: JSON.stringify({
          invitedEmail: partner.email.toLowerCase(),
          invitedMemberId: partner.id,
          autoFiledByGroupCreateApproval: true,
        }),
        metadata: {
          familyGroupId: request.familyGroupId,
          invitedEmail: partner.email.toLowerCase(),
          invitedMemberId: partner.id,
          autoFiledByGroupCreateApproval: true,
        },
      });

      sendFamilyGroupInvitationEmail(
        partner.email.toLowerCase(),
        requesterName,
        groupName
      ).catch((err) => {
        logger.error(
          { err, requestId, invitationId },
          "Failed to send family group invitation email"
        );
      });
    }

    // #1789: the requester's approval email is suppressed when the admin chose
    // not to notify (default = notify). The partner invite above is always sent
    // regardless — the invited partner cannot join without its token.
    if (params.notifyMember !== false) {
      sendGroupCreateApprovedEmail(
        request.requester.email,
        request.requester.firstName,
        groupName
      ).catch((err) => {
        logger.error({ err, requestId }, "Failed to send group create approved email");
      });
    }

    logger.info(
      {
        requestId,
        requesterId: request.requesterId,
        familyGroupId: request.familyGroupId,
        requestType: "GROUP_CREATE",
        invitationId,
        partnerInviteSkippedReason,
      },
      "Family group creation request approved"
    );

    return jsonResult({ success: true, action });
  }

  // Reject: cascade-reject the bundled pending child requests and keep the
  // memberless FamilyGroup row (deleting it would cascade-delete the request
  // history; a memberless group is inert, matching the request-join leftover
  // precedent). Any outstanding partner-invite token for this group (an
  // unregistered-partner invite, #1682) is revoked in the same transaction so a
  // rejected group cannot still be joined for the token's 30-day lifetime; a
  // claimed token (confirmedAt set) is left untouched.
  let cascadeRejectedChildRequestIds: string[] = [];
  let revokedPartnerInviteTokens: Array<{ id: string; invitedEmail: string }> = [];
  await prisma.$transaction(async (tx) => {
    await tx.familyGroupJoinRequest.update({
      where: { id: requestId },
      data: {
        status: "REJECTED",
        reviewedAt: new Date(),
        reviewedBy: adminMemberId,
      },
    });

    const siblingChildRequests = await tx.familyGroupJoinRequest.findMany({
      where: {
        familyGroupId: request.familyGroupId,
        requesterId: request.requesterId,
        type: "CHILD_REQUEST",
        status: "PENDING",
      },
      select: { id: true },
    });
    cascadeRejectedChildRequestIds = siblingChildRequests.map(
      (sibling: { id: string }) => sibling.id
    );
    if (cascadeRejectedChildRequestIds.length > 0) {
      await tx.familyGroupJoinRequest.updateMany({
        where: { id: { in: cascadeRejectedChildRequestIds } },
        data: {
          status: "REJECTED",
          reviewedAt: new Date(),
          reviewedBy: adminMemberId,
        },
      });
    }

    const outstandingTokens = await tx.partnerInviteToken.findMany({
      where: { familyGroupId: request.familyGroupId, confirmedAt: null },
      select: { id: true, invitedEmail: true },
    });
    revokedPartnerInviteTokens = outstandingTokens;
    if (outstandingTokens.length > 0) {
      await tx.partnerInviteToken.deleteMany({
        where: { familyGroupId: request.familyGroupId, confirmedAt: null },
      });
    }
  });

  for (const revoked of revokedPartnerInviteTokens) {
    logAudit({
      action: "FAMILY_GROUP_PARTNER_INVITE_REVOKED",
      memberId: adminMemberId,
      targetId: request.familyGroupId,
      entityType: "PartnerInviteToken",
      entityId: revoked.id,
      category: "family",
      outcome: "success",
      summary: "Partner invitation revoked",
      details: JSON.stringify({
        familyGroupId: request.familyGroupId,
        invitedEmail: revoked.invitedEmail,
        cause: "group_create_rejected",
      }),
      metadata: {
        familyGroupId: request.familyGroupId,
        invitedEmail: revoked.invitedEmail,
        cause: "group_create_rejected",
      },
    });
  }

  logAudit({
    action: "FAMILY_GROUP_CREATE_REJECTED",
    memberId: adminMemberId,
    targetId: request.familyGroupId,
    subjectMemberId: request.requesterId,
    entityType: "FamilyGroupJoinRequest",
    entityId: requestId,
    category: "family",
    outcome: "success",
    summary: "Family group creation request rejected",
    details: JSON.stringify({
      familyGroupId: request.familyGroupId,
      requestId,
      requestType: "GROUP_CREATE",
      rejectionReason: rejectionReason || undefined,
      cascadeRejectedChildRequestIds,
      revokedPartnerInviteTokenIds: revokedPartnerInviteTokens.map((t) => t.id),
      ...notifyAuditFields,
    }),
    metadata: {
      familyGroupId: request.familyGroupId,
      requestType: "GROUP_CREATE",
      rejectionReason: rejectionReason || null,
      cascadeRejectedChildRequestIds,
      revokedPartnerInviteTokenIds: revokedPartnerInviteTokens.map((t) => t.id),
      ...notifyAuditFields,
    },
  });

  // #1789: the requester's rejection email is suppressed when the admin chose
  // not to notify (default = notify).
  if (params.notifyMember !== false) {
    sendGroupCreateRejectedEmail(
      request.requester.email,
      request.requester.firstName,
      groupName,
      rejectionReason || undefined
    ).catch((err) => {
      logger.error({ err, requestId }, "Failed to send group create rejected email");
    });
  }

  logger.info(
    {
      requestId,
      requesterId: request.requesterId,
      requestType: "GROUP_CREATE",
      cascadeRejectedChildRequestIds,
    },
    "Family group creation request rejected"
  );

  return jsonResult({ success: true, action });
}
