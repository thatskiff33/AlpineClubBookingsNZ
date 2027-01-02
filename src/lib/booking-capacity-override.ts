/**
 * ALP-1384 (`INV-LOCKOUT-042`): what one edit did about the booking's beds, and
 * so what becomes of an officer's earlier approval to let it in over capacity.
 * Every edit that writes the approval reads this one answer.
 */
export type EditBedCheck =
  /** The party fits its nights, so no approval is needed any more. */
  | "fits"
  /**
   * The nights are over capacity, but the booking keeps its beds (`bookingKeepsItsBeds`) and
   * the edit asks for no more of them (ALP-1442), so an approval it has still describes it.
   */
  | "over-but-no-more-beds"
  /** Over capacity, and an officer said yes to it in this edit. */
  | "overbooked"
  /** Not checked, because no guest or night moved: the approval still describes the booking. */
  | "beds-unchanged"
  /** Not checked, because the status holds no beds (a draft, a waitlist entry): nobody has approved these nights. */
  | "status-holds-no-beds";

/** Why an edit need not ask whether the lodge has room. Where it is null, the edit must ask. */
export type SkippedBedCheck = Extract<EditBedCheck, "beds-unchanged" | "status-holds-no-beds">;

/**
 * The approval columns this edit writes on the booking; `undefined`, which
 * Prisma leaves as stored, when the approval stands. Name both columns in the
 * write rather than spreading them: the censuses of booking money and sale
 * status writers read a booking update's fields from its source.
 */
export function capacityOverrideAfterEdit(
  bedCheck: EditBedCheck,
  officerId: string,
): { capacityOverriddenAt: Date | null | undefined; capacityOverriddenByMemberId: string | null | undefined } {
  switch (bedCheck) {
    case "beds-unchanged":
    case "over-but-no-more-beds":
      return { capacityOverriddenAt: undefined, capacityOverriddenByMemberId: undefined };
    case "overbooked":
      return { capacityOverriddenAt: new Date(), capacityOverriddenByMemberId: officerId };
    case "fits":
    case "status-holds-no-beds":
      return { capacityOverriddenAt: null, capacityOverriddenByMemberId: null };
  }
}
