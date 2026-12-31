/**
 * What `Booking.adultSupervisionEvidence` holds (`INV-HOST-056`): the children and
 * nights the no-adult review is about, and those an officer has already decided.
 * NULL on a review from before the nightly rule.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";

import type { ChildNights } from "@/lib/adult-supervision";
import { compareOrdinal } from "@/lib/ordinal-order";

const childNightsSchema = z.object({ guestId: z.string(), nights: z.array(z.string()) });
const evidenceSchema = z.object({
  version: z.literal(1),
  uncovered: z.array(childNightsSchema),
  decided: z.array(childNightsSchema),
});

export type AdultSupervisionEvidence = z.infer<typeof evidenceSchema>;

/** The stored evidence, or null when there is none or it cannot be read. */
export function parseSupervisionEvidence(stored: unknown): AdultSupervisionEvidence | null {
  const parsed = evidenceSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export function supervisionEvidence(
  uncovered: readonly ChildNights[],
  decided: readonly ChildNights[] = [],
): AdultSupervisionEvidence {
  return { version: 1, uncovered: joinChildNights(uncovered), decided: joinChildNights(decided) };
}

/** As a JSON column value: the writer's `null` is the database's NULL. */
export function supervisionEvidenceJson(evidence: AdultSupervisionEvidence): Prisma.InputJsonObject {
  return evidence as unknown as Prisma.InputJsonObject;
}

/** Every child-night in any of the lists, once each: children by id, nights sorted. */
export function joinChildNights(...lists: ReadonlyArray<readonly ChildNights[]>): ChildNights[] {
  const byChild = new Map<string, Set<string>>();
  for (const { guestId, nights } of lists.flat()) {
    const held = byChild.get(guestId) ?? new Set<string>();
    for (const night of nights) held.add(night);
    byChild.set(guestId, held);
  }
  return [...byChild]
    .filter(([, nights]) => nights.size > 0)
    .map(([guestId, nights]) => ({ guestId, nights: [...nights].sort() }))
    .sort((a, b) => compareOrdinal(a.guestId, b.guestId));
}

function filterChildNights(from: readonly ChildNights[], other: readonly ChildNights[], keepShared: boolean): ChildNights[] {
  const held = new Map(joinChildNights(other).map((child) => [child.guestId, new Set(child.nights)]));
  return joinChildNights(
    from.map(({ guestId, nights }) => ({
      guestId,
      nights: nights.filter((night) => (held.get(guestId)?.has(night) ?? false) === keepShared),
    })),
  );
}

/** Whether two lists hold the same nights for the same children, in any order. */
export function sameChildNights(a: readonly ChildNights[], b: readonly ChildNights[]): boolean {
  return JSON.stringify(joinChildNights(a)) === JSON.stringify(joinChildNights(b));
}

/** The child-nights of `from` that are not in `other`. */
export function childNightsExcept(from: readonly ChildNights[], other: readonly ChildNights[]): ChildNights[] {
  return filterChildNights(from, other, false);
}

/** The child-nights in both. */
export function childNightsInBoth(from: readonly ChildNights[], other: readonly ChildNights[]): ChildNights[] {
  return filterChildNights(from, other, true);
}

/**
 * The child-nights an officer has decided. An approval with no evidence is from
 * before the nightly rule and covers every night the children then held.
 *
 * The status is read with the evidence, because the release before this rule
 * writes one and not the other while both run: its approval covers the nights that
 * were open, and a review it cleared has decided nothing.
 */
export function decidedChildNights(
  review: { adminReviewStatus: string | null; adultSupervisionEvidence: unknown },
  heldChildNights: readonly ChildNights[],
): ChildNights[] {
  const evidence = parseSupervisionEvidence(review.adultSupervisionEvidence);
  if (review.adminReviewStatus === null) return [];
  const approved = review.adminReviewStatus === "APPROVED";
  if (evidence) return approved ? joinChildNights(evidence.decided, evidence.uncovered) : evidence.decided;
  return approved ? joinChildNights(heldChildNights) : [];
}
