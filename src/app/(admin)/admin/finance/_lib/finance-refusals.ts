import { loadRefusalFromResponse, saveErrorMessage, saveRefusalFromResponse } from "@/hooks/use-section-edit-state"

/**
 * What the Finance list screens say when a read or a write is refused (#5347).
 * Each reads the reply through the shared section-edit readers, so a worded 403
 * keeps its sentence, a 4xx shows the route's, and a 5xx or an unreadable reply
 * shows the screen's own message. A bare 403 on a write is the shared save
 * reason (the writes need Finance edit access); on a read it is the screen's own
 * sentence below, naming the Finance view access its route needs.
 */
const REFRESH_HINT = "Refresh the page to see the latest permissions."
export const PAYMENTS_VIEW_FORBIDDEN = `Your admin role cannot view payments. Finance view access is required. ${REFRESH_HINT}`
export const REPORTS_VIEW_FORBIDDEN = `Your admin role cannot view these reports. Finance view access is required. ${REFRESH_HINT}`
export const SUBSCRIPTIONS_VIEW_FORBIDDEN = `Your admin role cannot view subscriptions. Finance view access is required. ${REFRESH_HINT}`
export const BILLING_VIEW_FORBIDDEN = `Your admin role cannot view the billing preview. Finance view access is required. ${REFRESH_HINT}`

/** The sentence for a Finance read the admin's role may not make, naming the access its route needs. */
export function financeViewForbidden(what: string): string {
  return `Your admin role cannot view ${what}. Finance view access is required. ${REFRESH_HINT}`
}

/** The Xero pages (#5347): every `/api/admin/xero` read is Finance view. */
export const XERO_VIEW_FORBIDDEN = financeViewForbidden("this Xero information")
export const UNALLOCATED_VIEW_FORBIDDEN = financeViewForbidden("unallocated payments")
export const MEMBER_GROUPING_VIEW_FORBIDDEN = financeViewForbidden("Xero member grouping")
export const TAX_CATEGORIES_VIEW_FORBIDDEN = financeViewForbidden("the tax categories")
export const TAX_OVERRIDES_VIEW_FORBIDDEN = financeViewForbidden("the GST override status")

/** The sentence for a refused read: {@link loadRefusalFromResponse}'s. */
export async function financeLoadSentence(
  response: Response,
  fallback: string,
  viewForbidden: string,
): Promise<string> {
  return (await loadRefusalFromResponse(response, fallback, viewForbidden)).message
}

/** The sentence for a refused write: {@link saveRefusalFromResponse}'s, worded by `saveErrorMessage`. */
export async function financeWriteSentence(response: Response, fallback: string): Promise<string> {
  return saveErrorMessage(await saveRefusalFromResponse(response, fallback), fallback)
}
