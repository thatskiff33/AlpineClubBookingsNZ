/**
 * ALP-1385: the officers' email about an unconfirmed booking that waits for their
 * decision. Its words are `email-message-review-waiting.ts`'s, shared with the
 * admin-editable body (`INV-SSOT`). Sender: `src/lib/email/booking-review-waiting.ts`.
 */
import type { BookingStatus } from "@prisma/client";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { reviewWaitingCopy, type ReviewWaitingCause } from "@/lib/email-message-review-waiting";
import { escapeHtml } from "./escape";
import { alertBox, button, heading, infoTable, layout, paragraph } from "./layout";

export function adminBookingReviewWaitingTemplate(data: {
  cause: ReviewWaitingCause;
  status: BookingStatus;
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  /** The nights, as the review records them. */
  reviewReason: string;
  /** The member's own words; null when the hold job stopped the booking. */
  memberReason: string | null;
  reviewUrl: string;
}): string {
  const copy = reviewWaitingCopy(data.cause, data.status);
  return layout(`
    ${heading("Booking Review Required")}
    ${paragraph(escapeHtml(copy.waitingNote))}
    ${alertBox(escapeHtml(data.reviewReason), "warning")}
    ${paragraph(escapeHtml(copy.waitingBedsNote))}
    ${infoTable([
      { label: "Member", value: escapeHtml(data.memberName) },
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Guests", value: String(data.guestCount) },
      ...(data.memberReason ? [{ label: "Member reason", value: escapeHtml(data.memberReason) }] : []),
    ])}
    ${button("Open Approvals", data.reviewUrl, { sameOrigin: true })}
  `);
}
