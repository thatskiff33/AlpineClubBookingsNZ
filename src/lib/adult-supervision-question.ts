import { describeSupervisionNights, type AdultSupervisionAssessment } from "@/lib/adult-supervision";
import type { ClubDateFormat } from "@/lib/club-time";

/** The code of the 409 an officer's create or copy is answered with until they give a reason. */
export const ADULT_SUPERVISION_CONFIRM_REQUIRED = "ADULT_SUPERVISION_CONFIRM_REQUIRED";

/** One child in the question, as its reader shows them. */
export type UncoveredChildNights = { name: string; nights: string[] };

/** The children a refused create or copy asks about, or null when the reply is not that question. */
export function uncoveredChildrenAsked(status: number | null, body: unknown): UncoveredChildNights[] | null {
  if (typeof body !== "object" || body === null) return null;
  const { code, adultSupervision } = body as { code?: unknown; adultSupervision?: { children?: unknown } | null };
  if (status !== 409 || code !== ADULT_SUPERVISION_CONFIRM_REQUIRED) return null;
  const children = adultSupervision?.children;
  return Array.isArray(children)
    ? children.filter((child): child is UncoveredChildNights => typeof child?.name === "string" && Array.isArray(child.nights))
    : [];
}

/**
 * The question an officer answers before a child is booked on a night with no
 * adult (`INV-HOST-054`): which children, which nights, and a reason to record.
 */
export function adultSupervisionQuestion(
  { children, nights }: Pick<AdultSupervisionAssessment, "children" | "nights">,
  format: ClubDateFormat,
) {
  return {
    error:
      "A child on this booking stays with no adult who has agreed to come. Give a reason to record with the booking, then submit again.",
    details: `No adult who has agreed to come is staying with a child on ${describeSupervisionNights(nights, format)}.`,
    code: ADULT_SUPERVISION_CONFIRM_REQUIRED,
    adultSupervision: { nights, children: children.map(({ name, nights: uncovered }) => ({ name, nights: uncovered })) },
  };
}
