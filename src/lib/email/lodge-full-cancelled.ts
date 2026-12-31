import { resolveBookingCalendarRemoval } from "@/lib/booking-calendar-removal";
import { bookingOwnerEmailContext, buildBookingDetailUrl } from "@/lib/booking-email-contract";
import { formatBookingReference } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { bookingBumpedRebookAction } from "@/lib/email-message-notes";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { adminLodgeFullBookingCancelledTemplate, bookingLodgeFullCancelledTemplate } from "@/lib/email-templates/lodge-full-cancelled";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { renderEmailHtml } from "@/lib/email-theme";
import {
  lodgeFullCreditRestoredMessage,
  lodgeFullGoingBack,
  lodgeFullRefundMessage,
  type LodgeFullCancellationFigures,
} from "@/lib/lodge-full-cancellation-figures";
import { LODGE_FULL_PLACE_COPY, type LodgeFullCancelledPlace } from "@/lib/lodge-full-cancelled-place";
import { formatCents } from "@/lib/utils";
import type { AdminAlertRecipientsResult } from "./admin-alert-send-result";
import { sendToAdmins } from "./admin-alerts-shared";
import { sendEmail, type EmailSendOutcome } from "./core";
import { BOOKING_LODGE_FULL_CANCELLED_TEMPLATE } from "./owed-notice-templates";

/**
 * ALP-1376: tell the booking's owner that the lodge was full when their payment
 * arrived, so the booking was cancelled, and what goes back. Sent for the owed
 * notice (`lodge-full-cancellation-notices.ts`), whose event key makes it one
 * email per cancellation. The booking's "No emails" switch withholds it.
 */
export async function sendBookingLodgeFullCancelledEmail(data: {
  bookingId: string;
  /** The booking's owner, or null when an organisation owns it (#3369). */
  recipientMemberId: string | null;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  lodgeId: string | null;
  figures: LodgeFullCancellationFigures;
  place: LodgeFullCancelledPlace;
  /** #2430: the owner's `Member.canLogin`; false for an organisation. */
  recipientCanBookOnline: boolean;
  /** Absent only for a cancellation whose notice could not be recorded as owed. */
  idempotencyKey?: string;
}, format: ClubFormat): Promise<EmailSendOutcome> {
  // #5249: a member offered a calendar entry gets its cancellation and a note.
  const calendar = await resolveBookingCalendarRemoval({
    bookingId: data.bookingId,
    recipientMemberId: data.recipientMemberId,
    deliveryAddress: data.email,
    templateName: BOOKING_LODGE_FULL_CANCELLED_TEMPLATE,
  });
  const copy = LODGE_FULL_PLACE_COPY[data.place];
  const money = (cents: number) => formatCents(cents, format);
  const rebook = bookingBumpedRebookAction(data.recipientCanBookOnline);
  return sendEmail({
    to: data.email,
    subject: `${copy.memberHeading} - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => bookingLodgeFullCancelledTemplate({ ...data, calendarNote: calendar.note }, format)),
    bookingContext: bookingOwnerEmailContext(data.bookingId, data.recipientMemberId),
    templateName: BOOKING_LODGE_FULL_CANCELLED_TEMPLATE,
    templateData: {
      firstName: data.firstName,
      cancelledHeading: copy.memberHeading,
      cancelledPlaceNote: copy.memberNote,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      refundMessage: lodgeFullRefundMessage(data.figures, money),
      creditRestoredMessage: lodgeFullCreditRestoredMessage(data.figures, money),
      calendarRemovalNote: calendar.note,
      rebookLabel: rebook.label,
      rebookPath: rebook.path,
    },
    attachments: calendar.attachments,
    lodgeId: data.lodgeId,
    idempotencyKey: data.idempotencyKey,
  });
}

/**
 * ALP-1376: tell the officers a paid booking was cancelled because the lodge
 * was full, and what goes back. Admin audience through `sendToAdmins` on the
 * `adminPaymentFailure` preference, the officers this cancellation's money
 * alerts already reach; a club can switch it off under Delivery Rules.
 */
export async function sendAdminLodgeFullBookingCancelledAlert(data: {
  memberName: string;
  bookingId: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  figures: LodgeFullCancellationFigures;
  place: LodgeFullCancelledPlace;
}, format: ClubFormat): Promise<AdminAlertRecipientsResult> {
  const copy = LODGE_FULL_PLACE_COPY[data.place];
  const bookingUrl = buildBookingDetailUrl(data.bookingId);
  return sendToAdmins({
    subject: `${copy.officersHeading}: ${data.memberName}`,
    html: await renderEmailHtml(() => adminLodgeFullBookingCancelledTemplate({ ...data, bookingUrl }, format)),
    templateName: "admin-lodge-full-booking-cancelled",
    templateData: {
      memberName: data.memberName,
      cancelledHeading: copy.officersHeading,
      cancelledPlaceNote: copy.officersNote,
      bookingReference: formatBookingReference(data.bookingId),
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      guestCount: data.guestCount,
      goingBack: lodgeFullGoingBack(data.figures, (cents) => formatCents(cents, format)),
      bookingUrl,
    },
    preferenceKey: "adminPaymentFailure",
  });
}
