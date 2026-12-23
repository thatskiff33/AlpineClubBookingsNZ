import { readApiErrorBody, wordedForbiddenRefusal } from "@/lib/api-error-message";

/** How the finance report mappings panel words a refused request (#5347). */
export const SAVE_FALLBACK = "Failed to save finance mappings";
export const BACKFILL_FALLBACK = "Finance backfill failed";
// A dropped connection leaves the outcome unknown: the save, or the backfill
// still running on the server, may have gone through, so neither claims failure.
export const SAVE_UNCONFIRMED =
  "Could not confirm the save. Reload the page to check the finance mappings.";
export const BACKFILL_UNCONFIRMED =
  "Could not confirm the backfill. It may still be running, so wait a few minutes before running it again.";

// A bare 403 on either load hides the panel instead (`hidesPanel`), so this is
// only the shared load reader's required sentence, never shown. It names the
// permission both routes need: the Finance area at view level.
export const VIEW_FORBIDDEN =
  "Your admin role cannot view the finance report mappings. Finance view access is required. Refresh the page to see the latest permissions.";

/**
 * Whether a denial on one of the panel's loads hides the whole panel quietly,
 * after the dev breadcrumb: the embedding page hides this panel by matrix, so a
 * denial here means matrix/enforcement drift or a mid-session revocation. A 403
 * that carries its own sentence is thrown instead (#5347), because a refusal
 * with a reason is something the officer can act on; only the bare 403 of a
 * denial goes quiet. `alsoHideOn` lists the other statuses that do.
 */
export async function hidesPanel(
  response: Response,
  load: "mappings" | "chart-of-accounts",
  alsoHideOn: readonly number[],
): Promise<boolean> {
  let denied = alsoHideOn.includes(response.status);
  if (response.status === 403) {
    const worded = wordedForbiddenRefusal(await readApiErrorBody(response));
    if (worded) throw worded;
    denied = true;
  }
  if (denied && process.env.NODE_ENV !== "production") {
    console.warn(
      `FinanceReportMappingsPanel: ${load} fetch denied; hiding panel (matrix/enforcement drift or revoked session?)`,
    );
  }
  return denied;
}
