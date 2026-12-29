/** The error a member merge refuses with, and the 409s its engine (`member-merge.ts`) raises from more than one place or by reading an error. */
import logger from "@/lib/logger";
import { describeUniqueConstraintTarget, isPrismaUniqueConstraintError } from "@/lib/prisma-errors";

export class MemberMergeError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
    public readonly code?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "MemberMergeError";
  }
}

/** The booking-ownership 409. The count check and a spent booking wait both use it (#4860). */
export function bookingOwnershipDrift(): MemberMergeError {
  return new MemberMergeError(
    "Booking ownership changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
    409,
    "merge_drift_in_transaction",
    { driftFields: ["Booking.member"] },
  );
}

/** The #2672 refusal: a lodge this merge does not hold the capacity key for. */
export function partnerShareLodgeDrift(lodgeIds: readonly string[]): MemberMergeError {
  return new MemberMergeError(
    "A lodge booking for one of these members changed while the merge was running. Nothing was merged — please try again.",
    409,
    "partner_share_lodge_drift",
    { lodgeIds: [...lodgeIds] },
  );
}

/**
 * The refusal for a P2002 from a merge attempt, or null for any other error
 * (ALP-1299). The kept member gained a row, a notice they opened say, under the
 * same key as one of the duplicate's after the resolvers read both sides, so
 * the move broke the unique key. A refusal, never a second try: that would
 * settle the clash by dropping or changing a row, and only a fresh preview puts
 * that in front of the admin first.
 *
 * The database's own error is logged. A unique key no resolver knows about would
 * refuse the same two members every time, and only that error names the key.
 */
export function lateKeyCollisionRefusal(error: unknown): MemberMergeError | null {
  if (!isPrismaUniqueConstraintError(error)) return null;
  const model = (error as { meta?: { modelName?: unknown } }).meta?.modelName;
  logger.error(
    { err: error, model, constraint: describeUniqueConstraintTarget(error) },
    "Member merge refused: moving the duplicate's rows broke a unique key",
  );
  return new MemberMergeError(
    "The surviving member's records changed while the merge was running. Nothing was saved. Re-run the preview and try again.",
    409,
    "merge_drift_in_transaction",
    { driftFields: typeof model === "string" ? [model] : [] },
  );
}
