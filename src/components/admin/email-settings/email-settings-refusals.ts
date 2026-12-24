import { sendWrite, type WriteReply, type WriteWording } from "@/hooks/refused-write";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { ApiRefusalError, jsonObjectOrNull } from "@/lib/api-error-message";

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

export const EMAIL_WRITES: Record<EmailWrite, WriteWording> = {
  settings: {
    failed: "Failed to save email settings",
    outcome: "the email settings were saved",
    check: "What you typed is still in the boxes. Copy it if you need it, then reload the page to see whether it was saved.",
  },
  template: {
    failed: "Failed to save email template",
    outcome: "the email template was saved",
    check: "What you typed is still in the editor. Copy it if you need it, then reload the page to see whether it was saved.",
  },
  reset: {
    failed: "Failed to reset email template",
    outcome: "the email template was reset to the built-in wording",
    check: "Your wording is still in the editor. Reload the page to see whether it was replaced by the built-in wording.",
  },
};

/**
 * The validation problems the template routes list beside their generic
 * "Invalid email template", which is what tells an officer what to change
 * (#2267): each distinct message is joined onto the headline.
 */
function withTemplateIssues(headline: string, responseBody: unknown): string {
  const issues = (responseBody as { issues?: Array<{ message?: string }> } | null | undefined)?.issues;
  const details = Array.isArray(issues)
    ? Array.from(
        new Set(issues.map((issue) => issue?.message).filter((message): message is string => Boolean(message))),
      )
    : [];
  return details.length > 0 ? `${headline}: ${details.join("; ")}` : headline;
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

/** {@link sendWrite}, where a refused template save also lists the template's problems beside its 400. */
export async function sendEmailWrite(write: EmailWrite, send: () => Promise<Response>): Promise<WriteReply> {
  const reply = await sendWrite(send, EMAIL_WRITES[write]);
  return !reply.ok && reply.status === 400 && write === "template"
    ? { ...reply, message: withTemplateIssues(reply.message, reply.body) }
    : reply;
}

/** A good preview reply's rendered subject and HTML, or `null` when it holds neither. */
export function emailPreviewReply(body: unknown): { subject: string; html: string } | null {
  const reply = jsonObjectOrNull(body);
  const subject = reply?.subject;
  const html = reply?.html;
  return typeof subject === "string" && typeof html === "string" ? { subject, html } : null;
}
