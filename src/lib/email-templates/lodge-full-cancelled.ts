/**
 * ALP-1376: a payment arrived for a booking that held no beds, the lodge had
 * filled, and the booking was cancelled. The member's notice, and the
 * officers'. Neither says a card refund was made: the wording of the money is
 * `lodge-full-cancellation-figures.ts`'s, shared with the admin-editable bodies
 * (`INV-SSOT`). Senders: `src/lib/email/lodge-full-cancelled.ts`.
 */
import { bookingCancelledRefundMade } from "@/lib/booking-modified-email-copy";
import { formatBookingReference } from "@/lib/booking-reference";
import type { ClubFormat } from "@/lib/club-format";
import { bookingBumpedRebookAction } from "@/lib/email-message-notes";
import { emailCalendarDay } from "@/lib/email-templates-club-time";
import {
  lodgeFullCreditRestoredMessage,
  lodgeFullGoingBack,
  lodgeFullRefundMessage,
  type LodgeFullCancellationFigures,
} from "@/lib/lodge-full-cancellation-figures";
import { LODGE_FULL_PLACE_COPY, type LodgeFullCancelledPlace } from "@/lib/lodge-full-cancelled-place";
import { escapeHtml } from "./escape";
import { alertBox, BASE_URL, button, formatCents, heading, infoTable, layout, paragraph, supportContactSentence } from "./layout";

export function bookingLodgeFullCancelledTemplate(data: {
  firstName: string;
  checkIn: Date;
  checkOut: Date;
  figures: LodgeFullCancellationFigures;
  /** Whose place was cancelled: a split booking's member may still have their own. */
  place: LodgeFullCancelledPlace;
  /** #2430: whether this owner can sign in and book again; if not, the button goes to the club's contact page. */
  recipientCanBookOnline: boolean;
  /** #5249: `calendarRemovalNote`, empty when no calendar entry was offered. */
  calendarNote: string;
}, format: ClubFormat): string {
  const { figures } = data;
  const copy = LODGE_FULL_PLACE_COPY[data.place];
  const money = (cents: number) => formatCents(cents, format);
  const creditRestored = lodgeFullCreditRestoredMessage(figures, money);
  const rebook = bookingBumpedRebookAction(data.recipientCanBookOnline);
  return layout(`
    ${heading(escapeHtml(copy.memberHeading))}
    ${paragraph("Hi " + escapeHtml(data.firstName) + ", " + escapeHtml(copy.memberNote))}
    ${infoTable([
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
    ])}
    ${alertBox(lodgeFullRefundMessage(figures, money), bookingCancelledRefundMade(figures.refundCents, figures.method, figures.checkCents) ? "success" : "info")}
    ${creditRestored ? alertBox(creditRestored, "success") : ""}${data.calendarNote ? paragraph(escapeHtml(data.calendarNote)) : ""}
    ${paragraph("You're welcome to book different dates.")}
    ${button(rebook.label, BASE_URL + rebook.path)}
    ${supportContactSentence("If you have any questions, contact the club at ")}
  `);
}

export function adminLodgeFullBookingCancelledTemplate(data: {
  memberName: string;
  bookingId: string;
  checkIn: Date;
  checkOut: Date;
  guestCount: number;
  figures: LodgeFullCancellationFigures;
  /** Whose place was cancelled: a split booking's member may still have their own. */
  place: LodgeFullCancelledPlace;
  bookingUrl: string;
}, format: ClubFormat): string {
  const copy = LODGE_FULL_PLACE_COPY[data.place];
  return layout(`
    ${heading(escapeHtml(copy.officersHeading))}
    ${paragraph("A payment from " + escapeHtml(data.memberName) + " came through after the lodge had filled, so " + escapeHtml(copy.officersNote) + " We email them too, where we can, unless &quot;No emails&quot; is on for this booking.")}
    ${infoTable([
      { label: "Booked by", value: escapeHtml(data.memberName) },
      { label: "Booking", value: escapeHtml(formatBookingReference(data.bookingId)) },
      { label: "Check-in", value: emailCalendarDay(data.checkIn) },
      { label: "Check-out", value: emailCalendarDay(data.checkOut) },
      { label: "Guests", value: String(data.guestCount) },
      { label: "Going back", value: escapeHtml(lodgeFullGoingBack(data.figures, (cents) => formatCents(cents, format))) },
    ])}
    ${button("Open Booking", data.bookingUrl, { sameOrigin: true })}
  `);
}
