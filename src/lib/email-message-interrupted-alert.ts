/**
 * The email registry's entries for the officers' alert that the app stopped
 * while it was sending an email (`admin-email-interrupted`, `INV-INT-043`). It
 * has its own entry, not `admin-email-failure`'s: a club's saved wording for a
 * failed email says it failed and "will not be retried", but this one may
 * already have arrived. Kept out of `email-message-registry.ts`, which is past
 * its size ceiling, and spread in through `email-message-external-alerts.ts`.
 */
import { INTERRUPTED_EMAIL_WORDING } from "@/lib/email/interrupted-email-wording";

/**
 * Default subject and body, for the audit defaults' base map. The subject is a
 * token because the alert's two cases have different titles, and the registry's
 * `REQUIRED_SUBJECT_TEMPLATE_TOKENS` refuses a saved subject without it.
 */
export const EMAIL_INTERRUPTED_ALERT_DEFAULTS = {
  "admin-email-interrupted": {
    "defaultSubject": "{{interruptedLabel}}",
    "defaultBody": "{{interruptedLabel}}\n\n{{interruptedOutcome}}\n\nRecipient: {{originalRecipient}}\nTemplate: {{originalTemplateName}}\n\n{{interruptedWhatToDo}}"
  },
} as const;

/** Whose email it was, what became of it, and what to do: an override must keep them all. */
export const EMAIL_INTERRUPTED_ALERT_REQUIRED_TOKENS = {
  "admin-email-interrupted": [
    "originalRecipient",
    "originalTemplateName",
    "interruptedOutcome",
    "interruptedWhatToDo",
  ],
};

export const EMAIL_INTERRUPTED_ALERT_TRIGGER = {
  "admin-email-interrupted": {
    triggerSummary: "The app stopped while sending an email, which may or may not have been delivered, or was never sent and had no copy kept",
    frequency: "Once per interrupted email, and again each time an officer's Try again fails on one that may have been delivered",
  },
};

/** The tokens this alert adds to the registry's approved list. */
export const EMAIL_INTERRUPTED_ALERT_TOKENS = ["interruptedLabel", "interruptedOutcome", "interruptedWhatToDo"] as const;

/** Preview samples: one of the alert's two cases, as the sender composes it. */
export const EMAIL_INTERRUPTED_ALERT_SAMPLES = {
  "admin-email-interrupted": {
    originalTemplateName: "booking-modified",
    interruptedLabel: INTERRUPTED_EMAIL_WORDING.unconfirmed.label,
    interruptedOutcome: INTERRUPTED_EMAIL_WORDING.unconfirmed.outcome,
    interruptedWhatToDo: INTERRUPTED_EMAIL_WORDING.unconfirmed.whatToDo,
  },
};
