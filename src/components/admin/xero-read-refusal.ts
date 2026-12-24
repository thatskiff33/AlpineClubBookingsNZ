import { ApiRefusalError } from "@/lib/api-error-message";
import { keptWordedSentence } from "@/hooks/refused-write";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

/**
 * How a read of Xero through an admin route is worded when it is refused
 * (#5347). The two Xero reads that run from member and setup screens (the
 * contact search and the contact-group list) share one answer shape:
 * `getXeroApiErrorInfo` (`src/lib/xero-api-errors.ts`) words Xero's own faults
 * for the officer, as 401 ("Xero connection expired. Please reconnect Xero
 * from the admin panel."), 429 (a rate limit) and 502 or 503 ("Xero is
 * temporarily unavailable. ..."). A 4xx keeps that sentence like any other, and
 * the two worded 5xx are kept too, because the screen's own fallback would
 * lose what to do next. Any other 5xx, and a reply with no sentence, shows the
 * screen's fallback. A bare 403 shows the screen's view sentence.
 */
const WORDED_XERO_FAULTS = [502, 503] as const;

export function xeroReadRefusal(
  status: number,
  body: unknown,
  fallback: string,
  viewForbiddenReason: string,
): ApiRefusalError {
  for (const worded of WORDED_XERO_FAULTS) {
    const kept = keptWordedSentence(status, body, fallback, worded);
    if (kept !== null) return new ApiRefusalError(kept);
  }
  return loadRefusalFromBody(status, body, fallback, viewForbiddenReason);
}

const PERMISSIONS = "Refresh the page to see the latest permissions.";

// Both routes call `requireAdmin()` with no area, so the permission is the one
// `getAdminRouteRequirement` reads off the path: `/api/admin/xero` is Finance,
// and a GET (even `?refresh=1`) asks for view.
export const XERO_CONTACT_GROUPS_VIEW_FORBIDDEN = `Your admin role cannot view Xero contact groups. Finance view access is required. ${PERMISSIONS}`;
export const XERO_CONTACT_SEARCH_VIEW_FORBIDDEN = `Your admin role cannot search Xero contacts. Finance view access is required. ${PERMISSIONS}`;
