/**
 * Money/roster resolvers whose dropped duplicates deserve a SPECIFIC preview
 * note: a dropped PromoRedemptionAllocation removes a promo money-allocation
 * row; a dropped GroupBookingJoin removes a group-roster row.
 */
export const MONEY_ROSTER_DROP_NOTES: Record<string, string> = {
  "PromoRedemptionAllocation.member":
    "duplicate promo redemption allocation row(s) will be dropped (the master already holds the same allocation) — the dropped rows' promo money history is removed, together with the per-night adjustment rows that decomposed them (INV-MONEY-029); the master's own allocation still matches its rows, and the booking's build-up reads as not known until its promotion is next recomputed.",
  "GroupBookingJoin.joinerMember":
    "duplicate group-booking join row(s) will be dropped (both members joined the same group booking) — the dropped rows leave that group's roster.",
};
