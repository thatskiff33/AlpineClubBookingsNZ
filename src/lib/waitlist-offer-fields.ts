/**
 * Every column that belongs to an open waitlist offer, as an offer that is over
 * leaves them. One value, so a path that ends an offer cannot keep a part of it
 * (`INV-SSOT-001`). `waitlistRequestedCheckIn` is not here: it belongs to the
 * entry and outlives its offers (`INV-CAP-044`).
 */
export const CLEARED_WAITLIST_OFFER = {
  waitlistOfferedAt: null,
  waitlistOfferExpiresAt: null,
  waitlistOfferedLodgeId: null,
  waitlistOfferedPriceCents: null,
  waitlistOfferMinimumStayBasis: null,
} as const;
