import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

/**
 * The seasons read needs Bookings view access, so that is the permission a bare
 * 403 on it names. `HutFeesSection` shows this sentence as its notice, or the
 * server's own for a worded 403 (#5347).
 */
export const HUT_FEES_VIEW_FORBIDDEN =
  "You don't have permission to view this section. Hut fees are managed by bookings admins; ask a bookings admin if you need to see nightly rates.";

/**
 * The notice a refused seasons read shows, or `null` once `signal` has aborted.
 * The body read swallows an abort, so without the check a superseded lodge's
 * late 403 would put the notice over the newer lodge's rates.
 */
export async function hutFeesForbiddenNotice(res: Response, signal?: AbortSignal): Promise<string | null> {
  const refusal = await loadRefusalFromResponse(res, "Failed to fetch seasons", HUT_FEES_VIEW_FORBIDDEN);
  return signal?.aborted ? null : refusal.message;
}
