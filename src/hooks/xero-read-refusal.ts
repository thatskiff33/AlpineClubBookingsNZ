import { ApiRefusalError, jsonObjectOrNull } from "@/lib/api-error-message";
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
 *
 * It sits beside `refused-write.ts`, whose readers it uses. The two `src/lib`
 * request wrappers that read it still reach a component through
 * `use-section-edit-state.ts`, which takes the bare 403's reason from
 * `components/admin/view-only-action`.
 */
export const WORDED_XERO_FAULTS = [502, 503] as const;

/** The sentence a Xero route worded for one of those two faults, else `null`. */
export function keptXeroFaultSentence(status: number, body: unknown, fallback: string): string | null {
  const worded = WORDED_XERO_FAULTS.find((fault) => fault === status);
  return worded === undefined ? null : keptWordedSentence(status, body, fallback, worded);
}

export function xeroReadRefusal(
  status: number,
  body: unknown,
  fallback: string,
  viewForbiddenReason: string,
): ApiRefusalError {
  const kept = keptXeroFaultSentence(status, body, fallback);
  return kept === null ? loadRefusalFromBody(status, body, fallback, viewForbiddenReason) : new ApiRefusalError(kept);
}

/**
 * The module gate's answer, not a fault: `404 {"error":"Not found"}`, from
 * `getFeatureFlagBlockResponse` (`src/proxy.ts`) while the club has the module
 * switched off, and from `session-guards.ts` in the same shape. A Xero that is
 * only disconnected still answers, because the groups come from the database.
 */
export function isModuleOffReply(status: number, body: unknown): boolean {
  return status === 404 && jsonObjectOrNull(body)?.error === "Not found";
}

/** A read refused only because the club has Xero switched off; a screen with its own use for that can stay silent. */
export class XeroModuleOffError extends ApiRefusalError {}

const PERMISSIONS = "Refresh the page to see the latest permissions.";

// Both routes call `requireAdmin()` with no area, so the permission is the one
// `getAdminRouteRequirement` reads off the path: `/api/admin/xero` is Finance,
// and a GET (even `?refresh=1`) asks for view.
export const XERO_CONTACT_GROUPS_VIEW_FORBIDDEN = `Your admin role cannot view Xero contact groups. Finance view access is required. ${PERMISSIONS}`;
export const XERO_CONTACT_SEARCH_VIEW_FORBIDDEN = `Your admin role cannot search Xero contacts. Finance view access is required. ${PERMISSIONS}`;
