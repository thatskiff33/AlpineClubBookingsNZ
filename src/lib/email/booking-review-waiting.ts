import type { BookingStatus } from "@prisma/client";
import { buildBookingRequestsHref } from "@/lib/admin-booking-requests-path";
import { getAppBaseUrl } from "@/lib/app-url";
import { composeOptionalEmailLine } from "@/lib/email-message-notes";
import { reviewWaitingCopy, type ReviewWaitingCause } from "@/lib/email-message-review-waiting";
import { adminBookingReviewWaitingTemplate } from "@/lib/email-templates/booking-review-waiting";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import type { AdminAlertRecipientsResult } from "./admin-alert-send-result";
import { sendToAdmins } from "./admin-alerts-shared";

/**
 * ALP-1385 (`INV-HOST-058`): tell the officers that an unconfirmed booking waits for
 * their decision. On the "Booking review required" preference, so muting new-booking
 * emails does not hide it. Sent for the owed notice
 * (`booking-review-waiting-notice.ts`).
 */
export async function sendAdminBookingReviewWaitingAlert(data: {
  cause: ReviewWaitingCause;
  bookingId: string;
  status: BookingStatus;
  memberName: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  reviewReason: string;
  memberReason: string | null;
}): Promise<AdminAlertRecipientsResult> {
  const reviewUrl = `${getAppBaseUrl()}${buildBookingRequestsHref("approvals", { bookingId: data.bookingId })}`;
  return sendToAdmins({
    subject: `Booking review required: ${data.memberName}`,
    html: await renderEmailHtml(() => adminBookingReviewWaitingTemplate({ ...data, reviewUrl })),
    templateName: "admin-booking-review-waiting",
    templateData: {
      ...reviewWaitingCopy(data.cause, data.status),
      memberName: data.memberName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      guestCount: data.guestCount,
      reviewReason: data.reviewReason,
      memberReasonLine: composeOptionalEmailLine("Member reason", data.memberReason, { trailing: "\n" }),
      reviewUrl,
    },
    preferenceKey: "adminBookingReviewRequired",
  });
}
