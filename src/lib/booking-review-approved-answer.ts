import { answerWithin } from "@/lib/answer-within";
import { logAudit } from "@/lib/audit";
import { type ApprovalEmail, sendReviewApprovedNotice } from "@/lib/booking-review-approved-notice";
import { scheduleAfterResponse } from "@/lib/schedule-after-response";

/** How long the officer's approval waits to hear what became of its email. */
const APPROVAL_EMAIL_WAIT_MS = 10_000;

/** What the officer is told: `not_known_yet` when the wait ran out first. */
export type ApprovalEmailAnswer = ApprovalEmail | "not_known_yet";

const AUDIT_SUMMARY: Record<ApprovalEmail, string> = {
  sent: "Booking approval email sent",
  contact_club: "Booking approval email sent, asking the member to contact the club about payment",
  withheld: "Booking approval email withheld: emails are off for the booking",
  not_sent: "Booking approval email not sent",
  superseded: "Booking approval email not needed: the booking changed after it was approved",
};

const AUDIT_OUTCOME: { [email in ApprovalEmail]?: "failure" | "blocked" } = { not_sent: "failure", withheld: "blocked" };

/**
 * Sends the approval email and answers within `APPROVAL_EMAIL_WAIT_MS`, so a
 * mail server that stalls cannot hold the officer's request (ALP-1281). Call it
 * after the approval's own audit row. The send carries on past the wait, and the
 * server is asked to stay up for it: its outcome gets its own audit row, and a
 * late failure still revokes the link it made.
 */
export async function answerWithReviewApprovedNotice(
  notice: Parameters<typeof sendReviewApprovedNotice>,
  officer: { memberId: string; subjectMemberId: string | null; ipAddress: string },
): Promise<ApprovalEmailAnswer> {
  const [bookingId] = notice;
  const { memberId, subjectMemberId, ipAddress } = officer;
  const sending = sendReviewApprovedNotice(...notice).then((approvalEmail) => {
    logAudit({
      action: "booking.review.approval_email",
      memberId,
      targetId: bookingId,
      subjectMemberId,
      entityType: "Booking",
      entityId: bookingId,
      category: "booking",
      outcome: AUDIT_OUTCOME[approvalEmail] ?? "success",
      summary: AUDIT_SUMMARY[approvalEmail],
      memberDisclosure: { visibility: "internal" },
      metadata: { approvalEmail },
      ipAddress,
    });
    return approvalEmail;
  });
  scheduleAfterResponse(async () => void (await sending));
  return answerWithin(sending, APPROVAL_EMAIL_WAIT_MS, () => "not_known_yet" as const);
}
