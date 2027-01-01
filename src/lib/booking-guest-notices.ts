/**
 * Telling people, after a booking change has committed, that they were put on a
 * booking or taken off one (ALP-1099). The change is saved by then, so nothing
 * here may throw: a failed notice that became a failed reply would invite
 * somebody to make the change again, and would skip whatever the caller still
 * owes after it (a refund, an additional charge, the audit entry).
 *
 * This is the only module that loads the two dispatchers
 * (`member-guest-add-call-sites.test.ts` holds that), so no caller writes its own
 * `try` and can leave a step outside it. The dispatchers log each failed send
 * themselves, but one can still reject when a read fails, or fail to load at all.
 *
 * Await these. An unsent consent request is not a lost courtesy but a bed held
 * (D-4) for a member nobody ever asked, which only the nightly sweep will clear,
 * and a `void` promise is exactly what a serverless freeze after the response
 * drops.
 *
 * Each dispatcher is loaded lazily, and only once somebody is owed a notice: it
 * pulls in the whole email/template graph.
 */
import type { BookingGuest } from "@prisma/client";

import logger from "@/lib/logger";
import {
  matchMemberGuestNotificationRows,
  type MemberGuestAddNotificationRow,
  type MemberGuestConsentWritePlanEntry,
} from "@/lib/member-guest-add-policy";
import type { MemberGuestAddActor } from "@/lib/member-guest-consent";
import type { MemberGuestWithdrawnContext } from "@/lib/member-guest-email-notes";

type NoticeFailureLog = {
  /** The door's own words, where the default does not say which door it was. */
  failureLogMessage?: string;
  /** Fields the log line carries beside the booking's id. */
  logContext?: Record<string, unknown>;
};

/** Everything a notice does, its preparation included, belongs inside `send`. */
async function logIfNoticeFails(
  bookingId: string,
  failureLogMessage: string,
  logContext: Record<string, unknown> | undefined,
  send: () => Promise<void>,
): Promise<void> {
  try {
    await send();
  } catch (err) {
    logger.error({ err, bookingId, ...logContext }, failureLogMessage);
  }
}

const MEMBER_GUEST_ADD_FAILURE = "Failed to dispatch member-guest add notifications";

/** Tells the member guests whose rows the caller matched inside its transaction. */
export async function noticeMemberGuestRowsAdded({
  bookingId,
  rows,
  actor,
  failureLogMessage = MEMBER_GUEST_ADD_FAILURE,
  logContext,
}: {
  bookingId: string;
  rows: readonly MemberGuestAddNotificationRow[];
  actor: MemberGuestAddActor;
} & NoticeFailureLog): Promise<void> {
  if (rows.length === 0) return;
  await logIfNoticeFails(bookingId, failureLogMessage, logContext, async () => {
    const { sendMemberGuestAddNotifications } = await import(
      "@/lib/member-guest-consent-notifications"
    );
    await sendMemberGuestAddNotifications({ bookingId, rows, actor });
  });
}

/**
 * Tells the member guests a create just added, matching the plan to the saved
 * guests first. For a caller whose create has already committed: every path of
 * the create route, the officer's copy and an approved policy exception.
 */
export async function noticeMemberGuestsAdded({
  booking,
  entriesByMemberId,
  actor,
  failureLogMessage = MEMBER_GUEST_ADD_FAILURE,
}: {
  booking: { id: string; guests: Array<{ id: string; memberId: string | null }> };
  entriesByMemberId: ReadonlyMap<string, MemberGuestConsentWritePlanEntry>;
  actor: MemberGuestAddActor;
  failureLogMessage?: string;
}): Promise<void> {
  // Nothing was planned, so nothing was written and nobody is owed anything:
  // every booking on a club with the module off, and every booking whose guests
  // are all inside the owner's family. Checked first so the ordinary create does
  // no work at all.
  if (entriesByMemberId.size === 0) return;
  await logIfNoticeFails(booking.id, failureLogMessage, undefined, async () => {
    const rows = matchMemberGuestNotificationRows({
      createdGuests: booking.guests,
      entriesByMemberId,
    });
    await noticeMemberGuestRowsAdded({ bookingId: booking.id, rows, actor, failureLogMessage });
  });
}

/** Tells member guests who had been told about this booking that they are off it. */
export async function noticeMemberGuestsWithdrawn({
  bookingId,
  targetMemberIds,
  context,
  failureLogMessage = "Failed to dispatch member-guest withdrawal notifications",
  logContext,
}: {
  bookingId: string;
  targetMemberIds: readonly string[];
  context: MemberGuestWithdrawnContext;
} & NoticeFailureLog): Promise<void> {
  if (targetMemberIds.length === 0) return;
  await logIfNoticeFails(bookingId, failureLogMessage, logContext, async () => {
    const { sendMemberGuestWithdrawnNotifications } = await import(
      "@/lib/member-guest-consent-notifications"
    );
    await sendMemberGuestWithdrawnNotifications({ bookingId, targetMemberIds, context });
  });
}

/**
 * MG4 (#2309): the cross-family member guests an edit took OFF the booking, for the
 * dispatch after its commit.
 *
 * A NON-NULL `consentStatus` IS THE WHOLE TEST, and it is the right one: it means a
 * consent record exists for this row, so the member was told something, either asked
 * (PENDING) or told they were on it (CONFIRMED), and being removed silently would leave
 * a false belief standing. A family-scope row (NULL) was never the subject of any
 * message, so removing it owes nobody an email.
 *
 * The ACTOR is excluded: a member using #2250 self-removal does not need an email
 * telling them what they just did.
 */
export function memberGuestsTakenOff(
  removed: ReadonlyArray<Pick<BookingGuest, "memberId" | "consentStatus">>,
  actorMemberId: string,
): Array<{ targetMemberId: string; context: "REQUEST_CANCELLED" | "TAKEN_OFF" }> {
  return removed.flatMap(({ memberId, consentStatus }) =>
    memberId == null || consentStatus == null || memberId === actorMemberId
      ? []
      // A request nobody has answered yet is "called off"; a settled place is "taken
      // off". The composed sentence tells them apart.
      : [{ targetMemberId: memberId, context: consentStatus === "PENDING" ? "REQUEST_CANCELLED" : "TAKEN_OFF" }],
  );
}

/**
 * The same, for an edit that took several off at once. Grouped by context so each
 * reader gets the sentence that matches what actually happened to them, rather
 * than one message covering both.
 */
export async function noticeEditWithdrawnMemberGuests({
  bookingId,
  withdrawn,
}: {
  bookingId: string;
  withdrawn: ReadonlyArray<{ targetMemberId: string; context: MemberGuestWithdrawnContext }>;
}): Promise<void> {
  for (const context of ["REQUEST_CANCELLED", "TAKEN_OFF"] as const) {
    await noticeMemberGuestsWithdrawn({
      bookingId,
      targetMemberIds: withdrawn
        .filter((entry) => entry.context === context)
        .map((entry) => entry.targetMemberId),
      context,
    });
  }
}

/**
 * #2284 (S2): tells FAMILY co-members (or the adults acting for them) that an add
 * put them on a booking, the missing half of #2250 self-removal. Runs whether or
 * not the memberGuests module is on. Pass every guest the change created: the
 * dispatcher keeps to family scope itself, so nobody the member-guest notice
 * reached is told twice.
 */
export async function noticeFamilyMembersAdded({
  bookingId,
  bookerMemberId,
  actorMemberId,
  addedGuests,
  failureLogMessage = "Failed to dispatch family booking-add notifications",
}: {
  bookingId: string;
  /** The booking OWNER, or null when it is owned by an Organisation (#3369). */
  bookerMemberId: string | null;
  /** Who made the change; never told about their own action. */
  actorMemberId: string;
  addedGuests: ReadonlyArray<{ memberId: string | null }>;
  failureLogMessage?: string;
}): Promise<void> {
  await logIfNoticeFails(bookingId, failureLogMessage, undefined, async () => {
    const addedMemberIds = addedGuests
      .map((guest) => guest.memberId)
      .filter((memberId): memberId is string => Boolean(memberId));
    if (addedMemberIds.length === 0) return;
    const { sendFamilyMemberBookingAddNotifications } = await import(
      "@/lib/family-booking-add-notifications"
    );
    await sendFamilyMemberBookingAddNotifications({
      bookingId,
      bookerMemberId,
      actorMemberId,
      addedMemberIds,
    });
  });
}
