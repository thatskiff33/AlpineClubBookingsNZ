import "server-only";

import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { prisma } from "@/lib/prisma";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import type { ConflictingRetry } from "@/lib/xero-operation-resolve-guards";
import { buildXeroOperationRequeueCorrelationKey } from "@/lib/xero-operation-queue";
import { isActiveAttempt, mayShareKey, readSupplementaryInvoiceAttempts } from "@/lib/xero-supplementary-invoice-attempts";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { keysOfAttempt, readShareInvoiceAttempts } from "@/lib/xero-supplementary-invoice-officer-marks";
import { isRetriedCreate } from "@/lib/xero-supplementary-invoice-retry-source";

/**
 * ALP-1179 (`INV-PAY-183`): AN OFFICER'S MARK AND AN OFFICER'S RETRY OF ONE EXTRA
 * INVOICE NEVER BOTH STAND.
 *
 * A retry sends on a row of its own, so a mark on the clicked row could commit
 * while one started beside it: the officer raised $90.00 by hand, the app sent
 * its own, and the member was billed $180.00. The mark now takes the keys a
 * retry claims its row under, writes, and only THEN looks for one. A retry that
 * had the keys first is seen there and the mark rolls back; one that comes after
 * plans again under them and finds the mark.
 */

/** An attempt, or the queued Retry of one, as far as a mark compares it. */
type Attempt = Pick<XeroSyncOperation, "id" | "status" | "startedAt" | "completedAt">;

interface Mark {
  /**
   * What the mark says. `one-request`: no more of this same invoice goes out
   * (non-replayable). `made-by-hand`: this money is billed, so no other attempt at
   * the same booking changes may still go either: $90.00 resolved beside a running
   * $120.00 would bill $210.00.
   */
  says: "one-request" | "made-by-hand";
  /**
   * The mark records an invoice a person named (ALP-1198). One invoice is
   * recorded once, whatever it bills, so this mark takes `lock(1)` first, which
   * every other answer that names an invoice holds.
   */
  namesAnInvoice?: boolean;
  /** The guarded write of the clicked row, and anything that must stand or fall with it. False where the row had moved. */
  write: (tx: Prisma.TransactionClient) => Promise<boolean>;
}

/** Rolls the mark back: `beside` is what was found. */
class MarkOvertakenError extends Error {
  constructor(readonly beside: ConflictingRetry) {
    super("An attempt at this supplementary Xero invoice started, or changed, beside the mark");
  }
}

/**
 * Every attempt a mark that `says` so is held to, and the queued Retries of them.
 * For `made-by-hand` that is every attempt at the booking changes `operation`
 * bills, a share's own invoice included (ALP-1225): a change resolved at its full
 * $120.00 beside a share's queued $30.00 would bill $150.00.
 */
async function attemptsBilling(tx: Prisma.TransactionClient, operation: XeroSyncOperation, billedChangeIds: readonly string[], says: Mark["says"]): Promise<Attempt[]> {
  const localModel = operation.localModel as XeroSupplementaryInvoiceAnchorModel;
  const own = (await readSupplementaryInvoiceAttempts(tx, { localModel, changeIds: billedChangeIds })).rows;
  const shares = says === "made-by-hand" && localModel === "BookingModification" ? await readShareInvoiceAttempts(tx, billedChangeIds) : null;
  const attempts = says === "made-by-hand" ? [...own, ...(shares?.rows ?? [])] : own.filter((row) => mayShareKey(operation, row));
  const queuedRetries = await tx.xeroSyncOperation.findMany({
    where: { operationType: XERO_REQUEUE_OPERATION_TYPE, correlationKey: { in: attempts.map((row) => buildXeroOperationRequeueCorrelationKey(row.id)) } },
    select: { id: true, status: true, startedAt: true, completedAt: true },
  });
  return [...attempts, ...queuedRetries];
}

async function changesBilledBy(tx: Prisma.TransactionClient, operation: XeroSyncOperation): Promise<string[]> {
  const localModel = operation.localModel as XeroSupplementaryInvoiceAnchorModel;
  return (await readSupplementaryInvoiceAttempts(tx, { localModel, changeIds: [operation.localId!] })).billedChangeIds(operation);
}

/**
 * What stands beside `operation` as its route read it, for the mark to compare
 * with. Read straight after the row itself: one that starts and ends between the
 * route's read and its mark is found by what it changed. Nothing for a row that
 * is no supplementary invoice's.
 */
export async function readAttemptsBeside(operation: XeroSyncOperation): Promise<readonly Attempt[]> {
  return isRetriedCreate(operation) ? attemptsBilling(prisma, operation, await changesBilledBy(prisma, operation), "made-by-hand") : [];
}

const ranSince = (before: Attempt | undefined, now: Attempt) =>
  !before || before.status !== now.status || before.startedAt?.getTime() !== now.startedAt?.getTime() || before.completedAt?.getTime() !== now.completedAt?.getTime();

/**
 * Marks the failed attempt `operation`, as the route read it with what stood
 * `beside` it, in one short transaction with no Xero call. `overtaken` names an
 * attempt, or a queued Retry of one, that is still going or has run since;
 * `lost` means the clicked row had moved. Neither wrote anything. Another
 * officer's mark is not a run, so it stops nothing. One waiting for a card
 * payment stops only `made-by-hand`: that wait can last 14 days.
 */
export async function markSupplementaryInvoiceAttempt(
  operation: XeroSyncOperation,
  beside: Awaited<ReturnType<typeof readAttemptsBeside>>,
  mark: Mark,
): Promise<{ outcome: "marked" } | { outcome: "lost" } | { outcome: "overtaken"; beside: ConflictingRetry }> {
  const asRead = new Map([...beside, operation].map((attempt) => [attempt.id, attempt]));
  const { lockSupplementaryInvoiceAnchors } = await import("@/lib/xero-supplementary-invoice-enqueue");
  const markUnderTheKeys = async (tx: Prisma.TransactionClient) => {
    const billedChangeIds = await changesBilledBy(tx, operation);
    // The mark records no payment, so it never needs the booking's key.
    await lockSupplementaryInvoiceAnchors(tx, { bookingId: "", billedChangeIds: await keysOfAttempt(tx, operation, billedChangeIds), mayRecordUnnamedCapture: false });
    if (!(await mark.write(tx))) return { outcome: "lost" as const };

    // LAST: whatever committed before the keys were free, or claimed a queued Retry while the mark was written, is seen here.
    const now = await attemptsBilling(tx, operation, billedChangeIds, mark.says);
    const mayGo = (attempt: Attempt) => isActiveAttempt(attempt) && (mark.says === "made-by-hand" || attempt.status !== "WAITING_PAYMENT");
    const overtaking = now.find(mayGo) ?? now.find((attempt) => ranSince(asRead.get(attempt.id), attempt));
    if (overtaking) throw new MarkOvertakenError(overtaking);
    return { outcome: "marked" as const };
  };
  // `lock(1)` before the changes' keys, which are the last lock wherever they are taken (`INV-LOCK-002`).
  const marked = mark.namesAnInvoice
    ? prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
        return markUnderTheKeys(tx);
      }, LOCK1_HOLDER_TRANSACTION_BUDGET)
    : prisma.$transaction(markUnderTheKeys);
  return marked.catch((error: unknown) => {
    if (error instanceof MarkOvertakenError) return { outcome: "overtaken" as const, beside: error.beside };
    throw error;
  });
}
