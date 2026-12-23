import { refusalMessageOr } from "@/lib/api-error-message";
import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

/** A bare 403 loading a deletion queue: both queue reads are Membership view (#5347). */
const QUEUE_VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view deletion requests. Membership view access is required. Refresh the page to see the latest permissions.";

/** The refusal to throw for a deletion queue read that did not come back ok. */
export function queueLoadRefusal(response: Response, fallback: string) {
  return loadRefusalFromResponse(response, fallback, QUEUE_VIEW_FORBIDDEN_REASON);
}

/** The sentence a failed queue read shows: the refusal's own, else the screen's. */
export const queueLoadMessage = refusalMessageOr;
