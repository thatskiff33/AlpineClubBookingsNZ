/**
 * ALP-1376: the email registry's entries for the two notices of a booking
 * cancelled because the lodge was full when its payment arrived: the member's
 * `booking-lodge-full-cancelled` and the officers'
 * `admin-lodge-full-booking-cancelled`. Kept out of `email-message-registry.ts`
 * and `email-message-audit-defaults.ts`, both past their size ceilings;
 * `email-message-external-alerts.ts` combines them.
 */
import { CLUB_CURRENCY_FALLBACK, CLUB_LOCALE_FALLBACK, type ClubFormat } from "@/lib/club-format";
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";
import { lodgeFullCreditRestoredMessage, lodgeFullGoingBack, lodgeFullRefundMessage, type LodgeFullCancellationFigures } from "@/lib/lodge-full-cancellation-figures";

/** Default subject and body, typed by their own literal keys (see `EMAIL_COMPLAINT_ALERT_DEFAULTS`). */
export const LODGE_FULL_NOTICE_DEFAULTS = {
  "booking-lodge-full-cancelled": {
    "defaultSubject": "Booking cancelled: the lodge was full - {{CLUB_LODGE_NAME}}",
    "defaultBody": "Booking Cancelled: the Lodge Was Full\n\nHi {{firstName}}, the lodge filled up before your payment came through, so your booking has been cancelled. You no longer have a place on these dates.\n\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\n\n{{refundMessage}}\n\n{{creditRestoredMessage}}\n\n{{calendarRemovalNote}}\n\nYou're welcome to book different dates.\n\n{{rebookLabel}}: {{BASE_URL}}{{rebookPath}}\n\nIf you have any questions, contact the club at {{SUPPORT_EMAIL}}."
  },
  "admin-lodge-full-booking-cancelled": {
    "defaultSubject": "Booking cancelled, lodge full when payment arrived: {{memberName}}",
    "defaultBody": "Booking Cancelled: Lodge Full When Payment Arrived\n\nA payment from {{memberName}} came through after the lodge had filled, so the booking was cancelled automatically. They are emailed about it too, unless \"No emails\" is on for this booking.\n\nBooked by: {{memberName}}\nBooking: {{bookingReference}}\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nGuests: {{guestCount}}\nGoing back: {{goingBack}}\n\nOpen Booking: {{bookingUrl}}"
  },
} as const;

/** What happened, for which stay, and what goes back: an edited body must keep these. */
export const LODGE_FULL_NOTICE_REQUIRED_TOKENS: Partial<Record<EmailAuditTemplateName, string[]>> = {
  "booking-lodge-full-cancelled": ["firstName", "checkIn", "checkOut", "refundMessage", "creditRestoredMessage"],
  "admin-lodge-full-booking-cancelled": ["memberName", "goingBack", "bookingUrl"],
};

export const LODGE_FULL_NOTICE_TRIGGERS: Partial<Record<EmailAuditTemplateName, { triggerSummary: string; frequency: string }>> = {
  "booking-lodge-full-cancelled": {
    triggerSummary:
      "A payment by card or bank transfer arrived for a booking that held no beds, and the lodge had filled, so the booking was cancelled and the money is going back",
    frequency:
      "Once per cancellation, whichever way the payment was reported. If it could not be sent, it is tried again until the end of the check-out day or for seven days, whichever comes first; after that officers get the \"Booking email not sent\" alert instead",
  },
  "admin-lodge-full-booking-cancelled": {
    triggerSummary:
      "A payment by card or bank transfer arrived for a booking that held no beds, and the lodge had filled, so the booking was cancelled and the money is going back",
    frequency:
      "Once per cancellation, whichever way the payment was reported. If it could not be sent, it is tried again for up to seven days. Money an officer has to deal with is also raised in its own alert",
  },
};

const SAMPLE_FORMAT: ClubFormat = { currencyCode: CLUB_CURRENCY_FALLBACK, locale: CLUB_LOCALE_FALLBACK };
/** The preview's booking: $200 by card and $100 of account credit. */
const SAMPLE_FIGURES: LodgeFullCancellationFigures = { method: "card_pending", refundCents: 20_000, checkCents: 0, creditRestoredCents: 10_000 };

/** Preview samples in the senders' own words, for `TEMPLATE_SAMPLE_VALUE_OVERRIDES`. */
export const LODGE_FULL_NOTICE_SAMPLES = {
  "booking-lodge-full-cancelled": {
    refundMessage: lodgeFullRefundMessage(SAMPLE_FIGURES, SAMPLE_FORMAT),
    creditRestoredMessage: lodgeFullCreditRestoredMessage(SAMPLE_FIGURES, SAMPLE_FORMAT),
  },
  "admin-lodge-full-booking-cancelled": { goingBack: lodgeFullGoingBack(SAMPLE_FIGURES, SAMPLE_FORMAT) },
};

/** The tokens these notices add to the registry's approved list. */
export const LODGE_FULL_NOTICE_TOKENS = ["goingBack"] as const;
