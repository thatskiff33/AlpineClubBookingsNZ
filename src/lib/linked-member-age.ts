import type { AgeTier } from "@prisma/client";

/** The linked member's recorded age, as the children's rule reads it (`INV-HOST-062`). Null only for a guest linked to nobody. */
export type LinkedMemberAge = { member: { ageTier: AgeTier } | null };

export function linkedMemberAge(
  memberId: string,
  linkedMembers: ReadonlyMap<string, { ageTier: AgeTier }>,
): LinkedMemberAge["member"] {
  const member = linkedMembers.get(memberId);
  return member ? { ageTier: member.ageTier } : null;
}
