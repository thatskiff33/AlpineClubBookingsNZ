import type { SenderRowWrite } from "./handover";
import { SPLIT_GUEST_PAYMENT_LINK_TEMPLATE } from "./owed-notice-templates";

/**
 * What happens next to a booking email held back because the booking's "No
 * emails" switch could not be read (`INV-LOCKOUT-056`), and so what officers
 * are told to do about it (`adminEmailWithheldTemplate`):
 *
 *   retry-job     its row keeps the body, so the email retry job sends it, or
 *                 already has. An officer who re-sent it could make it two.
 *   own-feature   no body is kept, but the feature that sends it tries again
 *                 with a new one (`FEATURE_RESENT_TEMPLATES`).
 *   fresh-link    a split guest's payment link. The confirm-pending job may mint
 *                 another when the hold next runs out, up to about two days on,
 *                 but not once check-in day has ended or while a link is active,
 *                 as one asked for on the payment page stays, undelivered. (The
 *                 owed-notice sweep may replace one that could not be revoked
 *                 sooner.) One an officer sends replaces it, and the app then
 *                 sends none.
 *   not-recorded  its row could not be created. Nothing should send it, but a
 *                 create whose answer was lost leaves a row the stranded-email
 *                 sweep does send, so nobody can say which.
 *   by-hand       no body is kept, and no feature sends it again for this fault.
 */
export type WithheldEmailNextStep = "retry-job" | "own-feature" | "fresh-link" | "not-recorded" | "by-hand";

/**
 * Emails that keep no body and whose own feature sends a new one after this
 * fault, on the next run of the three-hourly general cron: the hosting outbox,
 * and the pre-arrival job, which hands its claim back.
 */
const FEATURE_RESENT_TEMPLATES: ReadonlySet<string> = new Set([
  "hosting-coverage-lost",
  "pre-arrival-reminder",
]);

/**
 * The next step, or null when officers are told nothing: the sender no longer
 * owned the row, so the email retry job or the stranded-email sweep had already
 * taken it (and the sweep alerts officers itself when no copy was kept). A
 * write the database refused is not that case, and still alerts.
 */
export function withheldEmailNextStep(params: {
  templateName: string;
  /** Whether the row was recorded with a body to replay. */
  keepsCopy: boolean;
  /** What the sender's write came to; undefined when there is no row. */
  rowWrite: SenderRowWrite | undefined;
}): WithheldEmailNextStep | null {
  if (params.rowWrite === "taken") return null;
  if (FEATURE_RESENT_TEMPLATES.has(params.templateName)) return "own-feature";
  if (params.templateName === SPLIT_GUEST_PAYMENT_LINK_TEMPLATE) return "fresh-link";
  if (!params.keepsCopy) return "by-hand";
  return params.rowWrite === undefined ? "not-recorded" : "retry-job";
}

/** For an email no job re-sends from a kept copy: its own feature may still send a new one. */
export const CHECK_FOR_A_NEWER_COPY =
  "Some features send it again themselves, so check the recipient has not had a newer copy before you send a fresh one.";

/**
 * What officers are told for each next step. Every sentence has to hold however
 * late it is read, so an email another job sends is never called unsent for
 * good. Only `by-hand` and `fresh-link` say to send a fresh one straight away:
 * no job sends the first again for this fault, and none sends another link
 * while the officer's is active.
 *
 * Also the alert's `{{withheldOutcome}}` and `{{withheldWhatToDo}}` tokens, which
 * a club's own wording must carry.
 */
export const WITHHELD_EMAIL_WORDING: Record<WithheldEmailNextStep, { outcome: string; whatToDo: string }> = {
  "retry-job": {
    outcome:
      "An email about a booking was held back. The app tries it again by itself, so do not send it again yourself: the recipient could get it twice.",
    whatToDo:
      "The next try is usually within the hour, so it may already have happened. It reads the setting first. If the setting is off, the email is sent, unless another check stops it, such as a blocked address. If it is on, the email is not sent. If it still cannot be read, the email stays held back and the app tries again about every 30 minutes, without another alert like this one. If the recipient needs the information sooner, contact them directly.",
  },
  "own-feature": {
    outcome:
      "An email about a booking was held back. The part of the app that sends it normally sends a new one by itself, so do not send one yourself yet: the recipient could get it twice.",
    whatToDo:
      'The new one usually goes within a few hours, once the setting can be read and is off. If the recipient still has not had it by the next day, check the booking and, if "No emails" is off, contact them or send a fresh one. If they need the information sooner, for example because they arrive today, contact them directly.',
  },
  "fresh-link": {
    outcome:
      "A payment link for the guests on a booking was held back. The app may send a new one by itself, but that can take about two days, and it may not happen at all.",
    whatToDo:
      'Check the booking. If "No emails" is on, leave it: the email was meant to be withheld. If it is off, check the recipient has not had a newer link, then send a fresh one from the booking page. It replaces any earlier link, and once it has gone the app does not send another by itself.',
  },
  "not-recorded": {
    outcome:
      "An email about a booking was held back, and the app could not confirm that it had recorded it. It may or may not be sent later by itself, so do not send it again straight away: the recipient could get it twice.",
    whatToDo:
      'Once the app has been working normally for a few hours, ask the recipient whether the email arrived. If it did not, check the booking and, if "No emails" is off, send a fresh one. If they need the information sooner, contact them directly.',
  },
  "by-hand": {
    outcome:
      "An email about a booking was NOT sent. The app kept no copy of it, so it will NOT be retried automatically.",
    whatToDo: `Check the booking. If "No emails" is on, leave it: the email was meant to be withheld. If it is off, the email still needs to go. ${CHECK_FOR_A_NEWER_COPY}`,
  },
};
