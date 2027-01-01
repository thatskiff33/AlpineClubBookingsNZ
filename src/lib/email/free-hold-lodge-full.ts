import { resolveBookingCalendarRemoval } from "@/lib/booking-calendar-removal";
import { bookingOwnerEmailContext } from "@/lib/booking-email-contract";
import { bookingBumpedRebookAction } from "@/lib/email-message-notes";
import { EMAIL_DEFAULT_LODGE_NAME } from "@/lib/email-message-settings";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { bookingFreeHoldLodgeFullTemplate } from "@/lib/email-templates/free-hold-lodge-full";
import { renderEmailHtml } from "@/lib/email-theme";
import { sendEmail, type EmailSendOutcome } from "./core";

const TEMPLATE = "booking-free-hold-lodge-full";

/**
 * ALP-1431: tell the owner of a free booking left on hold that the lodge is full, so it
 * was cancelled and nothing was charged. Sent for the owed notice
 * (`free-hold-full-notices.ts`), whose event key makes it one email per cancellation.
 * The booking's "No emails" switch withholds it.
 */
export async function sendBookingFreeHoldLodgeFullEmail(data: {
  bookingId: string;
  /** The booking's owner, or null when an organisation owns it (#3369). */
  recipientMemberId: string | null;
  email: string;
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  lodgeId: string | null;
  /** #2430: the owner's `Member.canLogin`; false for an organisation. */
  recipientCanBookOnline: boolean;
  /** The sentence about account credit given back, empty when none was. */
  creditRestoredMessage: string;
  idempotencyKey: string;
}): Promise<EmailSendOutcome> {
  const calendar = await resolveBookingCalendarRemoval({
    bookingId: data.bookingId,
    recipientMemberId: data.recipientMemberId,
    deliveryAddress: data.email,
    templateName: TEMPLATE,
  });
  const rebook = bookingBumpedRebookAction(data.recipientCanBookOnline);
  return sendEmail({
    to: data.email,
    subject: `Booking Cancelled: Lodge Full - ${EMAIL_DEFAULT_LODGE_NAME}`,
    html: await renderEmailHtml(() => bookingFreeHoldLodgeFullTemplate({ ...data, calendarNote: calendar.note })),
    bookingContext: bookingOwnerEmailContext(data.bookingId, data.recipientMemberId),
    templateName: TEMPLATE,
    templateData: {
      firstName: data.firstName,
      checkIn: emailCalendarDay(data.checkIn),
      checkOut: emailCalendarDay(data.checkOut),
      guestCount: data.guestCount,
      creditRestoredMessage: data.creditRestoredMessage,
      calendarRemovalNote: calendar.note,
      rebookLabel: rebook.label,
      rebookPath: rebook.path,
    },
    attachments: calendar.attachments,
    lodgeId: data.lodgeId,
    idempotencyKey: data.idempotencyKey,
  });
}
