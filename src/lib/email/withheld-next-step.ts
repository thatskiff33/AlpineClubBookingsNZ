import type { SenderRowWrite } from "./handover";

/**
 * What happens next to a booking email held back because the booking's "No
 * emails" switch could not be read (`INV-LOCKOUT-056`), and so what officers
 * are told to do about it (`adminEmailWithheldTemplate`):
 *
 *   retry-job     its row keeps the body, so the email retry job sends it, or
 *                 already has. An officer who re-sent it could make it two.
 *   own-feature   no body is kept, but the feature that sends it tries again
 *                 with a new one (`FEATURE_RESENT_TEMPLATES`).
 *   not-recorded  its row could not be created. Nothing should send it, but a
 *                 create whose answer was lost leaves a row the stranded-email
 *                 sweep does send, so nobody can say which.
 *   by-hand       no body is kept and no feature is known to try again.
 */
export type WithheldEmailNextStep = "retry-job" | "own-feature" | "not-recorded" | "by-hand";

/**
 * Emails that keep no body and whose own feature sends a new one after this
 * fault: the hosting outbox, the daily pre-arrival job (it hands its claim
 * back), and the split-guest settlement job (the unsent link is revoked, so the
 * next run mints another).
 */
const FEATURE_RESENT_TEMPLATES: ReadonlySet<string> = new Set([
  "hosting-coverage-lost",
  "pre-arrival-reminder",
  "split-guest-payment-link",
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
  if (!params.keepsCopy) return "by-hand";
  return params.rowWrite === undefined ? "not-recorded" : "retry-job";
}
