import { memberSearchRefusal } from "@/hooks/member-search-refusal";
import { readApiErrorBody } from "@/lib/api-error-message";
import {
  loadRefusalFromResponse,
  saveErrorMessage,
  saveRefusalFromResponse,
} from "@/hooks/use-section-edit-state";

export const MEMBER_SEARCH_FALLBACK = "Could not search members.";

/** The sentence for a refused member search: the shared rule for both search routes (#5347). */
export async function memberSearchRefusalText(response: Response): Promise<string> {
  return memberSearchRefusal(response.status, await readApiErrorBody(response), MEMBER_SEARCH_FALLBACK).message;
}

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
