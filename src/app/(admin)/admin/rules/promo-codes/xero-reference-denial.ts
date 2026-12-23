import { loadRefusalFromResponse } from "@/hooks/use-section-edit-state";

const FALLBACK = "Xero not connected or accounts/items unavailable";

/**
 * Finance view is what the Xero lists need, so that is what a bare 403 names.
 * The promo form types the codes by hand when the lists are denied, so this
 * sentence goes to the developer console, not the page (#5347).
 */
const VIEW_FORBIDDEN =
  "Your admin role cannot view the Xero lists. Finance view access is required. Refresh the page to see the latest permissions.";

/** 401 and 404 never reach the officer: an expired sign-in or a module that is off. */
const quiet = (status: number) => status === 401 || status === 404;

/**
 * Why the promo form's optional Xero account and item lists were denied, or
 * `null` when they were not. Denial is not an error here, the form falls back
 * to its manual code inputs and shows no banner, so the sentence is only for
 * the console, but a 403 is still read through the shared reader (a worded
 * 403 keeps its own sentence), not worded here.
 */
export async function xeroReferenceDenial(accounts: Response, items: Response): Promise<string | null> {
  if (accounts.status === 403) {
    const refusal = await loadRefusalFromResponse(accounts, FALLBACK, VIEW_FORBIDDEN);
    return refusal.message;
  }
  if (items.status === 403) {
    const refusal = await loadRefusalFromResponse(items, FALLBACK, VIEW_FORBIDDEN);
    return refusal.message;
  }
  return quiet(accounts.status) || quiet(items.status) ? "The Xero lists are unavailable." : null;
}
