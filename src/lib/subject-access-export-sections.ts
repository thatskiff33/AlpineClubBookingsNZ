import "server-only";

import type { BookingRequestStatus } from "@prisma/client";
import { isMemberWholeLodgeRequest } from "@/lib/booking-request";
import { getMemberCreditBalance } from "@/lib/member-credit";
import { toMyWholeLodgeRequestStatus } from "@/lib/member-whole-lodge-requests";
import { calendarDateOfDateOnlyInstant } from "@/lib/club-time";
import { prisma } from "@/lib/prisma";
import { readAppealHandBacks } from "@/lib/refund-appeal-outcome";
import { readAdditionalSubjectRecords } from "@/lib/subject-access-export-additional";

/**
 * Who the sections are read for. A member is keyed by id (and their own email,
 * for records filed by address). A non-member is keyed by the email they gave
 * on an application or booking request, or by the exact id of their guest row:
 * a guest row holds no email, so it is never matched from anyone's address.
 */
export type SubjectAccessKey =
  | { readonly memberId: string; readonly email: string | null }
  | { readonly email: string }
  | { readonly guestId: string };

/**
 * The subject-only sections beyond the original export's profile, bookings,
 * chores, subscriptions and activity (#4915). Every read is filtered to the
 * subject and every projection is explicit, so a credential column or another
 * person's fields never leave by default.
 */
export async function buildSubjectAccessSections(key: SubjectAccessKey) {
  const memberId = "memberId" in key ? key.memberId : null;
  // Records filed only by address (applications, requests sent signed out, the
  // email log, suppressions) are a member's only when the address is theirs
  // alone: member emails are not unique, and a
  // dependant sharing a parent's address must not receive the parent's mail.
  const keyEmail = "email" in key ? key.email : null;
  const emailKeyedRecords = memberId && keyEmail && !(await memberOwnsEmailAddress(memberId, keyEmail))
    ? ("withheld: address shared with another member record" as const)
    : ("included" as const);
  const email = emailKeyedRecords === "included" ? keyEmail : null;
  const address = email ? { equals: email, mode: "insensitive" as const } : null;

  const [guestAppearances, bookingRequests, applications, emailLog, emailSuppressions] = await Promise.all([
    readGuestAppearances(memberId ? { memberId } : "guestId" in key ? { id: key.guestId, memberId: null } : null),
    // A member's requests are the ones they sent signed in or from their own
    // address; a non-member's are the ones sent from their address.
    memberId || address
      ? prisma.bookingRequest.findMany({
          where: {
            OR: [
              ...(memberId ? [{ requestedByMemberId: memberId }] : []),
              ...(address ? [{ contactEmail: address }] : []),
            ],
          },
          orderBy: { createdAt: "asc" },
          select: {
            type: true, status: true, exclusivityRequested: true, requestedByMemberId: true, contactFirstName: true, contactLastName: true, contactEmail: true,
            contactPhone: true, checkIn: true, checkOut: true, message: true, schoolName: true,
            indicativePriceCents: true, priceCents: true, acceptedPriceCents: true,
            declineReason: true, responseMessage: true, createdAt: true,
          },
        })
      : [],
    address
      ? prisma.memberApplication.findMany({
          where: { applicantEmail: address },
          orderBy: { createdAt: "asc" },
          select: {
            applicantFirstName: true, applicantLastName: true, applicantEmail: true,
            applicantDateOfBirth: true, applicantPhone: true, applicantAddress: true,
            status: true, reviewedAt: true, createdAt: true,
          },
        })
      : [],
    address
      ? prisma.emailLog.findMany({
          where: { to: address },
          orderBy: { createdAt: "asc" },
          select: { subject: true, templateName: true, status: true, sentAt: true, createdAt: true },
        })
      : [],
    address
      ? prisma.emailSuppression.findMany({
          where: { email: address },
          select: { reason: true, eventCount: true, suppressedAt: true, lastEventAt: true, clearedAt: true },
        })
      : [],
  ]);

  const shared = {
    emailKeyedRecords,
    guestAppearances,
    bookingRequests: bookingRequests.map((request) => toSubjectAccessBookingRequest(request)),
    applications: applications.map((application) => ({
      ...application,
      applicantDateOfBirth: application.applicantDateOfBirth
        ? calendarDateOfDateOnlyInstant(application.applicantDateOfBirth)
        : null,
    })),
    emailLog,
    emailSuppressions,
  };
  if (!memberId) return { ...shared, ...emptyMemberSections() };
  return { ...shared, ...(await readMemberSections(memberId)) };
}

type BookingRequestExportRow = {
  readonly status: BookingRequestStatus;
  readonly exclusivityRequested: boolean;
  readonly requestedByMemberId: string | null;
  readonly checkIn: Date;
  readonly checkOut: Date;
  readonly indicativePriceCents: number | null;
  readonly priceCents: number | null;
  readonly acceptedPriceCents: number | null;
};

/**
 * One booking request as the file shows it. A member's whole-lodge request
 * (the rows "My requests" lists, by `isMemberWholeLodgeRequest`) carries the
 * member-facing status from the one mapping in `member-whole-lodge-requests.ts`
 * and none of its price fields: the officer-side states (`PRICED`, `QUOTED`,
 * `QUERY_PENDING`...) and unsent prices are not disclosed (owner decision,
 * 15 Nov 2026, #4915; #2263). Other requests, a school's whole-lodge request
 * included, keep their stored status and the prices quoted to the requester.
 * The requesting member's id never leaves: it may name another member.
 */
export function toSubjectAccessBookingRequest<Row extends BookingRequestExportRow>(row: Row) {
  const { exclusivityRequested, requestedByMemberId, indicativePriceCents, priceCents, acceptedPriceCents, ...request } = row;
  const dates = {
    checkIn: calendarDateOfDateOnlyInstant(row.checkIn),
    checkOut: calendarDateOfDateOnlyInstant(row.checkOut),
  };
  if (isMemberWholeLodgeRequest({ requestedByMemberId, exclusivityRequested })) {
    return { ...request, ...dates, wholeLodge: true, status: toMyWholeLodgeRequestStatus(row.status) };
  }
  return { ...request, ...dates, wholeLodge: exclusivityRequested, indicativePriceCents, priceCents, acceptedPriceCents };
}

async function memberOwnsEmailAddress(memberId: string, email: string): Promise<boolean> {
  const holders = await prisma.member.findMany({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  });
  return holders.length === 1 && holders[0]!.id === memberId;
}

async function readGuestAppearances(where: { memberId: string } | { id: string; memberId: null } | null) {
  if (!where) return [];
  // The subject's OWN guest row on any booking, theirs or someone else's, with
  // that booking's dates and lodge only: never the booker or a co-guest.
  const rows = await prisma.bookingGuest.findMany({
    where,
    orderBy: [{ stayStart: "asc" }, { id: "asc" }],
    select: {
      firstName: true, lastName: true, ageTier: true, isMember: true,
      stayStart: true, stayEnd: true, priceCents: true, consentStatus: true,
      arrivedAt: true, departedAt: true, createdAt: true,
      booking: { select: { checkIn: true, checkOut: true, status: true, lodge: { select: { name: true } } } },
      nights: { orderBy: { stayDate: "asc" }, select: { stayDate: true, priceCents: true } },
    },
  });
  return rows.map(({ booking, nights, ...guest }) => ({
    ...guest,
    stayStart: calendarDateOfDateOnlyInstant(guest.stayStart),
    stayEnd: calendarDateOfDateOnlyInstant(guest.stayEnd),
    booking: {
      checkIn: calendarDateOfDateOnlyInstant(booking.checkIn),
      checkOut: calendarDateOfDateOnlyInstant(booking.checkOut),
      status: booking.status,
      lodge: booking.lodge.name,
    },
    nights: nights.map((night) => ({ stayDate: calendarDateOfDateOnlyInstant(night.stayDate), priceCents: night.priceCents })),
  }));
}

async function readMemberSections(memberId: string) {
  const [
    accessRoles, credits, creditBalanceCents, familyGroups, partnerLinks, refundRequests,
    cancellationRequests, changeRequests, inductions, notificationPreferences, hutLeaderAssignments,
    issueReports, maintenanceReports, posts, photos, moneyLines, additionalRecords,
  ] = await Promise.all([
    prisma.memberAccessRole.findMany({
      where: { memberId },
      select: { role: true, roleDefinition: { select: { label: true } }, createdAt: true },
    }),
    prisma.memberCredit.findMany({
      where: { memberId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        amountCents: true, type: true, description: true, createdAt: true,
        sourceBookingId: true, appliedToBookingId: true,
        noteAllocations: { select: { amountCents: true, appliedToBookingId: true, createdAt: true } },
        // #5204: a backed lot's slices on booking invoices, and what a restoration handed back.
        cashAllocations: { select: { heldCents: true, returningCents: true, appliedToBookingId: true, createdAt: true } },
        cashReturns: { select: { amountCents: true, createdAt: true } },
      },
    }),
    getMemberCreditBalance(memberId),
    // The link itself (the group and the other members' names), never their records.
    prisma.familyGroupMember.findMany({
      where: { memberId },
      select: {
        joinedAt: true,
        familyGroup: {
          select: {
            name: true,
            memberships: { select: { member: { select: { firstName: true, lastName: true } } } },
          },
        },
      },
    }),
    prisma.memberPartnerLink.findMany({
      where: { OR: [{ memberAId: memberId }, { memberBId: memberId }] },
      select: {
        memberAId: true, status: true, confirmedAt: true, createdAt: true,
        memberA: { select: { firstName: true, lastName: true } },
        memberB: { select: { firstName: true, lastName: true } },
      },
    }),
    prisma.refundRequest.findMany({
      where: { memberId },
      select: {
        id: true, bookingId: true, reason: true, requestedAmountCents: true, approvedAmountCents: true,
        status: true, reviewedAt: true, createdAt: true,
      },
    }),
    prisma.membershipCancellationRequestParticipant.findMany({
      where: { memberId },
      select: {
        status: true, reason: true, confirmedAt: true, declinedAt: true, cancelledAt: true, createdAt: true,
        request: { select: { status: true, submittedAt: true, completedAt: true } },
      },
    }),
    prisma.bookingChangeRequest.findMany({
      where: { requestedByMemberId: memberId },
      select: {
        bookingId: true, kind: true, status: true, reason: true, memberMessage: true,
        reviewedAt: true, cancelledAt: true, createdAt: true,
      },
    }),
    prisma.memberInduction.findMany({
      where: { memberId },
      select: {
        kind: true, status: true, inductionDate: true, completedAt: true, requiredSignOffs: true, createdAt: true,
        signOffs: { select: { signerName: true, signerRole: true, signedAt: true, declarationAccepted: true } },
      },
    }),
    prisma.notificationPreference.findMany({ where: { memberId }, omit: { id: true, memberId: true } }),
    prisma.hutLeaderAssignment.findMany({
      where: { memberId },
      select: { startDate: true, endDate: true, isCustodian: true, lodge: { select: { name: true } } },
    }),
    prisma.issueReport.findMany({
      where: { memberId },
      select: { pageUrl: true, pageTitle: true, description: true, createdAt: true, resolvedAt: true },
    }),
    prisma.maintenanceReport.findMany({
      where: { memberId },
      select: {
        summary: true, status: true, reporterName: true, reporterContact: true, createdAt: true, resolvedAt: true,
        lodge: { select: { name: true } },
        answers: { select: { questionId: true, answerText: true } },
      },
    }),
    prisma.clubPost.findMany({
      where: { authorMemberId: memberId },
      select: { authorName: true, content: true, postedAt: true, hiddenAt: true, removedAt: true },
    }),
    prisma.mediaImage.findMany({
      where: { photoOfMembers: { some: { id: memberId } } },
      select: { contentType: true, altText: true, data: true, createdAt: true },
    }),
    prisma.memberMoneyLine.findMany({
      where: { memberId },
      select: {
        account: true, side: true, amountCents: true, grossCents: true, netCents: true, taxCents: true, bookingId: true,
        journal: { select: { currency: true, event: { select: { effectiveDate: true, recordedAt: true } } } },
      },
    }),
    readAdditionalSubjectRecords(memberId),
  ]);
  const handBacks = await readAppealHandBacks(prisma, refundRequests);

  return {
    accessRoles: accessRoles.map((row) => ({
      role: row.role ?? row.roleDefinition?.label ?? null,
      createdAt: row.createdAt,
    })),
    credits,
    creditBalanceCents,
    familyGroups: familyGroups.map((row) => ({
      name: row.familyGroup.name,
      joinedAt: row.joinedAt,
      members: row.familyGroup.memberships.map(({ member }) => `${member.firstName} ${member.lastName}`),
    })),
    partnerLinks: partnerLinks.map((link) => {
      const partner = link.memberAId === memberId ? link.memberB : link.memberA;
      return {
        partner: `${partner.firstName} ${partner.lastName}`,
        status: link.status,
        confirmedAt: link.confirmedAt,
        createdAt: link.createdAt,
      };
    }),
    refundRequests: refundRequests.map(({ id, ...request }) => ({
      ...request,
      declinedAmountCents: handBacks.get(id)?.handBackDeclinedCents ?? 0,
    })),
    cancellationRequests,
    changeRequests,
    inductions,
    notificationPreferences,
    hutLeaderAssignments: hutLeaderAssignments.map((row) => ({
      startDate: calendarDateOfDateOnlyInstant(row.startDate),
      endDate: calendarDateOfDateOnlyInstant(row.endDate),
      isCustodian: row.isCustodian,
      lodge: row.lodge.name,
    })),
    issueReports,
    maintenanceReports: maintenanceReports.map(({ lodge, ...report }) => ({ ...report, lodge: lodge.name })),
    posts,
    photos: photos.map(({ data, ...photo }) => ({ ...photo, base64: Buffer.from(data).toString("base64") })),
    moneyLines,
    additionalRecords,
  };
}

/** A non-member has no member-keyed records: the same keys, empty, so the file keeps one shape. */
function emptyMemberSections() {
  return {
    accessRoles: [], credits: [], creditBalanceCents: null, familyGroups: [], partnerLinks: [],
    refundRequests: [], cancellationRequests: [], changeRequests: [], inductions: [],
    notificationPreferences: [], hutLeaderAssignments: [], issueReports: [], maintenanceReports: [],
    posts: [], photos: [], moneyLines: [], additionalRecords: null,
  };
}
