/**
 * WHY a change fee on this booking was waived, as it is stored (#3232 D2).
 *
 * ONE HOME, because it is written twice — onto the `BookingModification` row and
 * onto the audit row — and read by a treasurer reconciling change-fee income
 * against the club's setting. Two string literals that must agree is exactly the
 * shape `INV-SSOT-001` is about: the pair that drifted would be the pair a query
 * for waived fees silently under-counts.
 *
 * There is only ever one reason today, and the constant is named for the value
 * rather than for "the reason" so a second one can be added beside it rather than
 * by changing what this one means.
 */
export const LINKED_MOVE_CHANGE_FEE_WAIVED_REASON =
  "LINKED_MOVE_SUPERVISION_RULE" as const;
