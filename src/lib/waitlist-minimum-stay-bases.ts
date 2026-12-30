/**
 * The answers a club or lodge can give to "which nights does the minimum stay
 * count once a waiting member's first night has passed?" (`INV-CAP-044`), in the
 * order the settings card lists them. Loads nothing, so the card, the route's
 * request schema and the AI app catalogue all name them from here.
 */
import type { WaitlistMinimumStayBasis } from "@prisma/client";

export const WAITLIST_MINIMUM_STAY_BASES = [
  "NIGHTS_ASKED_FOR",
  "NIGHTS_LEFT",
] as const satisfies readonly WaitlistMinimumStayBasis[];

export type WaitlistMinimumStayBasisValue =
  (typeof WAITLIST_MINIMUM_STAY_BASES)[number];

export function isWaitlistMinimumStayBasis(
  value: unknown,
): value is WaitlistMinimumStayBasisValue {
  return WAITLIST_MINIMUM_STAY_BASES.some((basis) => basis === value);
}
