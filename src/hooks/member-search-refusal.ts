import { ApiRefusalError, jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";

/**
 * How every admin screen words a refused member search (#5347). The two search
 * routes, `GET /api/admin/members` and
 * `GET /api/admin/family-groups/member-search`, both need Membership view, and
 * both answer an admin without it with the guard's 403. Their 401 is only ever a
 * lapsed sign-in, and its body is the bare word "Unauthorized".
 */

/** A 403 with no sentence of its own. */
export const MEMBER_SEARCH_FORBIDDEN_REASON =
  "Your admin role cannot search members. Membership view access is required. Refresh the page to see the latest permissions.";

/** The 401: an expired sign-in. */
export const MEMBER_SEARCH_UNAUTHORISED_REASON =
  "Your sign-in has expired, so members could not be searched. Sign in again, then try the search again.";

/**
 * The refusal to show for a member search that was not answered with a 2xx. A
 * worded 403 and a 4xx keep the route's sentence; a 5xx, or a reply with no
 * sentence, shows the screen's `fallback`.
 */
export function memberSearchRefusal(status: number, body: unknown, fallback: string): ApiRefusalError {
  return status === 401
    ? new ApiRefusalError(MEMBER_SEARCH_UNAUTHORISED_REASON)
    : loadRefusalFromBody(status, body, fallback, MEMBER_SEARCH_FORBIDDEN_REASON);
}

/**
 * A member search reply's body, or a throw of the refusal to show. A 2xx that
 * is not a JSON object is no answer, so it throws too, rather than reading as
 * "no members matched".
 */
export async function readMemberSearch(
  response: Response,
  fallback: string,
): Promise<Record<string, unknown>> {
  const body = await readApiErrorBody(response);
  if (!response.ok) throw memberSearchRefusal(response.status, body, fallback);
  const answer = jsonObjectOrNull(body);
  if (answer === null) throw new ApiRefusalError(fallback);
  return answer;
}
