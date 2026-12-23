/**
 * What the redemptions panel says when a load or export is refused (#5347). The
 * redemptions route, list and export alike, needs Bookings view access, so that
 * is the permission a bare 403 names.
 */
export const LOAD_FALLBACK = "Failed to load redemptions";
export const EXPORT_FALLBACK = "Failed to export redemptions";
export const LOAD_FORBIDDEN =
  "Your admin role cannot view this promo code's redemptions. Bookings view access is required. Refresh the page to see the latest permissions.";
export const EXPORT_FORBIDDEN =
  "Your admin role cannot export this promo code's redemptions. Bookings view access is required. Refresh the page to see the latest permissions.";
