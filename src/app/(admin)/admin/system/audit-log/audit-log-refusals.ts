import { refusalMessageOr } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

/**
 * How the audit log page words a refused load (#5347): a worded 403 keeps its
 * own sentence, a bare 403 shows the page's own "cannot view" sentence, never
 * the raw word "Forbidden", a 4xx shows the server's sentence, and a 5xx or an
 * unreadable reply shows "Failed to load audit log". The route reads at
 * support view.
 */
const AUDIT_LOAD_FALLBACK = "Failed to load audit log";
const AUDIT_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the audit log. Support view access is required. Refresh the page to see the latest permissions.";

export const auditLoadRefusal = (status: number, body: unknown) =>
  loadRefusalFromBody(status, body, AUDIT_LOAD_FALLBACK, AUDIT_VIEW_FORBIDDEN_REASON);
export const auditLoadMessage = (err: unknown) => refusalMessageOr(err, AUDIT_LOAD_FALLBACK);
