import { refusedWriteFromBody, type RefusedWrite, type WriteRefusalReader } from "@/hooks/refused-write";
import { loadRefusalFromBody, saveRefusalFromBody } from "@/hooks/use-section-edit-state";
import { ApiRefusalError, jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * The sentences the email settings and templates panel shows when a request is
 * refused or its outcome is unknown (#5347 step 13). Its routes need Support &
 * System view for the two loads and the preview, and edit for the three writes
 * (`email-settings` PUT, `email-templates` PUT and `email-templates/reset`).
 *
 * None of the three writes runs in a transaction: the settings and template routes
 * upsert and then write their audit entry, and the reset deletes and then audits.
 * An unhandled fault in the second step answers a 500 after the first has
 * committed, so a server fault, like a dropped connection or a success reply that
 * cannot be read, may follow a saved change. Those say the result could not be
 * confirmed, and that what the officer typed is still on screen. A failed write
 * never touches the boxes.
 */

export const LOAD_SETTINGS_FALLBACK = "Failed to load email settings";
export const LOAD_TEMPLATES_FALLBACK = "Failed to load email templates";
export const PREVIEW_FALLBACK = "Failed to preview email template";

const PERMISSIONS = "Support & System view access is required. Refresh the page to see the latest permissions.";
export const EMAIL_SETTINGS_VIEW_FORBIDDEN = `Your admin role cannot view email settings and templates. ${PERMISSIONS}`;
export const EMAIL_PREVIEW_FORBIDDEN = `Your admin role cannot preview email templates. ${PERMISSIONS}`;

export type EmailWrite = "settings" | "template" | "reset";

/** A refusal with no sentence of its own, as the panel has always worded it. */
const FAILED: Record<EmailWrite, string> = {
  settings: "Failed to save email settings",
  template: "Failed to save email template",
  reset: "Failed to reset email template",
};
const OUTCOME: Record<EmailWrite, string> = {
  settings: "the email settings were saved",
  template: "the email template was saved",
  reset: "the email template was reset to the built-in wording",
};
const CHECK: Record<EmailWrite, string> = {
  settings: "What you typed is still in the boxes. Copy it if you need it, then reload the page to see whether it was saved.",
  template: "What you typed is still in the editor. Copy it if you need it, then reload the page to see whether it was saved.",
  reset: "Your wording is still in the editor. Reload the page to see whether it was replaced by the built-in wording.",
};

export const emailWriteFailed = (write: EmailWrite) => FAILED[write];

/** A dropped connection: the request may have reached the route. */
export const emailWriteUnconfirmed = (write: EmailWrite) => unverifiedWriteMessage(OUTCOME[write], CHECK[write]);

/** A server fault, which may follow the first of the route's two writes. */
export const emailWriteServerUnconfirmed = (write: EmailWrite) => unconfirmedServerWriteMessage(OUTCOME[write], CHECK[write]);

/**
 * The validation problems the template routes list beside their generic
 * "Invalid email template", which is what tells an officer what to change
 * (#2267): each distinct message is joined onto the headline.
 */
export function withTemplateIssues(headline: string, responseBody: unknown): string {
  const issues = (responseBody as { issues?: Array<{ message?: string }> } | null | undefined)?.issues;
  const details = Array.isArray(issues)
    ? Array.from(
        new Set(issues.map((issue) => issue?.message).filter((message): message is string => Boolean(message))),
      )
    : [];
  return details.length > 0 ? `${headline}: ${details.join("; ")}` : headline;
}

/**
 * The shared save rule with this panel's two extensions: a server fault is
 * unconfirmed, and a 400 carries the template's validation list.
 */
function writeReader(write: EmailWrite): WriteRefusalReader {
  return (status, body, failed) => {
    const refusal = saveRefusalFromBody(status, body, status >= 500 ? emailWriteServerUnconfirmed(write) : failed);
    return status === 400 && write === "template" ? new ApiRefusalError(withTemplateIssues(refusal.message, body)) : refusal;
  };
}

/** A refused write, worded: its sentence, and whether it was a 403 (the persistent notice). */
export function emailWriteRefusal(write: EmailWrite, status: number, body: unknown): RefusedWrite {
  return refusedWriteFromBody(status, body, FAILED[write], writeReader(write));
}

/**
 * A refused preview, which only reads: a bare 403 says the role cannot preview,
 * a 400 lists the template's problems, and any other fault shows the panel's own
 * message.
 */
export function emailPreviewRefusal(status: number, body: unknown): ApiRefusalError {
  const refusal = loadRefusalFromBody(status, body, PREVIEW_FALLBACK, EMAIL_PREVIEW_FORBIDDEN);
  return status === 400 ? new ApiRefusalError(withTemplateIssues(refusal.message, body)) : refusal;
}

/** What sending a write came to: the reply to read, or the refusal to show. */
export type EmailWriteReply = { ok: true; response: Response } | { ok: false; refused: RefusedWrite };

/** Sends a write and words every way it can fail: no answer, or a refusal (#5347). */
export async function sendEmailWrite(write: EmailWrite, send: () => Promise<Response>): Promise<EmailWriteReply> {
  let response: Response;
  try {
    response = await send();
  } catch {
    // The request may have reached the route before the connection dropped.
    return { ok: false, refused: { message: emailWriteUnconfirmed(write), forbidden: false } };
  }
  if (response.ok) return { ok: true, response };
  return { ok: false, refused: emailWriteRefusal(write, response.status, await readApiErrorBody(response)) };
}

/** A good preview reply's rendered subject and HTML, or `null` when it holds neither. */
export function emailPreviewReply(body: unknown): { subject: string; html: string } | null {
  const reply = jsonObjectOrNull(body);
  const subject = reply?.subject;
  const html = reply?.html;
  return typeof subject === "string" && typeof html === "string" ? { subject, html } : null;
}
