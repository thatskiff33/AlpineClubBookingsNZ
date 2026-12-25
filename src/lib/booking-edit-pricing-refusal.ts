import { ApiError } from "@/lib/api-error";
import { MembershipTypeBookingPolicyError } from "@/lib/membership-type-policy";
import { MissingNightlyRateError, missingNightlyRateOfficerMessage } from "@/lib/policies/missing-nightly-rate";

/**
 * True for a refusal that pricing itself decides: a membership type that may not
 * book, or a guest-night with no rate. A pricing `catch` throws these on for the
 * route to answer in its reader's words, and calls anything else a fault.
 */
export const isPricingRefusal = (error: unknown): boolean =>
  error instanceof MembershipTypeBookingPolicyError || error instanceof MissingNightlyRateError;

/**
 * What a policy-exception approval throws for `error`: a guest-night with no rate
 * as the officer's refusal, since they can set it, and anything else unchanged.
 * Either rolls the approval back.
 */
export const missingRateForOfficer = (error: unknown): unknown =>
  error instanceof MissingNightlyRateError ? new ApiError(missingNightlyRateOfficerMessage(), 400) : error;
