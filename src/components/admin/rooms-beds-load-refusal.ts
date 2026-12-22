import type { ApiRefusalError } from "@/lib/api-error-message";
import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

export const ROOMS_LOAD_FALLBACK = "Failed to load rooms and beds";
const VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view rooms and beds. Bookings view access is required. Refresh the page to see the latest permissions.";

/**
 * How a rooms-and-beds load reply reads (#5347). A worded 403 keeps its own
 * sentence and is shown, as any other 4xx is; only a 401, a 404 (module off or
 * an expired sign-in behind a module-gated route) or a bare 403, which the
 * shared reader words as the view-forbidden sentence, hides the manager.
 */
export async function readRoomsLoadRefusal(
  response: Response,
): Promise<{ refusal: ApiRefusalError | null; hidesManager: boolean }> {
  const refusal = response.ok
    ? null
    : await loadRefusalFromResponse(response, ROOMS_LOAD_FALLBACK, VIEW_FORBIDDEN_REASON);
  return {
    refusal,
    hidesManager:
      response.status === 401 || response.status === 404 || refusal?.message === VIEW_FORBIDDEN_REASON,
  };
}
