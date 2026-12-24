import { findStandingEmailBlock } from "@/lib/email-suppression";
import type { RetryCandidate } from "@/lib/email/retry-still-wanted";

/**
 * #5568: is a complaint alert copy the retry job is about to replay still
 * true? Only while the block it reports stands, unbroken since the copy was
 * written: the same rule its sender applies (`findStandingEmailBlock`). A copy
 * the previous release wrote names no block, so it is replayed unchecked, as
 * that release would: better an alert about a lifted block than none.
 */
export async function complaintAlertStillWanted({ reportedSuppressionId, createdAt }: RetryCandidate): Promise<true | string> {
  if (!reportedSuppressionId) return true;
  const block = await findStandingEmailBlock({ id: reportedSuppressionId, since: createdAt });
  return block ? true : "the block it reports was lifted";
}
