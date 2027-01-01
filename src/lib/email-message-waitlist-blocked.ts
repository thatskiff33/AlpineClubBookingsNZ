/**
 * ALP-1447 (`INV-CAP-047`): the email registry's entries for the waiting member's
 * `waitlist-offer-blocked`: a lodge cannot offer them a place, and why. Combined
 * by `email-message-external-alerts.ts`.
 */
import type { EmailAuditTemplateName } from "@/lib/email-message-audit-defaults";
import { WAITLIST_REFUSAL_NEXT_STEP } from "@/lib/waitlist-refusal-wording";

export const WAITLIST_BLOCKED_HEADING = "You Are Still on the Waitlist";

/**
 * Said beside the one lodge's reason, so no other lodge is taken to be blocked
 * too. It promises nothing of the others: one may be blocked as well, or never
 * able to offer (a promo code).
 */
export const waitlistOneLodgeNote = (lodgeName: string): string => `This is about ${lodgeName} only.`;

export const WAITLIST_BLOCKED_DEFAULTS = {
  "waitlist-offer-blocked": {
    "defaultSubject": "Your waitlist place at {{lodgeName}} - {{CLUB_LODGE_NAME}}",
    "defaultBody": `${WAITLIST_BLOCKED_HEADING}\n\nHi {{firstName}}, {{lodgeRefusalNote}}\n\n${WAITLIST_REFUSAL_NEXT_STEP}\n\nCheck-in: {{checkIn}}\nCheck-out: {{checkOut}}\n\n${waitlistOneLodgeNote("{{lodgeName}}")}\n\nView Booking: {{BASE_URL}}/bookings`,
  },
} as const;

/** Which lodge, for which dates and by which rule: an edited body must keep it. */
export const WAITLIST_BLOCKED_REQUIRED_TOKENS: Partial<Record<EmailAuditTemplateName, string[]>> = {
  "waitlist-offer-blocked": ["lodgeRefusalNote"],
};

export const WAITLIST_BLOCKED_TRIGGERS: Partial<Record<EmailAuditTemplateName, { triggerSummary: string; frequency: string }>> = {
  "waitlist-offer-blocked": {
    triggerSummary:
      "A search for someone to offer a place passed over a waiting member because one of their lodges has a longer minimum stay, or needs a paid-up adult member in the party; or they accepted an offer and were put back on the waitlist for one of those reasons",
    frequency:
      "Once for each booking, lodge and reason, even if the rule is lifted and comes back, and whether or not a bed is free. If it could not be sent, it is tried again for up to seven days while it is still true; one dropped because it no longer was, or held back by \"No emails\", can go later. Not sent to a booking with \"No emails\" on",
  },
};

export const WAITLIST_BLOCKED_SAMPLES = {
  "waitlist-offer-blocked": {
    lodgeRefusalNote:
      "Example Mountain Club Lodge cannot offer you a place for 1 to 3 September: its minimum stay is 3 nights, and yours is shorter.",
  },
};

/** The token this email adds to the registry's approved list. */
export const WAITLIST_BLOCKED_TOKENS = ["lodgeRefusalNote"] as const;
