import "server-only";

import type { XeroSyncOperation } from "@prisma/client";

import {
  claimResolvedInXeroMark,
  findRetryOverlappingMark,
  overtakenMarkRefusal,
  retryRunningRefusal,
  withdrawResolvedInXeroMark,
} from "@/lib/xero-operation-resolve-guards";
import { reviewResolvedInvoiceWorth } from "@/lib/xero-resolved-invoice-worth";
import { markSupplementaryInvoiceAttempt, type readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";
import { isRetriedCreate } from "@/lib/xero-supplementary-invoice-retry-source";

/**
 * The resolve route's mark on any row that asks for no credit note number,
 * and the look for a retry that would run beside it. `refused` left no mark;
 * `claimed` false means the row had moved.
 *
 * ALP-1179: a supplementary invoice's is written under the keys a retry claims
 * its row under, and rolled back where anything that could bill the same
 * changes is found beside it, or has run since the route read `beside`.
 *
 * #3635 decision 3, every other row: a queued retry that the drain has claimed
 * runs while the operation row still reads FAILED. Checked AFTER the mark is
 * written: a drain that read the row before the mark landed had already claimed
 * its queued row, so this read sees it - still RUNNING, or finished in the
 * moments since (review N4) - and the mark is withdrawn; a drain that reads
 * after the mark refuses to run.
 */
export async function markResolvedInXero(
  operation: XeroSyncOperation,
  mark: Parameters<typeof claimResolvedInXeroMark>[0],
  beside: Awaited<ReturnType<typeof readAttemptsBeside>>,
): Promise<{ claimed: boolean } | { refused: string }> {
  if (isRetriedCreate(operation)) {
    const marked = await markSupplementaryInvoiceAttempt(operation, beside, { says: "made-by-hand", write: (tx) => claimResolvedInXeroMark(mark, tx) });
    return marked.outcome === "overtaken" ? { refused: overtakenMarkRefusal(marked.beside, "resolve") } : { claimed: marked.outcome === "marked" };
  }
  if (!(await claimResolvedInXeroMark(mark))) return { claimed: false };
  const runningRetry = await findRetryOverlappingMark(mark.id, mark.resolvedAt);
  if (!runningRetry) {
    // ALP-1198: a mark kept without its task would hide what is left to bill, so neither stands without the other.
    await reviewResolvedInvoiceWorth(operation, mark.resolvedById).catch(async (error: unknown) => {
      await withdrawResolvedInXeroMark(mark.id, mark.resolvedAt);
      throw error;
    });
    return { claimed: true };
  }
  await withdrawResolvedInXeroMark(mark.id, mark.resolvedAt);
  return { refused: retryRunningRefusal(runningRetry) };
}
