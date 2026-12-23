import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";

/** A bare 403 on the member search: `/api/admin/members` reads at Membership view. */
export const MEMBER_SEARCH_FORBIDDEN_REASON =
  "Your admin role cannot search members. Membership view access is required. Refresh the page to see the latest permissions.";

/** A bare 403 on the applications list: it reads at Membership view. */
export const APPLICATIONS_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view member applications. Membership view access is required. Refresh the page to see the latest permissions.";

/** The sentence for a refused write: a worded 403 keeps its words, a bare one is the shared reason (#5347). */
export async function writeRefusalText(response: Response, fallback: string): Promise<string> {
  return saveErrorMessage(await saveRefusalFromResponse(response, fallback), fallback);
}

/** The sentence for a refused read: a bare 403 reads as the screen's own view-forbidden sentence (#5347). */
export async function readRefusalText(
  response: Response,
  fallback: string,
  viewForbiddenReason: string,
): Promise<string> {
  return (await loadRefusalFromResponse(response, fallback, viewForbiddenReason)).message;
}
