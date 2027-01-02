/**
 * ALP-1431: the email registry's entries for `booking-free-hold-lodge-full`, the
 * member's notice that their own free booking, not confirmed and with no beds, was
 * cancelled because the lodge is full. Not `booking-bumped`: that one says "non-member booking",
 * and a club may have edited it. `email-message-external-alerts.ts` combines them. A leaf.
 */
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";

/** What happened and what to do next, shared by the HTML and the editable body (`INV-SSOT`). */
export const FREE_HOLD_FULL_COPY = {
  cancelled:
    "we're sorry, but the lodge is full for your dates, so we've cancelled your booking. It was your own booking, with nothing to pay, and it had not been confirmed yet.",
  notCharged: "Nothing was charged.",
  next: "You can book other dates, or contact the club if you would like help.",
} as const;

export const FREE_HOLD_FULL_DEFAULTS = {
  "booking-free-hold-lodge-full": {
    "defaultSubject": "Booking Cancelled: Lodge Full - {{CLUB_LODGE_NAME}}",
    "defaultBody": `Booking Cancelled: Lodge Full\n\nHi {{firstName}}, ${FREE_HOLD_FULL_COPY.cancelled}\n\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\nGuests: {{guestCount}}\n\n${FREE_HOLD_FULL_COPY.notCharged}\n\n{{creditRestoredMessage}}\n\n{{calendarRemovalNote}}\n\n${FREE_HOLD_FULL_COPY.next}\n\n{{rebookLabel}}: {{BASE_URL}}{{rebookPath}}\n\nIf you have any questions, contact the club at {{SUPPORT_EMAIL}}.`,
  },
} as const;

/** Which stay was cancelled: an edited body must keep these. */
export const FREE_HOLD_FULL_REQUIRED_TOKENS: Partial<Record<EmailAuditTemplateName, string[]>> = {
  "booking-free-hold-lodge-full": ["firstName", "checkIn", "checkOut"],
};

export const FREE_HOLD_FULL_TRIGGERS: Partial<Record<EmailAuditTemplateName, { triggerSummary: string; frequency: string }>> = {
  "booking-free-hold-lodge-full": {
    triggerSummary:
      "A booking not yet confirmed had nothing left to pay and the lodge is full, so it was cancelled: by the hold job, or as someone left it or agreed to come on it",
    frequency: "Once per cancellation. If it could not be sent, it is tried again for up to seven days",
  },
};
