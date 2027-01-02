/**
 * ALP-1385 (`INV-HOST-058`): the officers' `admin-booking-review-waiting` email. A
 * booking not yet confirmed was stopped, or sent in by its member, because a child has
 * a night with no agreed adult. Its words, shared by the HTML and the editable body
 * (`INV-SSOT`), and its email registry entries, combined by
 * `email-message-external-alerts.ts`. Not `admin-minors-review`: that one says a paid
 * booking changed. A leaf.
 */
import type { BookingStatus } from "@prisma/client";
import { DRAFT_LIFETIME_HOURS } from "@/lib/draft-lifetime";
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

/**
 * What made the booking wait: the hold job when it fell due, a booking with nothing left
 * to pay that was due to be booked (`INV-MOD-065`), which its approval does or, where its
 * money is somebody else's to settle, the next edit, one like it in a full lodge that could
 * not be cancelled either because it had been invoiced or paid or hosts a group somebody
 * has joined, its member sending it in,
 * someone joining a group, or a group joiner opening their payment link (`INV-HOST-060`).
 */
const REVIEW_WAITING_CAUSES = ["hold-stopped", "free-hold", "free-then-edit", "free-no-room", "free-hosts-group", "member-sent", "group-join", "group-join-link"] as const;
export type ReviewWaitingCause = (typeof REVIEW_WAITING_CAUSES)[number];

/** The cause an owed email was recorded with; an unknown one reads as the hold job's. */
export function reviewWaitingCauseOf(payload: unknown): ReviewWaitingCause {
  const stored = (payload as { cause?: unknown } | null)?.cause;
  return REVIEW_WAITING_CAUSES.find((cause) => cause === stored) ?? "hold-stopped";
}

/** What happens to the beds meanwhile, by where the booking waits. */
function bedsNote(cause: ReviewWaitingCause, status: BookingStatus): string {
  // Before the cause: an edit can park a stopped hold, which then keeps its beds.
  if (status === "AWAITING_REVIEW") return "It keeps its beds while it waits.";
  if (cause === "hold-stopped") {
    return "A booking on hold usually keeps no beds while it waits, so please decide soon. Once you approve it, open the booking and press Confirm pending guests now, or leave it for the next hold run, which confirms it if the lodge still has room.";
  }
  if (cause === "free-hold") {
    return "It keeps no beds while it waits, so please decide soon. There is nothing to pay, so approving it confirms it at once if the lodge still has room.";
  }
  if (cause === "free-then-edit") {
    return "It keeps no beds while it waits, so please decide soon. There is nothing to pay. Approving it does not confirm it: once you have, open the booking and save a change to it, which confirms it if the lodge still has room.";
  }
  if (cause === "free-no-room") {
    return "It keeps no beds while it waits. Decline it to cancel it. To book it instead, free a bed and approve it, then open the booking and save a change to it.";
  }
  if (cause === "free-hosts-group") {
    return "It keeps no beds while it waits. Declining it cancels it, closes its group, and cancels any joiner's booking that the organiser pays for or that is still on hold. To book it instead, free a bed and approve it. If that does not confirm it, open the booking and save a change to it.";
  }
  if (cause === "group-join-link") {
    return "A place in a group usually keeps no beds until it is paid for, so please decide soon. Once you approve it, a new payment link is emailed to them.";
  }
  if (status === "DRAFT") return `The lodge was full, so it keeps no beds, and a draft is removed ${DRAFT_LIFETIME_HOURS} hours after it was saved. Please decide soon.`;
  return "It usually keeps no beds while it waits, so please decide soon.";
}

const FREE_BUT_CHILD_ALONE =
  "A booking that was not confirmed yet has nothing left to pay and was due to be confirmed, but a child on it has a night with no adult who has agreed to come. It was not confirmed. It waits for an officer to decide.";

const WAITING_NOTE: Record<ReviewWaitingCause, string> = {
  "hold-stopped":
    "A booking on hold was due to be confirmed, but a child on it has a night with no adult who has agreed to come. It was not confirmed and nothing was charged. It waits for an officer to decide.",
  "free-hold": FREE_BUT_CHILD_ALONE,
  "free-then-edit": FREE_BUT_CHILD_ALONE,
  "free-no-room":
    "Someone left a booking that was not confirmed yet, or agreed to come on it, and it has nothing left to pay. The lodge has no room for everyone still on it. It has an invoice, a bank transfer or an earlier payment, so it was neither confirmed nor cancelled. It waits for an officer to decide.",
  "free-hosts-group":
    "Someone left a booking that was not confirmed yet, or agreed to come on it, and it has nothing left to pay. The lodge has no room for everyone still on it. It hosts a group that other people have joined, so it was neither confirmed nor cancelled. It waits for an officer to decide.",
  "member-sent":
    "A member sent this booking to an officer, because a child on it has a night with no adult who has agreed to come. It is not confirmed and nothing was charged. It waits for an officer to decide.",
  "group-join":
    "Someone joined a group booking, and a child on their own booking has a night with no adult who has agreed to come. It is not confirmed and nothing was charged. It waits for an officer to decide.",
  "group-join-link":
    "Someone who joined a group booking went to pay for their place, but a child on their own booking has a night with no adult who has agreed to come. Their card payment did not go ahead. It waits for an officer to decide.",
};

/** The email's changing words. Unescaped: the HTML escapes at its own edge. */
export function reviewWaitingCopy(cause: ReviewWaitingCause, status: BookingStatus) {
  return {
    waitingNote: WAITING_NOTE[cause],
    waitingBedsNote: bedsNote(cause, status),
  };
}

export const REVIEW_WAITING_DEFAULTS = {
  "admin-booking-review-waiting": {
    "defaultSubject": "Booking review required: {{memberName}}",
    "defaultBody": "Booking Review Required\n\n{{waitingNote}}\n\n{{reviewReason}}\n\n{{waitingBedsNote}}\n\nMember: {{memberName}}\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nGuests: {{guestCount}}\n{{memberReasonLine}}\nOpen Approvals: {{reviewUrl}}"
  },
} as const;

/** What happened, which nights, what to do about the beds, and where: an edited body must keep these. */
export const REVIEW_WAITING_REQUIRED_TOKENS: Partial<Record<EmailAuditTemplateName, string[]>> = {
  "admin-booking-review-waiting": ["waitingNote", "reviewReason", "waitingBedsNote", "reviewUrl"],
};

export const REVIEW_WAITING_TRIGGERS: Partial<Record<EmailAuditTemplateName, { triggerSummary: string; frequency: string }>> = {
  "admin-booking-review-waiting": {
    triggerSummary:
      "A booking on hold, or one with nothing left to pay, was due to be confirmed, a member sent an unpaid booking in, or someone joined a group or went to pay for their place in one, and a child on it has a night with no adult who has agreed to come. Also a booking with nothing left to pay that the lodge has no room for, when it was already invoiced or paid, or hosts a group that others have joined",
    frequency:
      "Once each time a booking starts to wait. If it could not be sent, it is tried again for up to seven days while the booking still waits",
  },
};

export const REVIEW_WAITING_SAMPLES = {
  "admin-booking-review-waiting": {
    ...reviewWaitingCopy("hold-stopped", "PENDING"),
    memberReasonLine: "",
  },
};

/** The tokens this email adds to the registry's approved list. */
export const REVIEW_WAITING_TOKENS = ["waitingNote", "waitingBedsNote", "memberReasonLine"] as const;
