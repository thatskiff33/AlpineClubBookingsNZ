import type { NextResponse } from "next/server";
import { hostingCoverageParticipantRetryResponse } from "@/lib/adult-member-hosting-retry-response";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { waitlistApprovalRefused } from "@/lib/waitlist-review-approval";

/**
 * The answer when a review claim rolled back with nothing recorded: a refused
 * waitlist approval says why, one that met a hosting check under way asks for a
 * retry, and one that ran out of its lock(1) budget is the
 * shared retryable 503 (`INV-LOCK-006`). Anything else is thrown on.
 */
export function reviewClaimContended(err: unknown, bookingId: string): NextResponse {
  const answer = waitlistApprovalRefused(err) ?? hostingCoverageParticipantRetryResponse(err) ?? transactionContendedResponse(
    err,
    "Booking review claim contended for the lock(1) budget",
    { context: { bookingId } },
  );
  if (answer) return answer;
  throw err;
}
