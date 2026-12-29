/**
 * Which nights the minimum stay counts when the waitlist offers somebody whose
 * first night has passed (`INV-CAP-044`): the nights they asked for, or only the
 * nights that are left. It never changes WHICH nights are offered.
 *
 * Its own table rather than a `LodgeSettings` column: an unlinked legacy row
 * there can serve several lodges, and this answer belongs to exactly one.
 */
import type { Prisma, WaitlistMinimumStayBasis } from "@prisma/client";

import { DEFAULT_WAITLIST_MINIMUM_STAY_BASIS } from "@/config/club-settings-defaults";

/** The `scopeKey` of the club's own row; a lodge's row is keyed on its id. */
const CLUB_SCOPE_KEY = "club-wide";

/** Refusal an officer reads when their open editor lost a compare-and-swap. */
export const STALE_WAITLIST_MINIMUM_STAY_POLICY_MESSAGE =
  "This waitlist setting changed since you opened it, so nothing was saved. " +
  "The latest setting is shown below. Check it and try again.";

export const INACTIVE_WAITLIST_MINIMUM_STAY_LODGE_MESSAGE =
  "That lodge was not found or is not active, so a waitlist setting cannot be " +
  "saved for it.";

/** The club's row has nothing above it; a CHECK on the table refuses it too. */
export const CLUB_WAITLIST_MINIMUM_STAY_NEEDS_ANSWER_MESSAGE =
  "The club's setting has nothing above it to follow. Choose the nights they " +
  "asked for or the nights that are left.";

export type WaitlistMinimumStaySource =
  | "LODGE"
  | "CLUB_WIDE"
  | "BUILT_IN_DEFAULT";

export function waitlistMinimumStayScopeKey(lodgeId: string | null): string {
  return lodgeId ?? CLUB_SCOPE_KEY;
}

/**
 * The answer in force: the lodge's own, else the club's, else the built-in one.
 * A lodge row holding null follows the club. `lodgeId: null` asks for the club's.
 */
export function resolveWaitlistMinimumStayBasis(
  rows: ReadonlyArray<{
    scopeKey: string;
    basis: WaitlistMinimumStayBasis | null;
  }>,
  lodgeId: string | null,
): { basis: WaitlistMinimumStayBasis; source: WaitlistMinimumStaySource } {
  const answerAt = (scope: string | null) =>
    rows.find((row) => row.scopeKey === waitlistMinimumStayScopeKey(scope))
      ?.basis ?? null;
  const own = lodgeId === null ? null : answerAt(lodgeId);
  if (own) return { basis: own, source: "LODGE" };
  const club = answerAt(null);
  if (club) return { basis: club, source: "CLUB_WIDE" };
  return {
    basis: DEFAULT_WAITLIST_MINIMUM_STAY_BASIS,
    source: "BUILT_IN_DEFAULT",
  };
}

/** The rows that can answer for one scope: its own and the club's. */
export function waitlistMinimumStayPolicyWhere(
  lodgeId: string | null,
): Prisma.WaitlistMinimumStayPolicyWhereInput {
  return {
    scopeKey: {
      in: [
        ...new Set([
          waitlistMinimumStayScopeKey(null),
          waitlistMinimumStayScopeKey(lodgeId),
        ]),
      ],
    },
  };
}

/** The answer in force at one lodge, on the caller's own connection. */
export async function readWaitlistMinimumStayBasis(
  db: Pick<Prisma.TransactionClient, "waitlistMinimumStayPolicy">,
  lodgeId: string,
): Promise<WaitlistMinimumStayBasis> {
  const rows = await db.waitlistMinimumStayPolicy.findMany({
    where: waitlistMinimumStayPolicyWhere(lodgeId),
    select: { scopeKey: true, basis: true },
  });
  return resolveWaitlistMinimumStayBasis(rows, lodgeId).basis;
}
