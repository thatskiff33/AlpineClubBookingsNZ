/**
 * Where a sign-up with no login stands once its link has been used (`INV-HOST-060`).
 * A leaf: the browser page reads it too.
 */
export const GROUP_JOIN_STANDINGS = ["waiting", "payable", "paid", "ended"] as const;
export type GroupJoinStanding = (typeof GROUP_JOIN_STANDINGS)[number];

/** The standing in a reply; `payable`, what every reply meant before, when it names none. */
export function groupJoinStandingOf(value: unknown): GroupJoinStanding {
  return GROUP_JOIN_STANDINGS.find((standing) => standing === value) ?? "payable";
}
