import { apiQuestionCodeFromBody } from "@/lib/api-error-message";
import type { AdultMemberHostingPolicyExceptionViolation } from "@/lib/booking-policy-exceptions";
import type { OverCapacityNight } from "@/lib/over-capacity-confirmation";
import { adultMemberHostingStateKey } from "@/lib/policies/adult-member-hosting";
import type { RefusedBookingReply } from "./booking-create-refusals";

/** The button that was pressed, and the email choice made for a Confirm. */
export type DeskPress = { action: "confirm"; notifyMember: boolean } | { action: "draft" };

/** An officer's answers, as `POST /api/bookings` takes them. */
export type CapacityAnswer = { confirmOverCapacity: true };
export type HostingAnswer = { adultMemberHostingReason: string };

/**
 * A question the create was refused with. `facts` is what the question was asked
 * about, as one comparable string: the nights and how far over each is, or the
 * hosting rule's own identity for the nights left uncovered. Null when the reply
 * did not say, which never matches anything.
 */
export type AskedQuestion = { press: DeskPress; facts: string | null } & (
  | { kind: "capacity"; nights: OverCapacityNight[] }
  | { kind: "hosting"; message: string }
);

function hostingFacts(violations: unknown): string | null {
  if (!Array.isArray(violations)) return null;
  const violation = (violations as AdultMemberHostingPolicyExceptionViolation[]).find(
    (entry) => entry?.reasonCode === "ADULT_MEMBER_HOSTING_REQUIRED",
  );
  return violation?.requirements?.uncovered?.length ? adultMemberHostingStateKey(violation) : null;
}

/**
 * The question in a refused Confirm or draft, or null when it asks nothing this
 * page can answer. Over capacity (#1695) is answered with a confirmation. The
 * hosting rule (#2364, D-R4) is answered with a reason, stored with the booking
 * as the record of who accepted it; that check runs before the draft/confirmed
 * fork, so a draft meets it too. A draft is never asked about capacity.
 */
export function readQuestion({ status, data }: RefusedBookingReply, press: DeskPress): AskedQuestion | null {
  const code = apiQuestionCodeFromBody(status, data);
  if (code === "OVER_CAPACITY_CONFIRM_REQUIRED" && press.action === "confirm") {
    const nights: OverCapacityNight[] = Array.isArray(data.nightDetails) ? data.nightDetails : [];
    const facts = nights.map((night) => `${night.date} ${night.availableBeds}`).join("|");
    return { kind: "capacity", press, nights, facts: facts || null };
  }
  if (code === "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED") {
    const message =
      typeof data.details === "string" && data.details
        ? data.details
        : typeof data.error === "string"
          ? data.error
          : "This booking has non-member guests on nights when no adult member is staying.";
    return { kind: "hosting", press, message, facts: hostingFacts(data.violations) };
  }
  return null;
}
