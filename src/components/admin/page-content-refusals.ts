import { refusalError, refusedWriteFromBody } from "@/hooks/refused-write";

// Shown for a bare 403 on the page list's load, in place of the raw word
// "Forbidden" (#5347). The route reads at content view.
export const PAGES_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the editable pages. Content view access is required. Refresh the page to see the latest permissions.";

/**
 * A refused page write as the error the panel throws into its catch. The
 * page-content routes' custom forbiddenResponse replies 401 ("Unauthorized") on
 * permission denial (only authenticated admins can reach this panel), so a 401
 * reads as a bare 403: the standing notice and the toast both carry the shared
 * reason, never the raw word.
 */
export function pageWriteError(
  response: Response,
  body: unknown,
  fallback: string,
  onForbidden: (message: string) => void,
) {
  const refused =
    response.status === 401
      ? refusedWriteFromBody(403, null, fallback)
      : refusedWriteFromBody(response.status, body, fallback);
  return refusalError(refused, onForbidden);
}
