/**
 * #5204 (delta review C): a card booking's queued invoice run whose
 * applied-credit allocation only has to wait (an overpayment return on its
 * payment is unfinished) hands itself back to the outbox instead of failing.
 * Before it does, it keeps what it did (the invoice, the payment Xero
 * recorded, the email outcome) on its own RUNNING row, and the replay that
 * follows completes with that outcome rather than "skipped".
 */
import { prisma } from "@/lib/prisma";
import logger from "@/lib/logger";
import { sanitizeForJson } from "@/lib/xero-sync";
import { asRecord } from "@/lib/xero-json";
import { isXeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { ownRunningClaim, type XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";

/** Marks a row's response as the outcome of a run that raised the invoice, then handed itself back to wait. */
const WAITING_OUTCOME_KEY = "allocationWaiting";

/**
 * #5204 review C: before a queued run hands itself back to the outbox because
 * its card allocation must wait, keep what it did (the invoice, the payment
 * Xero recorded, the email outcome) on its own RUNNING row. Only this claim's
 * row is written. A failed write is logged and the wait goes ahead: the
 * replay then completes as before, and the capture receipt was recorded.
 */
async function keepWaitingInvoiceOutcome(claim: XeroOperationClaim, outcome: Record<string, unknown>): Promise<void> {
  try {
    await prisma.xeroSyncOperation.updateMany({
      where: { id: claim.id, ...ownRunningClaim(claim) },
      data: { responsePayload: sanitizeForJson({ ...outcome, [WAITING_OUTCOME_KEY]: true }) },
    });
  } catch (error) {
    logger.error({ err: error, syncOperationId: claim.id }, "Could not keep a waiting invoice run's outcome");
  }
}

/** The outcome {@link keepWaitingInvoiceOutcome} kept, without its marker, or null. */
export async function readWaitingInvoiceOutcome(syncOperationId: string): Promise<Record<string, unknown> | null> {
  try {
    const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: syncOperationId }, select: { responsePayload: true } });
    const stored = asRecord(operation?.responsePayload);
    if (stored?.[WAITING_OUTCOME_KEY] !== true) return null;
    const outcome = { ...stored };
    delete outcome[WAITING_OUTCOME_KEY];
    return outcome;
  } catch (error) {
    logger.error({ err: error, syncOperationId }, "Could not read a waiting invoice run's outcome");
    return null;
  }
}

/**
 * Whether the run hands itself back: only a wait (a busy error), and only when
 * the caller allows it (the outbox, whose catch re-queues it, and nothing else
 * in the run needs an officer). Keeps the outcome first when it does.
 */
export async function handBackWaitingInvoiceRun(
  error: unknown,
  claim: XeroOperationClaim,
  outcome: Record<string, unknown>,
  allowed: boolean,
): Promise<boolean> {
  if (!allowed || !isXeroAppliedCreditOperationBusyError(error)) return false;
  await keepWaitingInvoiceOutcome(claim, outcome);
  return true;
}
