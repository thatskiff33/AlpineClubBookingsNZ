/** ALP-1431: `booking-free-hold-lodge-full`. Words: `email-message-free-hold-full.ts`. Sender: `src/lib/email/free-hold-lodge-full.ts`. */
import { FREE_HOLD_FULL_COPY } from "@/lib/email-message-free-hold-full";
import { bookingBumpedRebookAction } from "@/lib/email-message-notes";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import { escapeHtml } from "./escape";
import { alertBox, BASE_URL, button, heading, infoTable, layout, paragraph, supportContactSentence } from "./layout";

export function bookingFreeHoldLodgeFullTemplate(data: {
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  /** #2430: whether this owner can sign in and book again; if not, the button goes to the club's contact page. */
  recipientCanBookOnline: boolean;
  /** `creditRestoredMessageOf`, empty when no account credit came back. */
  creditRestoredMessage: string;
  /** #5249: `calendarRemovalNote`, empty when no calendar entry was offered. */
  calendarNote: string;
}): string {
  const rebook = bookingBumpedRebookAction(data.recipientCanBookOnline);
  return layout(`
    ${heading("Booking Cancelled: Lodge Full")}
    ${paragraph("Hi " + escapeHtml(data.firstName) + ", " + escapeHtml(FREE_HOLD_FULL_COPY.cancelled))}
    ${infoTable([
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Guests", value: String(data.guestCount) },
    ])}
    ${alertBox(FREE_HOLD_FULL_COPY.notCharged, "info")}${data.creditRestoredMessage ? alertBox(escapeHtml(data.creditRestoredMessage), "success") : ""}${data.calendarNote ? paragraph(escapeHtml(data.calendarNote)) : ""}
    ${paragraph(escapeHtml(FREE_HOLD_FULL_COPY.next))}
    ${button(rebook.label, BASE_URL + rebook.path)}
    ${supportContactSentence("If you have any questions, contact the club at ")}
  `);
}
