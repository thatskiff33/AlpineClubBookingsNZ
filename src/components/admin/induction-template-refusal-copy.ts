import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

/** A bare 403 on opening an induction template: the template read is Membership view. */
export const OPEN_FORBIDDEN_REASON =
  "Your admin role cannot open induction templates. Membership view access is required. Refresh the page to see the latest permissions.";

/** A bare 403 loading the induction register: the register read is Membership view. */
export const REGISTER_FORBIDDEN_REASON =
  "Your admin role cannot view the induction register. Membership view access is required. Refresh the page to see the latest permissions.";

/** A bare 403 searching members for an induction: the member search is Membership view. */
export const MEMBER_SEARCH_FORBIDDEN_REASON =
  "Your admin role cannot search members. Membership view access is required. Refresh the page to see the latest permissions.";

/** A bare 403 loading the induction templates: the template list is Membership view. */
export const TEMPLATES_FORBIDDEN_REASON =
  "Your admin role cannot view induction templates. Membership view access is required. Refresh the page to see the latest permissions.";

/**
 * GET a JSON read for an induction screen. A refused reply throws the shared
 * reader's refusal (a worded 403 keeps its sentence, a bare 403 the screen's
 * view-forbidden one), so no screen parses a refusal as an empty result (#5347).
 */
export async function readInductionJson(
  url: string,
  fallback: string,
  viewForbiddenReason: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw await loadRefusalFromResponse(res, fallback, viewForbiddenReason);
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}
