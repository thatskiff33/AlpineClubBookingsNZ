import { toast } from "sonner";
import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

/** A bare 403 on the lockout settings read: it reads at Membership view. */
const VIEW_FORBIDDEN_REASON =
  "Your admin role cannot view the subscription lockout settings. Membership view access is required. Refresh the page to see the latest permissions.";

/**
 * Whether the lockout settings read was denied, so the panel hides itself: the
 * settings are the membership-area backbone, and a denial (matrix and
 * enforcement drifting apart, or a mid-session revocation) leaves nothing to
 * show. A 401 hides it quietly, as the session is gone. A 403 also says why, in
 * the route's own words or the view-forbidden sentence (#5347).
 */
export async function lockoutReadDenied(response: Response | null): Promise<boolean> {
  if (response?.status === 403) {
    const refusal = await loadRefusalFromResponse(
      response,
      "Failed to load lockout settings",
      VIEW_FORBIDDEN_REASON,
    );
    toast.error(refusal.message);
  } else if (response?.status !== 401) {
    return false;
  }
  if (process.env.NODE_ENV !== "production") {
    console.warn(
      "SubscriptionLockoutSettingsPanel: lockout-settings fetch denied; hiding panel (matrix/enforcement drift or revoked session?)",
    );
  }
  return true;
}
