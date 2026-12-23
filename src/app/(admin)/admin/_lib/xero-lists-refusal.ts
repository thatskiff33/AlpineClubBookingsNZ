/**
 * What a bare 403 on the Xero account or item list names (#5347). The lists sit
 * under `/api/admin/xero`, the finance area, so Finance view is what they need.
 * The fee and promo forms both read it; a worded 403 keeps its own sentence.
 */
export const XERO_LISTS_VIEW_FORBIDDEN =
  "Your admin role cannot view the Xero lists. Finance view access is required. Refresh the page to see the latest permissions.";
