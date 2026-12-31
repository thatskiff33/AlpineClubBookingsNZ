import type { AdultSupervisionAssessment } from "@/lib/adult-supervision";
import { adultSupervisionQuestion } from "@/lib/adult-supervision-question";
import {
  aggregatePolicyExceptionViolations,
  type AdultMemberHostingPolicyExceptionViolation,
} from "@/lib/booking-policy-exceptions";
import type { ClubDateFormat } from "@/lib/club-time";

/**
 * What an officer booking for a member is asked when non-member guests have a night
 * with no adult member (D-R4). When a child has a night with no adult too, it is one
 * question about both, so they give one reason once (`INV-HOST-054`).
 */
export function officerHostingQuestion(
  hosting: AdultMemberHostingPolicyExceptionViolation,
  supervision: Pick<AdultSupervisionAssessment, "children" | "nights"> | null,
  format: ClubDateFormat,
) {
  const exceptionReview = aggregatePolicyExceptionViolations([hosting]);
  if (supervision) {
    return {
      ...adultSupervisionQuestion(supervision, format),
      adultMemberHosting: { details: hosting.message, violations: exceptionReview.violations },
    };
  }
  return {
    error:
      "This booking has non-member guests on nights when no adult member is staying. Give a reason to record with the booking, then submit again.",
    details: hosting.message,
    code: "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED",
    violations: exceptionReview.violations,
    exceptionReview,
  };
}
