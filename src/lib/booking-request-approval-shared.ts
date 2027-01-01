/**
 * Three approval-time steps the public booking-request pipeline
 * (`booking-request.ts`) and the school pipeline (`school-booking-request.ts`)
 * wrote out identically (#5398): the held booking's lodge read before the
 * approval transaction, and, after its commit, the member-guest notices and the report
 * of a substituted owner. They
 * belong with the other steps both pipelines share in `booking-request-shared.ts`
 * (its in-transaction clones and its post-commit helpers, such as
 * `notifyMemberGuestsHoldReleased`), and
 * sit in this sibling file only because that module is at its 700-line size
 * budget. Each pipeline keeps its own log text, and nothing else between the
 * two pipelines is merged here.
 */
import type { BookingRequest } from "@prisma/client";
import { logAudit } from "@/lib/audit";
import { noticeMemberGuestRowsAdded, noticeMemberGuestsWithdrawn } from "@/lib/booking-guest-notices";
import type { OwnerSubstitution } from "@/lib/booking-request-shared";
import { sendAdminOwnerSubstitutionAlert } from "@/lib/email";
import logger from "@/lib/logger";
import type { MemberGuestAddNotificationRow } from "@/lib/member-guest-add-policy";
import type { MemberGuestAddActor } from "@/lib/member-guest-consent";
import { prisma } from "@/lib/prisma";

/**
 * MG4-D-b (#2309), both approval pipelines (#5398): tell the member guests an
 * approval added, and those it dropped, AFTER the commit and outside both
 * advisory locks. Two directions, because an approval can do both at once: a
 * swap adds one member guest and drops another, and telling only the newcomer
 * would leave the person who was dropped believing they still have a bed.
 * Never fatal, and neither notice stops the other; each pipeline keeps its own
 * failure log text, and the line's `notice` field says which one was not sent.
 */
export async function notifyMemberGuestsAfterApproval(params: {
  conversion: {
    bookingId: string;
    memberGuestNotificationRows: readonly MemberGuestAddNotificationRow[];
    displacedMemberGuestIds: readonly string[];
  };
  actor: MemberGuestAddActor;
  bookingRequestId: string;
  failureLogMessage: string;
}): Promise<void> {
  const { conversion, actor, bookingRequestId, failureLogMessage } = params;
  await noticeMemberGuestRowsAdded({
    bookingId: conversion.bookingId,
    rows: conversion.memberGuestNotificationRows,
    actor,
    failureLogMessage,
    logContext: { bookingRequestId, notice: "added" },
  });
  await noticeMemberGuestsWithdrawn({
    bookingId: conversion.bookingId,
    targetMemberIds: conversion.displacedMemberGuestIds,
    context: "BOOKING_REQUEST_REPLACED",
    failureLogMessage,
    logContext: { bookingRequestId, notice: "withdrawn" },
  });
}

/**
 * Both approval pipelines' pre-transaction lodge read (#5398). A held booking
 * has already materialised the request's null/default lodge semantics into an
 * immutable concrete Booking.lodgeId. Read only that lock key before the
 * transaction; the full request and booking are re-read after global -> lodge
 * locks. Fresh approvals need no extra lookup. Returns null when the request
 * names a held booking that no longer exists: the caller refuses with its 409
 * ("Held booking was not found"), raised there because `BookingRequestError`
 * lives in `booking-request.ts`, which imports this module, and the module graph
 * allows no cycle (`INV-SSOT-008`).
 */
export async function findHeldApprovalLodge(
  request: Pick<BookingRequest, "heldBookingId" | "lodgeId">,
): Promise<{
  expectedHeldBookingId: string | null;
  expectedHeldLodgeId: string | null;
  approvalLodgeId: string | null;
} | null> {
  const expectedHeldBookingId = request.heldBookingId ?? null;
  const heldLodgeLocator = expectedHeldBookingId
    ? await prisma.booking.findUnique({
        where: { id: expectedHeldBookingId },
        select: { lodgeId: true },
      })
    : null;
  if (expectedHeldBookingId && !heldLodgeLocator) return null;
  const expectedHeldLodgeId = heldLodgeLocator?.lodgeId ?? null;
  const approvalLodgeId = expectedHeldLodgeId ?? request.lodgeId ?? null;
  return { expectedHeldBookingId, expectedHeldLodgeId, approvalLodgeId };
}

/**
 * Tell admins a held booking's owner failed re-validation at conversion and a fresh
 * contact was substituted (issue #1255 residual-risk decision 1): the booking, and any
 * Xero invoice, now bill the fresh contact rather than the intended one, so somebody
 * must reconcile the Xero contact. A log line, a durable audit row, and an email to
 * the Xero-sync-error audience (F20 residual #2 / #1377). Call it after the commit,
 * never on a replay. Each pipeline keeps its own wording.
 */
export async function reportOwnerSubstitution(params: {
  request: Parameters<typeof sendOwnerSubstitutionAdminAlert>[0]["request"];
  bookingId: string;
  adminMemberId: string;
  /** The booking's member after the conversion, or null when an organisation owns it. */
  subjectMemberId: string | null;
  ownerSubstitution: OwnerSubstitution;
  wording: { logMessage: string; auditSummary: string; failureLogMessage: string };
}): Promise<void> {
  const { request, bookingId, adminMemberId, subjectMemberId, ownerSubstitution, wording } = params;
  const { invalidMemberId, substituteMemberId, reason } = ownerSubstitution;
  logger.warn(
    { bookingRequestId: request.id, bookingId, invalidMemberId, substituteMemberId, reason },
    wording.logMessage
  );
  logAudit({
    action: "booking_request.owner_substituted",
    memberId: adminMemberId,
    actorMemberId: adminMemberId,
    subjectMemberId,
    targetId: request.id,
    entityType: "BookingRequest",
    entityId: request.id,
    category: "booking",
    outcome: "success",
    summary: wording.auditSummary,
    metadata: { bookingId, requestId: request.id, invalidMemberId, substituteMemberId, reason },
  });
  await sendOwnerSubstitutionAdminAlert({
    request,
    bookingId,
    ownerSubstitution,
    failureLogMessage: wording.failureLogMessage,
  });
}

/**
 * Fire-and-forget admin email alert that a held booking's owner was invalid at
 * conversion and a fresh non-login contact was substituted (F20 residual #2 /
 * #1377). Best-effort name lookups run outside the caller's transaction; ids are
 * the source of truth if a name is missing. A failed alert must NOT fail the
 * conversion (the booking is already committed), so it is caught and logged with
 * the caller-supplied message (each pipeline keeps its own log text).
 */
async function sendOwnerSubstitutionAdminAlert(params: {
  request: Pick<
    BookingRequest,
    | "id"
    | "contactFirstName"
    | "contactLastName"
    | "contactEmail"
    | "checkIn"
    | "checkOut"
  >;
  bookingId: string;
  ownerSubstitution: OwnerSubstitution;
  failureLogMessage: string;
}): Promise<void> {
  const { request, bookingId, ownerSubstitution, failureLogMessage } = params;
  try {
    const [intendedMember, substituteMember] = await Promise.all([
      ownerSubstitution.invalidMemberId
        ? prisma.member
            .findUnique({
              where: { id: ownerSubstitution.invalidMemberId },
              select: { firstName: true, lastName: true },
            })
            .catch(() => null)
        : // #3369: no intended member to name.
          Promise.resolve(null),
      prisma.member
        .findUnique({
          where: { id: ownerSubstitution.substituteMemberId },
          select: { firstName: true, lastName: true },
        })
        .catch(() => null),
    ]);
    const fullName = (
      member: { firstName?: string | null; lastName?: string | null } | null
    ): string | null => {
      const name = [member?.firstName, member?.lastName]
        .filter((part): part is string => Boolean(part && part.trim()))
        .join(" ")
        .trim();
      return name.length > 0 ? name : null;
    };
    await sendAdminOwnerSubstitutionAlert({
      requestId: request.id,
      bookingId,
      // #3369: no intended member when the held booking named an organisation.
      intendedMemberId: ownerSubstitution.invalidMemberId ?? "",
      intendedMemberName: fullName(intendedMember),
      substituteMemberId: ownerSubstitution.substituteMemberId,
      substituteMemberName: fullName(substituteMember),
      reason: ownerSubstitution.reason,
      requesterName:
        `${request.contactFirstName} ${request.contactLastName}`.trim(),
      requesterEmail: request.contactEmail,
      checkIn: request.checkIn,
      checkOut: request.checkOut,
    });
  } catch (err) {
    logger.error(
      {
        err,
        bookingRequestId: request.id,
        bookingId,
      },
      failureLogMessage
    );
  }
}
