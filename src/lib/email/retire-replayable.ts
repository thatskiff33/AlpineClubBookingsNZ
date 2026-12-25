/**
 * Retire a `FAILED` email row so the email retry cron never replays it: its
 * attempts raised to the ceiling, its bodies dropped unless the caller says
 * otherwise, and `errorMessage` saying why. Guarded on the row exactly as the
 * caller read it (status, attempts, bodies), which the cron's own pre-send
 * claim also matches on (`emailRetryClaimWhere`): if the cron claims the row first,
 * this matches nothing; if this goes first, the cron's claim matches nothing.
 * One write for every retirement (`INV-SSOT`): the cron's booking emails it
 * cannot check (`cron-email-retry.ts`, #2258 and #2362) and an email no longer
 * wanted, such as a waitlist offer that is over (#5433 review).
 */
import type { Prisma } from "@prisma/client";

import { EMAIL_RETRY_MAX_ATTEMPTS, emailRetryClaimWhere } from "@/lib/email/retry-selection";
import { prisma } from "@/lib/prisma";

/**
 * What a retirement does with the row's kept bodies. `"drop"` (the default)
 * removes them. `"keep-for-review-queue"` keeps them for one case only: a
 * booking email with no booking (#2258), which the review queue shows as
 * retired with its body (`REQUEUEABLE_EMAIL_FAILURE_WHERE`). It is spelled out
 * so no caller keeps a body by leaving something off.
 */
export type RetiredEmailBodies = "drop" | "keep-for-review-queue";

export async function retireReplayableEmailRow(
  row: {
    id: string;
    attempts: number;
    htmlBody: string | null;
    bookingRetryHtmlBody: string | null;
    errorMessage: string;
    bodies?: RetiredEmailBodies;
  },
  /** A transaction's client when the retirement must commit with a decision (the waitlist's lapse). */
  db: Pick<Prisma.TransactionClient, "emailLog"> = prisma,
): Promise<{ count: number }> {
  return db.emailLog.updateMany({
    where: emailRetryClaimWhere(row),
    data: {
      attempts: EMAIL_RETRY_MAX_ATTEMPTS,
      lastAttemptAt: new Date(),
      ...(row.bodies === "keep-for-review-queue" ? {} : { htmlBody: null, bookingRetryHtmlBody: null }),
      errorMessage: row.errorMessage,
      // #3035: whatever held this row back before, it is now retired for a
      // different reason and `errorMessage` says which. A stale
      // `deliveryBlockReason` would keep it inside the environment-withheld
      // count for the life of the installation.
      deliveryBlockReason: null,
    },
  });
}
