import { expect } from "vitest";

import { objectKeysAndLeaves } from "@/lib/__tests__/support/object-keys-and-leaves";
import type { OfficerOnlyBookingField } from "@/lib/member-booking-reply";

const AT = new Date("2026-06-20T01:02:03.000Z");
const OFFICER = "officer-only-member-id";
const REASON = "officer-only reason";
const PERSON = { id: OFFICER };

/**
 * Every officer-only field of a booking, its guests, payment, requests and joins, set. Spread
 * it over a row to test what a reply made from that row carries. `satisfies`
 * holds the list to the type the routes are checked against, so a new
 * officer-only column fails to compile here until it is added.
 */
export const OFFICER_ONLY_BOOKING_VALUES = {
  noEmails: true,
  noEmailsAt: AT,
  noEmailsByMemberId: OFFICER,
  noEmailsBy: PERSON,
  adultSupervisionEvidence: { reason: REASON },
  adultMemberHostingReview: { reason: REASON },
  adultMemberHostingReviewStatus: "APPROVED",
  adultMemberHostingReviewReason: REASON,
  adultMemberHostingReviewedById: OFFICER,
  adultMemberHostingReviewedBy: PERSON,
  adultMemberHostingReviewedAt: AT,
  adminReviewedById: OFFICER,
  adminReviewedBy: PERSON,
  createdById: OFFICER,
  createdBy: PERSON,
  deletedById: OFFICER,
  deletedBy: PERSON,
  deletedReason: REASON,
  adminCapacityHoldAt: AT,
  adminCapacityHoldByMemberId: OFFICER,
  adminCapacityHoldBy: PERSON,
  capacityOverriddenAt: AT,
  capacityOverriddenByMemberId: OFFICER,
  capacityOverriddenBy: PERSON,
  wholeLodgeHold: true,
  wholeLodgeHoldAt: AT,
  wholeLodgeHoldByMemberId: OFFICER,
  wholeLodgeHoldBy: PERSON,
  consentRespondedByMemberId: OFFICER,
  manuallyMarkedPaidAt: AT,
  manuallyMarkedPaidByMemberId: OFFICER,
  manuallyMarkedPaidBy: PERSON,
  manuallyMarkedPaidPreviousStatus: "CONFIRMED",
  manualPaymentNote: REASON,
  internalNotes: REASON,
  requestedByMemberId: OFFICER,
  requestedBy: PERSON,
  reviewedByMemberId: OFFICER,
  reviewedBy: PERSON,
  capacityOverridden: true,
  openStateKey: REASON,
  proposalSnapshot: { note: REASON },
  proposalHash: REASON,
  frozenEvidence: { note: REASON },
  attemptCount: 1,
  conflictCount: 1,
  linkedModificationId: OFFICER,
  version: 1,
  verificationTokenHash: REASON,
  verificationTokenExpiresAt: AT,
  guestsSnapshot: [PERSON],
  organiserMemberId: OFFICER,
  coverageInvalidationRevision: 1,
  stripeCustomerId: REASON,
  stripePaymentMethodId: REASON,
  stripeSetupIntentId: REASON,
  actorMemberId: OFFICER,
  snapshot: { note: REASON },
} as const satisfies Record<OfficerOnlyBookingField, unknown>;

/** No officer-only field, and none of the values above under another name. */
export function expectNoOfficerOnlyFields(reply: unknown): void {
  const { keys, leaves } = objectKeysAndLeaves(reply);
  expect(keys.filter((key) => key in OFFICER_ONLY_BOOKING_VALUES)).toEqual([]);
  expect(leaves.filter((leaf) => leaf === OFFICER || leaf === REASON || leaf === AT.toISOString())).toEqual([]);
}
