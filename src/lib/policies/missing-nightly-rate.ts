import type { AgeTier } from "@prisma/client";
import { formatDateOnly } from "../date-only";

/**
 * A guest-night no active season prices, so the booking has no total to write.
 * Its own file because `pricing.ts` is at its size limit.
 */
export class MissingNightlyRateError extends Error {
  constructor(ageTier: AgeTier, rateMembershipTypeId: string, night: Date) {
    super(`No rate found for ${ageTier} (rate type: ${rateMembershipTypeId}) on ${formatDateOnly(night)}`);
    this.name = "MissingNightlyRateError";
  }
}

/**
 * For a `catch` whose caller can carry on without a price: null when a
 * guest-night has no rate. Any other fault is thrown on.
 */
export function nullWhenNightlyRateMissing(error: unknown): null {
  if (error instanceof MissingNightlyRateError) return null;
  throw error;
}

/** Why a price is missing. `refusal` is what could not be done; the caller adds what to do about it. */
export const missingNightlyRateReason = (refusal: string) =>
  `${refusal}, because a guest has no nightly rate for one of the nights.`;

/**
 * For anyone who cannot set rates: a member, or a guest with a link. It does not
 * say nothing was saved, because a repeat press can meet it while an earlier
 * press's reply is still missing (`INV-PAY-182`).
 */
export const MISSING_NIGHTLY_RATE_MESSAGE = `${missingNightlyRateReason("This booking cannot be priced")} Ask the club to set the rate, then try again.`;

/** For an officer, who can put it right. `refusal` is what could not be done. */
export const missingNightlyRateOfficerMessage = (refusal = "This booking cannot be priced") =>
  `${missingNightlyRateReason(refusal)} Check that a season covers the dates and has a rate for every guest.`;
