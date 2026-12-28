/**
 * The two questions the wizard asks about chosen dates before it opens the
 * guests step: which beds are free, and whether the booking rules allow the stay.
 *
 * Each either answers or throws the sentence the member sees (ALP-1186). A
 * refusal, a dropped connection, and a reply with no answer in it all leave the
 * dates unchecked, and the guests step opened with no warning reads as "these
 * dates are fine", so none of them may pass for an answer. An answer that the
 * rules are NOT met is an answer: the wizard words that one from the reply.
 */
import { ApiRefusalError, readApiObjectOrNull, wordedForbiddenRefusal } from "@/lib/api-error-message";
import { stayNotChecked, type StayCheck } from "@/lib/stay-check-refusal-copy";
import type { AdvisoryNight } from "./capacity-advisory";

export interface StayToCheck {
  checkIn: string;
  checkOut: string;
  lodgeId: string;
}

async function askStayCheck(
  check: StayCheck,
  route: string,
  { checkIn, checkOut, lodgeId }: StayToCheck,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(
      `${route}?checkIn=${checkIn}&checkOut=${checkOut}&lodgeId=${encodeURIComponent(lodgeId)}`,
      { signal },
    );
  } catch {
    throw new ApiRefusalError(stayNotChecked(check));
  }
  const body = await readApiObjectOrNull(res);
  if (res.ok && body) return body;
  // A 403 can name something the member can put right, so its own words are kept.
  throw (
    (res.status === 403 ? wordedForbiddenRefusal(body) : null) ??
    new ApiRefusalError(stayNotChecked(check, res.status))
  );
}

/** Free beds for each night, and the lodge's own capacity when the reply states it (#2930). */
export async function checkFreeBeds(stay: StayToCheck, signal: AbortSignal) {
  const { nightDetails, lodgeCapacity } = await askStayCheck("beds", "/api/availability/check", stay, signal);
  if (!Array.isArray(nightDetails)) throw new ApiRefusalError(stayNotChecked("beds"));
  return {
    nightDetails: nightDetails as AdvisoryNight[],
    lodgeCapacity: typeof lodgeCapacity === "number" ? lodgeCapacity : null,
  };
}

/** Whether the stay meets the booking rules, and if not the sentence that says why. */
export async function checkBookingRules(stay: StayToCheck, signal: AbortSignal) {
  const { valid, message, exceptionReview, cancellationSchedule } = await askStayCheck(
    "rules",
    "/api/booking-policies/check",
    stay,
    signal,
  );
  if (valid === true) return { notMet: null, exceptionReview, cancellationSchedule };
  // "Not allowed" with no reason is not an answer the member can be shown.
  if (valid !== false || typeof message !== "string" || !message) {
    throw new ApiRefusalError(stayNotChecked("rules"));
  }
  return { notMet: message, exceptionReview, cancellationSchedule };
}
