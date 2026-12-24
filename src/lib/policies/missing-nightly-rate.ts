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
