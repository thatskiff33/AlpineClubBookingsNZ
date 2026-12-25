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
 * What an officer's own write throws for `error`: a guest-night with no rate as a
 * 400 in the officer's words, since they can set it, and anything else unchanged.
 * Either rolls the write back. `refusal` is what could not be done.
 */
export const missingRateForOfficer = (error: unknown, refusal?: string): unknown =>
  error instanceof MissingNightlyRateError ? new ApiError(missingNightlyRateOfficerMessage(refusal), 400) : error;
