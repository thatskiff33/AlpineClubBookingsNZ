import { ApiRefusalError } from "@/lib/api-error-message";
import { validationSaveRefusalFromBody } from "@/hooks/validation-save-refusal";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

// The booking message GET and preview routes need `support:view`, the PUT and
// reset routes `support:edit`.
export const LOAD_FALLBACK = "Failed to load booking messages";
export const SAVE_FALLBACK = "Failed to save booking message";
export const RESET_FALLBACK = "Failed to restore default";
export const PREVIEW_FALLBACK = "Failed to preview booking message";
export const LOAD_VIEW_FORBIDDEN =
  "Your admin role cannot view booking messages. Support & System view access is required. Refresh the page to see the latest permissions.";
export const PREVIEW_VIEW_FORBIDDEN =
  "Your admin role cannot preview booking messages. Support & System view access is required. Refresh the page to see the latest permissions.";

/**
 * The content problems the PUT and preview routes list beside their generic
 * "Invalid booking message" (an unknown merge field, a missing required one),
 * which is what tells an officer what to change; `null` when there are none.
 */
function contentIssues(body: unknown): string | null {
  const issues = (body as { issues?: unknown } | null)?.issues;
  if (!Array.isArray(issues)) return null;
  const lines = issues.filter((issue): issue is string => typeof issue === "string" && issue.trim() !== "");
  return lines.length > 0 ? lines.join(" ") : null;
}

/**
 * A refused booking message write, worded as every admin save is
 * (`validationSaveRefusalFromBody`: a worded 403 keeps its sentence, a bare 403
 * shows the shared reason, a 5xx shows `fallback`), except that a 400 listing
 * content issues shows those (#5347).
 */
export function bookingMessageSaveRefusal(status: number, body: unknown, fallback: string): Error {
  const issues = status === 400 ? contentIssues(body) : null;
  return issues ? new ApiRefusalError(issues) : validationSaveRefusalFromBody(status, body, fallback);
}

/**
 * A refused preview, which only reads: a bare 403 shows the preview's own
 * view-forbidden sentence, not the save reason (#5347). Content issues read as
 * they do on a save.
 */
export function bookingMessagePreviewRefusal(status: number, body: unknown, fallback: string): Error {
  if (status === 400) return bookingMessageSaveRefusal(status, body, fallback);
  return loadRefusalFromBody(status, body, fallback, PREVIEW_VIEW_FORBIDDEN);
}
