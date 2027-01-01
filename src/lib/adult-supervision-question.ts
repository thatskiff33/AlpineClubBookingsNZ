import { describeSupervisionNights } from "@/lib/adult-supervision";
import type { ClubDateFormat } from "@/lib/club-time";

/** The code of the 409 a create, copy, confirm or draft payment is answered with until a reason is given. */
export const ADULT_SUPERVISION_CONFIRM_REQUIRED = "ADULT_SUPERVISION_CONFIRM_REQUIRED";

/**
 * The code of the 409 a member's "Send to an officer" gets when every child's night
 * has an adult by then: nothing is sent or confirmed, and they carry on themselves.
 */
export const ADULT_SUPERVISION_NIGHTS_COVERED = "ADULT_SUPERVISION_NIGHTS_COVERED";

/** The longest reason for a night with no adult, on every door and every box that asks for one. */
export const ADULT_SUPERVISION_REASON_MAX = 500;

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

/** Whether a reply says no night needs an officer any more. */
export function supervisionNightsCovered(status: number | null, body: unknown): boolean {
  return status === 409 && typeof body === "object" && body !== null && (body as { code?: unknown }).code === ADULT_SUPERVISION_NIGHTS_COVERED;
}

const OFFICER_QUESTION =
  "A child on this booking stays with no adult who has agreed to come. Give a reason to record with the booking, then submit again.";

/** The same question again: the nights are no longer the ones the officer's reason was given for. */
export const OFFICER_NIGHTS_CHANGED_QUESTION =
  "The nights a child stays with no adult who has agreed to come have changed. Nothing was confirmed or charged. Check the nights, then submit again.";

/** The same question to the member whose draft it is, who edits it or sends it to an officer. */
export const MEMBER_CONFIRM_QUESTION =
  "A child on this booking stays with no adult who has agreed to come, so it cannot be confirmed yet. Edit the booking so an adult stays every night a child does, or say why and send it to an officer.";

/** The same question to a member joining a group, who has saved nothing yet. */
export const MEMBER_JOIN_QUESTION =
  "A child you are adding stays with no adult who has agreed to come. Nothing has been booked. Add an adult who is coming too, or say why and send it to an officer.";

/** What a member gets when their reason arrives and every night has an adult after all. */
export const MEMBER_JOIN_NIGHTS_COVERED =
  "Every night now has an adult, so no officer needs to look at this. Nothing was sent or booked. You can join as usual.";

/** Someone signing up with no login: which dates, never whose (`INV-HOST-060`). */
export const PUBLIC_JOIN_QUESTION =
  "A child in your party has no adult staying on some nights. Nothing has been sent. Change who is coming, or go on and an officer will look at it.";

/** The dates a public sign-up asks about, or null when the reply is not that question. */
export function uncoveredNightsAsked(status: number | null, body: unknown): string[] | null {
  if (typeof body !== "object" || body === null) return null;
  const { code, adultSupervision } = body as { code?: unknown; adultSupervision?: { nights?: unknown } | null };
  if (status !== 409 || code !== ADULT_SUPERVISION_CONFIRM_REQUIRED) return null;
  const nights = adultSupervision?.nights;
  return Array.isArray(nights) ? nights.filter((night): night is string => typeof night === "string") : [];
}

/**
 * The question answered before a child is booked, or a booking confirmed, on a
 * night with no adult (`INV-HOST-054`, `INV-HOST-058`): which children, which
 * nights, and a reason to record. `error` is worded for an officer unless given.
 */
export function adultSupervisionQuestion(
  { children, nights }: { children: readonly UncoveredChildNights[]; nights: readonly string[] },
  format: ClubDateFormat,
  error = OFFICER_QUESTION,
) {
  return {
    error,
    details: `No adult who has agreed to come is staying with a child on ${describeSupervisionNights(nights, format)}.`,
    code: ADULT_SUPERVISION_CONFIRM_REQUIRED,
    adultSupervision: { nights, children: children.map(({ name, nights: uncovered }) => ({ name, nights: uncovered })) },
  };
}
