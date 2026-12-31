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

export type FamilyLinkDrift = {
  /** The self-relation column that moved. */
  column: string;
  /**
   * Which side moved: the master's own outgoing link, the duplicate's own
   * outgoing link, or another member's row that still points AT the duplicate
   * after the moves (an inbound link written mid-merge).
   */
  where: "master" | "duplicate" | "inbound";
};

/**
 * Club-admin vocabulary for the four self-relation columns, matching the
 * changelog's register ("who a member's parent or second parent is, whose
 * email address they share, and who confirmed their details"). The 409 message
 * is the WHOLE admin-facing contract — the merge page renders `data.error`
 * verbatim and never reads `details` — so it must not name raw database
 * columns; the raw column stays in `details.driftFamilyLinks` for machine
 * consumers and the audit trail. Unknown columns (a future fifth
 * self-relation) fall back to the column name rather than hiding.
 */
const FAMILY_LINK_LABELS: Record<string, string> = {
  parentMemberId: "parent",
  secondaryParentId: "second parent",
  inheritEmailFromId: "shared email address",
  // #2716: the CHOICE behind the shared address, which the merge moves in step
  // with the pointer. Two labels rather than one because a drift on either is a
  // real, separately-recoverable state, and collapsing them would tell an admin
  // the addresses conflict when what conflicts is who was chosen.
  inheritEmailChoiceId: "who the shared email address was inherited from",
  detailsConfirmedByMemberId: "details confirmed by",
};

/** Plain-English rendering of one family-link drift entry for the 409 message. */
export function describeFamilyLinkDrift(drift: FamilyLinkDrift): string {
  const label = FAMILY_LINK_LABELS[drift.column] ?? drift.column;
  switch (drift.where) {
    case "master":
      return `${label} (on the surviving member)`;
    case "duplicate":
      return `${label} (on the duplicate)`;
    case "inbound":
      return `${label} (another member now links to the duplicate)`;
  }
}

/**
 * The one 409 every family-link drift arm throws (#2437): step 1's
 * value-conditional nulling when the master's pointer moved under it, and the
 * step-5 under-lock differ. Same code and message register as the #2243 field
 * drift so the route and the merge page need no new handling.
 */
export function familyLinkDriftError(drifts: readonly FamilyLinkDrift[]): MemberMergeError {
  return new MemberMergeError(
    `These family links changed while the merge was running: ${drifts
      .map(describeFamilyLinkDrift)
      .join(", ")}. ` +
      "Nothing was saved. Re-run the preview and try again.",
    409,
    "merge_drift_in_transaction",
    { driftFamilyLinks: [...drifts] },
  );
}
