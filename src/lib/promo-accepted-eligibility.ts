import type { PromoRuleSubject } from "@/lib/promo";

/** What `validatePromoCodeRules` reads to work a code out, not to decide whether it may be taken. */
type PromoTermField =
  | "id"
  | "type"
  | "currentRedemptions"
  | "maxRedemptionsTotal"
  | "maxUsesPerMember"
  | "maxUniqueMembersTotal"
  | "freeNightsPerIndividual"
  | "lifetimeFreeNightsCap"
  | "assignedMembersOnlyOwnNights";

/**
 * What `validatePromoCodeRules` asks before a code is TAKEN, answered for
 * one the member has already accepted (`INV-CAP-044`). A new field on
 * {@link PromoRuleSubject} does not compile until it is answered here or named a term.
 */
export const PROMO_ELIGIBILITY_ALREADY_ACCEPTED: Required<Omit<PromoRuleSubject, PromoTermField>> = {
  active: true,
  validFrom: null,
  validUntil: null,
  bookingStartFrom: null,
  bookingStartUntil: null,
  membersOnly: false,
  lodges: [],
};
