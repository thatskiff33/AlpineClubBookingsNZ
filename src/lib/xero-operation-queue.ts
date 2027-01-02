import type { XeroSyncOperation } from "@prisma/client";
import logger from "@/lib/logger";
import { ownRunningClaim } from "@/lib/xero-operation-outcome-guard";
import { prisma } from "@/lib/prisma";
import { claimXeroSyncOperationToRunning } from "@/lib/xero-operation-claim";
import { asRecord } from "@/lib/xero-json";
import {
  completeXeroSyncOperation,
  failXeroSyncOperation,
  startXeroSyncOperation,
} from "@/lib/xero-sync";
import {
  getXeroOperationRetryMeta,
  refuseRetryIfResolvedInXero,
  refuseRetryWhileXeroModuleOff,
  retryAbandonedItsClaim,
  retryXeroSyncOperation,
  XeroOperationNotReplayableError,
  XeroOperationUnrecordedReversalError,
  XeroOperationResolvedInXeroError,
  XeroOperationRetryError,
} from "@/lib/xero-operation-retry";
import { CardRefundNoteHeldError } from "@/lib/card-refund-void-hold";
import { heldCardNoteRetryRefusal } from "@/lib/card-refund-void-retry";
import type { ClubFormat } from "@/lib/club-format";
import { STALE_RUNNING_XERO_OPERATION_MINUTES } from "@/lib/xero-stale-operations";
import { supplementaryInvoiceRetryRefusal } from "@/lib/xero-supplementary-invoice-retry-source";
import { SupplementaryInvoiceSendStoppedError } from "@/lib/xero-supplementary-invoice-send-gate";
import { readXeroSendState, type XeroSendState } from "@/lib/xero-invoicing-guard";
import { isXeroModuleOffRefusal } from "@/lib/xero-invoicing-off";
import { xeroSyncErrorText } from "@/lib/xero-sync-error-text";
import { XeroRefundCreditNoteCoverMovedError, XeroRefundCreditNoteInFlightError } from "@/lib/xero-applied-credit-operation-serialization";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { isRetryOfVoidedRefundRequestNote, VOIDED_REQUEST_NOTE_RETRY_REASON } from "@/lib/xero-refund-note-status";
import { RefundNoteNotRecordedError, refundNoteRecordedElsewhere } from "@/lib/xero-refund-note-record";
import { scanSpacesRefundNotesAwaitingResolve, unrecordedRefundNoteRetryRefusal } from "@/lib/xero-refund-note-in-flight";
import { buildXeroOperationRequeueCorrelationKey, parseXeroOperationRequeueOriginalId } from "@/lib/xero-requeue-key";
import { unansweredCreateRetryRefusal } from "@/lib/xero-unanswered-write";

// ALP-1198: re-exported so existing importers keep one name; a leaf module holds the key.
export { buildXeroOperationRequeueCorrelationKey, parseXeroOperationRequeueOriginalId };

const REDACTED_SECRET = "[REDACTED]";

interface QueuedRetryPayload {
  originalOperationId?: string;
  originalOperationType?: string;
  originalStatus?: string;
}

function readQueuedRetryPayload(value: unknown): QueuedRetryPayload | null {
  const payload = asRecord(value);
  if (!payload) {
    return null;
  }

  return {
    originalOperationId:
      typeof payload.originalOperationId === "string" ? payload.originalOperationId : undefined,
    originalOperationType:
      typeof payload.originalOperationType === "string" ? payload.originalOperationType : undefined,
    originalStatus: typeof payload.originalStatus === "string" ? payload.originalStatus : undefined,
  };
}

async function claimQueuedRetryOperation(operationId: string) {
  // Delegates to the shared claim-to-RUNNING single-flight (#1272). The guard
  // is the REQUEUE predicate; combined with the helper's `status: "PENDING"`
  // precondition the resulting WHERE is identical to the pre-consolidation
  // inline claim.
  return claimXeroSyncOperationToRunning(operationId, {
    operationType: XERO_REQUEUE_OPERATION_TYPE,
  });
}

export async function enqueueXeroSyncOperationRetry(
  operationId: string,
  options?: {
    createdByMemberId?: string;
    /** ALP-1198: nobody has looked in Xero for this one row (Retry all). */
    unattended?: boolean;
  }
) {
  const operation = await prisma.xeroSyncOperation.findUnique({
    where: { id: operationId },
  });

  if (!operation) {
    throw new XeroOperationRetryError("Xero operation not found.", 404);
  }
  await refuseRetryWhileXeroModuleOff(); // #5655 (`INV-INT-059`)

  // #3635 (`INV-INT-025`): an operation an officer resolved in Xero is done,
  // so the retry and requeue routes answer 409 rather than queue it.
  refuseRetryIfResolvedInXero(operation);
  const retryMeta = getXeroOperationRetryMeta(operation);
  if (!retryMeta.supported) {
    throw new XeroOperationRetryError(
      retryMeta.reason ?? "This Xero operation cannot be queued for retry."
    );
  }
  // #4214 (owner decision): a voided refund request note is the officer's to re-raise.
  if (await isRetryOfVoidedRefundRequestNote(operation, prisma)) {
    throw new XeroOperationRetryError(VOIDED_REQUEST_NOTE_RETRY_REASON, 409);
  }
  // #4688 (`INV-INT-035`): never queued while Xero holds an unrecorded refund note on the payment - Retry all
  // skips it with the reason. A retry queued before the note went unrecorded waits at the create instead.
  const unrecordedRefusal = await unrecordedRefundNoteRetryRefusal(operation);
  if (unrecordedRefusal) throw new XeroOperationRetryError(unrecordedRefusal, 409);
  // #6010 (`INV-ADDPAY-069`): nor while a voided note holds the row's whole refund back.
  const heldRefusal = await heldCardNoteRetryRefusal(operation);
  if (heldRefusal) throw new XeroOperationRetryError(heldRefusal, 409);
  // ALP-1119 (`INV-PAY-183`): nor a supplementary invoice that could bill part of its money, or bill it twice.
  const supplementaryRefusal = await supplementaryInvoiceRetryRefusal(operation);
  if (supplementaryRefusal) throw new XeroOperationRetryError(supplementaryRefusal, 409);
  // ALP-1198 (`INV-INT-058`): nor, unattended, a create Xero never answered; nor a refund note beside such a note.
  const unansweredRefusal = await unansweredCreateRetryRefusal(operation, { unattended: options?.unattended ?? false });
  if (unansweredRefusal) throw new XeroOperationRetryError(unansweredRefusal, 409);

  const correlationKey = buildXeroOperationRequeueCorrelationKey(operationId);
  const existingQueuedRetry = await prisma.xeroSyncOperation.findFirst({
    where: {
      correlationKey,
      operationType: XERO_REQUEUE_OPERATION_TYPE,
      status: {
        in: ["PENDING", "RUNNING"],
      },
    },
    orderBy: {
      createdAt: "desc",
    },
  });

  if (existingQueuedRetry) {
    throw new XeroOperationRetryError(
      "A queued retry is already pending for this Xero operation.",
      409
    );
  }

  const queuedOperation = await startXeroSyncOperation({
    direction: operation.direction,
    entityType: operation.entityType,
    operationType: XERO_REQUEUE_OPERATION_TYPE,
    localModel: operation.localModel ?? undefined,
    localId: operation.localId ?? undefined,
    status: "PENDING",
    correlationKey,
    replayable: false,
    requestPayload: {
      originalOperationId: operation.id,
      originalOperationType: operation.operationType,
      originalStatus: operation.status,
    },
    createdByMemberId:
      options?.createdByMemberId ?? operation.createdByMemberId ?? undefined,
  });

  return {
    queueOperationId: queuedOperation.id,
    message: "Xero operation queued for background retry.",
  };
}

function getQueuedRetryOperationId(
  operation: Pick<XeroSyncOperation, "requestPayload" | "correlationKey">
) {
  // Prefer the correlation key: it is never redacted, unlike the requestPayload
  // copy, whose value can be rewritten to "[REDACTED]" when an operation id
  // contains a phone-like run of digits.
  const fromCorrelationKey = parseXeroOperationRequeueOriginalId(operation.correlationKey);
  if (fromCorrelationKey) {
    return fromCorrelationKey;
  }

  const fromPayload =
    readQueuedRetryPayload(operation.requestPayload)?.originalOperationId ?? null;
  return fromPayload && fromPayload !== REDACTED_SECRET ? fromPayload : null;
}

export interface ProcessQueuedXeroOperationRetriesResult {
  found: number;
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  heldBy?: Exclude<XeroSendState, "ready">; // #5655: the switch that kept rows waiting; set only when one did
}

export async function processQueuedXeroOperationRetries(
  options: { limit?: number } | undefined,
  /** The club's format (#3565), resolved once by the caller — never per queued row. */
  format: ClubFormat,
): Promise<ProcessQueuedXeroOperationRetriesResult> {
  const limit = Math.min(Math.max(options?.limit ?? 10, 1), 50);
  // #5655 (`INV-INT-059`): the outbox's rule. Queued retries stay PENDING.
  const heldBy = await readXeroSendState();
  if (heldBy !== "ready") return { found: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0, heldBy };
  const queuedOperations = await prisma.xeroSyncOperation.findMany({
    where: {
      status: "PENDING",
      operationType: XERO_REQUEUE_OPERATION_TYPE,
      // #4692 review: a retry held by an unrecorded note waits days, not the head of every drain.
      ...scanSpacesRefundNotesAwaitingResolve(new Date()),
    },
    // `createdAt` ties (same millisecond; every row under the frozen test clock)
    // fall to `id`: deterministic, not insertion order (#4663).
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
  });

  const result: ProcessQueuedXeroOperationRetriesResult = {
    found: queuedOperations.length,
    processed: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
  };

  for (const queuedOperation of queuedOperations) {
    const heldNow = await readXeroSendState();
    if (heldNow !== "ready") {
      result.heldBy = heldNow;
      break;
    }
    // #4373: the claim this REQUEUE row's outcomes are written under (`INV-INT-029`).
    const claimed = await claimQueuedRetryOperation(queuedOperation.id);
    if (!claimed) {
      result.skipped += 1;
      continue;
    }

    result.processed += 1;

    const originalOperationId = getQueuedRetryOperationId(queuedOperation);
    if (!originalOperationId) {
      await failXeroSyncOperation(
        claimed,
        new XeroOperationRetryError(
          "Queued retry payload is missing the original operation id."
        )
      );
      result.failed += 1;
      continue;
    }

    try {
      const replayResult = await retryXeroSyncOperation(originalOperationId, format, {
        createdByMemberId: queuedOperation.createdByMemberId ?? undefined,
        requeueOperationId: queuedOperation.id,
      });

      await completeXeroSyncOperation(claimed, {
        status: "SUCCEEDED",
        responsePayload: {
          originalOperationId,
          result: replayResult,
        },
      });

      result.succeeded += 1;
    } catch (error) {
      if (isXeroModuleOffRefusal(error)) {
        // #5655: switched off under this retry. Its next write was refused before
        // it went, and the original is back where it was, so this row waits too.
        await prisma.xeroSyncOperation.updateMany({
          where: { id: queuedOperation.id, ...ownRunningClaim(claimed) },
          data: { status: "PENDING", startedAt: null },
        });
        result.skipped += 1;
        continue;
      }
      if (error instanceof XeroOperationResolvedInXeroError) {
        // #3635 (`INV-INT-025`): a retry queued before an officer resolved the
        // operation in Xero. `retryXeroSyncOperation` re-read the row and
        // refused it, so nothing ran; the queued row is closed as skipped, not
        // failed, because nothing went wrong and nothing is left to do.
        // Recorded as what this retry SAW (review N6): the mark it read may
        // have been withdrawn afterwards, because this very retry was running
        // when the resolve checked - in which case the operation is unresolved
        // and nothing ran.
        await completeXeroSyncOperation(claimed, {
          status: "CANCELLED",
          responsePayload: {
            originalOperationId,
            skipped: "resolved-in-xero",
            reason: error.message,
            note: "Nothing ran. The operation read as resolved in Xero when this retry started; if that mark was then withdrawn because this retry was running, the operation is unresolved and can be retried or resolved again.",
          },
        });
        result.skipped += 1;
        continue;
      }
      if (error instanceof XeroOperationNotReplayableError) {
        // #4256: an officer marked the operation not replayable (before this
        // retry read it, or before its claim). Nothing ran and there is
        // nothing to requeue, so the queued row is skipped, not failed.
        await completeXeroSyncOperation(claimed, {
          status: "CANCELLED",
          responsePayload: {
            originalOperationId,
            skipped: "not-replayable",
            reason: error.message,
            note: "Nothing ran. The operation is marked not replayable, so there is nothing to requeue.",
          },
        });
        result.skipped += 1;
        continue;
      }
      if (error instanceof XeroOperationUnrecordedReversalError) {
        // ALP-1102 (`INV-INT-055`): the operation was found to have made an
        // invoice nobody has recorded after this retry was queued. Nothing ran,
        // and a requeue would be refused too, so it is skipped.
        await completeXeroSyncOperation(claimed, {
          status: "CANCELLED",
          responsePayload: {
            originalOperationId,
            skipped: "unrecorded-reversal-invoice",
            reason: error.message,
            note: "Nothing ran, and no invoice was made.",
          },
        });
        result.skipped += 1;
        continue;
      }
      if (error instanceof CardRefundNoteHeldError) {
        // #6010: the refund's note was voided after this retry was queued.
        // Nothing ran and trying again raises nothing, so it is skipped.
        await completeXeroSyncOperation(claimed, {
          status: "CANCELLED",
          responsePayload: {
            originalOperationId,
            skipped: "held-after-void",
            reason: error.message,
            note: "Nothing ran, and no credit note was made.",
          },
        });
        result.skipped += 1;
        continue;
      }
      if (error instanceof RefundNoteNotRecordedError) {
        // #4656 (`INV-INT-029`): the retry ran and Xero answered with a refund
        // note this run did not record. Never a success, and the row it ran on
        // is left as the record left it. A record that could not get its locks
        // fails this row naming the note, with no advice to requeue (a retry
        // could make a second note; the note is already audited and alerted).
        // Otherwise the operation was resolved by hand meanwhile - recording
        // another note (alerted) or this very note (nothing to do) - or another
        // run records it: this row closes CANCELLED, saying the retry ran.
        await (error.outcome === "record-wait-lost"
          ? failXeroSyncOperation(claimed, error, undefined, {
              lastErrorMessage: `Retry of Xero operation ${originalOperationId} ran, but did not finish: ${error.message}`,
            })
          : completeXeroSyncOperation(claimed, { status: "CANCELLED", responsePayload: requeueRanNotRecordedPayload(originalOperationId, error) }));
        if (error.outcome === "record-wait-lost") result.failed += 1;
        else result.skipped += 1;
        continue;
      }
      if (error instanceof XeroRefundCreditNoteInFlightError || error instanceof XeroRefundCreditNoteCoverMovedError) {
        // #3880: another refund note on this payment is mid-raise, or (#6010) its cover moved while this one was sized. Nothing ran,
        // so this retry waits its turn in PENDING, reason kept, as the outbox does;
        // a wait on an unrecorded note names itself, so the scan spaces it (#4692 review).
        await prisma.xeroSyncOperation.updateMany({
          where: { id: queuedOperation.id, ...ownRunningClaim(claimed) },
          data: { status: "PENDING", startedAt: null, lastErrorCode: error.waitCode, lastErrorMessage: error.message },
        });
        result.skipped += 1;
        continue;
      }
      logger.error(
        {
          err: error,
          queueOperationId: queuedOperation.id,
          originalOperationId,
        },
        "Failed queued Xero operation retry"
      );
      await failXeroSyncOperation(claimed, error, undefined, {
        lastErrorMessage: await describeQueuedRetryFailure(originalOperationId, error),
      });
      result.failed += 1;
    }
  }

  return result;
}

/**
 * #4656: a CANCELLED REQUEUE row whose retry ran and got an answer from Xero
 * that the run did not record - never `skipped: "resolved-in-xero"`, which says
 * nothing ran. Names the note as what it is: the resolve's own
 * (`resolvedWithCreditNoteId`), another run's (`recordedCreditNoteId`), or one
 * nothing records (`unrecordedCreditNoteId`).
 */
function requeueRanNotRecordedPayload(originalOperationId: string, error: RefundNoteNotRecordedError) {
  const { operationId, creditNoteId, creditNoteNumber } = error.note;
  const noteKey =
    error.outcome === "resolved-with-this-note" ? "resolvedWithCreditNoteId"
    : error.outcome === "recorded-by-another-claim" ? "recordedCreditNoteId"
    : "unrecordedCreditNoteId";
  return {
    originalOperationId,
    retriedOperationId: operationId,
    skipped: "resolved-in-xero-after-run",
    outcome: error.outcome,
    [noteKey]: creditNoteId,
    creditNoteNumber,
    reason: error.message,
    note: refundNoteRecordedElsewhere(error.outcome)
      ? "The retry ran and Xero answered with the note this operation already records. Nothing to do."
      : "The retry ran and Xero made this note after the operation was resolved by hand recording another note; it is not recorded. Check it in Xero (an alert was sent).",
  };
}

/**
 * #3462: what the REQUEUE row's failure says. The REQUEUE row is never
 * replayable itself (replaying a replay compounds the state), so its message
 * has to send the operator to the row that IS: it names the original
 * operation and reads that row's status AFTER the attempt, so it says where
 * the original actually stands rather than where it should.
 */
async function describeQueuedRetryFailure(
  originalOperationId: string,
  error: unknown,
): Promise<string> {
  const cause = xeroSyncErrorText(error).replace(/\.\s*$/, "");
  const original = await prisma.xeroSyncOperation
    .findUnique({
      where: { id: originalOperationId },
      select: { status: true, entityType: true, operationType: true },
    })
    .catch(() => null);
  const head = `Retry of Xero operation ${originalOperationId}${
    original ? ` (${original.entityType} ${original.operationType})` : ""
  } failed: ${cause}.`;
  if (!original) {
    return `${head} The original operation could not be read; find it in the operations list before requeueing.`;
  }
  if (original.status === "FAILED") {
    // ALP-1125: a refused retry, or a send stopped at the last moment, already says what to do next,
    // which is often not to requeue it.
    if ((error instanceof XeroOperationRetryError && error.status === 409) || error instanceof SupplementaryInvoiceSendStoppedError) {
      return `${head} The original operation is still FAILED.`;
    }
    // "Back to FAILED" only when this retry claimed the original and its
    // abandon really returned it; otherwise the original never moved.
    return retryAbandonedItsClaim(error)
      ? `${head} The original operation is back to FAILED — fix the cause and requeue it again.`
      : `${head} The original operation is FAILED; fix the cause, then requeue it.`;
  }
  if (original.status === "PARTIAL") {
    return `${head} The original operation is still PARTIAL — fix the cause and requeue it again.`;
  }
  if (original.status === "RUNNING") {
    return `${head} The original operation is still RUNNING; if it stays RUNNING past ${STALE_RUNNING_XERO_OPERATION_MINUTES} minutes, use Mark failed on it, fix the cause and requeue it again.`;
  }
  return `${head} The original operation is now ${original.status}.`;
}
