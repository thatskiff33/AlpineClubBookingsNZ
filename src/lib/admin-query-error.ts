import { readValidationDetails } from "@/lib/format-validation-errors";
import {
  apiErrorMessageFromBody,
  readApiErrorBody,
  wordedForbiddenRefusal,
} from "@/lib/api-error-message";

/**
 * Why an admin list API refused a query, in words an operator can act on.
 *
 * The admin list routes validate their query string with zod and answer a bad
 * one with `{ error, details: <zod flatten()> }` and a 400. The useful sentence
 * is the FIELD message — "Enter an amount. For $125.00, enter 125.00…", "Amount max
 * must be greater than or equal to amount min" — not the generic `error`.
 *
 * This exists because the payments screen used to run `if (res.ok) { … }` with
 * no `else`: a refused query left the previous query's rows on screen under a
 * filter chip that had never been applied, and the reason was only visible in a
 * network panel (#2685 review). A screen calling this renders what it returns
 * and clears its dataset.
 *
 * Everything about the body is treated as untrusted: a 403, a 500, an HTML error
 * page, or a shape that is not zod's at all falls back to `fallback` rather than
 * showing the operator nothing or a fragment of a stack trace.
 */
export async function readAdminQueryErrorMessage(
  res: Response,
  fallback: string,
): Promise<string> {
  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    return fallback;
  }

  // The one reader of a validation refusal's `details` (#4467): the first
  // field message, else the first form-level one.
  const details = readValidationDetails(payload);
  return details?.fieldErrors[0]?.[1][0] ?? details?.formErrors[0] ?? fallback;
}

/**
 * The sentences an admin list shows when its read fails without a refusal to
 * quote (#4961), shared so the four pages that render `AdminLoadError` cannot
 * drift into four wordings of one outage.
 *
 * Neither sentence says anything about what was or was not saved. Each read is
 * also re-run straight after a write (a send, a payment, a PIN reset), where a
 * "nothing was changed" claim would sit beside the page's own success message.
 */
export const ADMIN_LOAD_NETWORK_ERROR =
  "The server could not be reached. Check your connection, then try again.";
export const ADMIN_LOAD_FAILED_ERROR =
  "The server could not answer just now. Try again.";

/**
 * What a list read says for a bare 403 (#5361): the permission guard's plain
 * "Forbidden" is not a sentence. A stale tab whose role was narrowed after the
 * page loaded is the usual cause, so it says where to look. A 403 with its own
 * worded refusal ("Two-factor verification required") keeps that instead.
 */
export const ADMIN_LOAD_FORBIDDEN_ERROR =
  "Your admin role cannot view this list. Refresh the page to see the latest permissions.";

/**
 * The sentence for a failed admin list read: a bare 403 becomes
 * {@link ADMIN_LOAD_FORBIDDEN_ERROR}, any other refusal keeps its own words,
 * and a reply with none says {@link ADMIN_LOAD_FAILED_ERROR}.
 */
export async function adminLoadErrorMessage(res: Response): Promise<string> {
  const body = await readApiErrorBody(res);
  if (res.status === 403) {
    return wordedForbiddenRefusal(body)?.message ?? ADMIN_LOAD_FORBIDDEN_ERROR;
  }
  return apiErrorMessageFromBody(body, ADMIN_LOAD_FAILED_ERROR);
}
