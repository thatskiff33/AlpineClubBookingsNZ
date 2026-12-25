/**
 * The email registry's entries for the officers' alert that an email was held
 * back because a booking's "No emails" setting could not be read
 * (`admin-email-withheld`, `INV-LOCKOUT-056`). It has its own entry, not
 * `admin-email-failure`'s: a club's saved wording for a failed email says it
 * "will not be retried", which is untrue of most emails held back here. Kept
 * out of `email-message-registry.ts`, which is past its size ceiling, and
 * spread in through `email-message-external-alerts.ts`.
 */
import { WITHHELD_EMAIL_WORDING } from "@/lib/email/withheld-next-step";

/** Default subject and body, for the audit defaults' base map. */
export const EMAIL_WITHHELD_ALERT_DEFAULTS = {
  "admin-email-withheld": {
    "defaultSubject": "An email to a member could not be sent",
    "defaultBody": "Email Withheld\n\n{{withheldOutcome}}\n\nEmail: {{emailName}}\nTemplate: {{originalTemplateName}}\nBooking: {{bookingId}}\n\nThe booking's \"No emails\" setting could not be read, so the app held the email back rather than risk sending one that was meant to be withheld. The setting itself may well be off.\n\n{{withheldWhatToDo}}"
  },
} as const;

/** What becomes of the email, and what to do about it: an override must keep both. */
export const EMAIL_WITHHELD_ALERT_REQUIRED_TOKENS = {
  "admin-email-withheld": ["withheldOutcome", "withheldWhatToDo"],
};

export const EMAIL_WITHHELD_ALERT_TRIGGER = {
  "admin-email-withheld": {
    triggerSummary: "A booking's \"No emails\" setting could not be read, so an email was held back",
    frequency: "Once per held-back email; repeats within 15 minutes are left out",
  },
};

/** The tokens this alert adds to the registry's approved list. */
export const EMAIL_WITHHELD_ALERT_TOKENS = ["emailName", "withheldOutcome", "withheldWhatToDo"] as const;

/** Preview samples: one of the alert's five answers, as the sender composes it. */
export const EMAIL_WITHHELD_ALERT_SAMPLES = {
  "admin-email-withheld": {
    emailName: "Booking Modified",
    originalTemplateName: "booking-modified",
    withheldOutcome: WITHHELD_EMAIL_WORDING["retry-job"].outcome,
    withheldWhatToDo: WITHHELD_EMAIL_WORDING["retry-job"].whatToDo,
  },
};
