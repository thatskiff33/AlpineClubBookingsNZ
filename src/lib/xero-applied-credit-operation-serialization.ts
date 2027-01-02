import { XERO_RERUNNABLE_OPERATION_STATUSES } from "./xero-active-operation-statuses";
import { Prisma } from "@prisma/client";
import {
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
} from "./xero-operation-outbox-payload";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import { asRecord, readString } from "./xero-json";
import {
  ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE,
  GROUP_INVOICE_AWAITING_EARLIER_ATTEMPT_CODE,
  GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED_CODE,
  XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE,
} from "./xero-operation-error-codes";

/**
 * #3635 (orchestrator decision 1, `INV-INT-025`): an applied-credit allocation,
 * deallocation or (#5204) overpayment return cannot be marked resolved in Xero. Fixing Xero by hand does
 * not bring the local credit-slice ledger back in line, and an unconverged
 * deallocation deliberately fences the booking's cancel, the hold-expiry cron
 * and credit writes (below) - a resolved one would fence them for good. These
 * rows stay retry-only. Read from the queue-type column, or the payload for a
 * row written before the column.
 */
export function isAppliedCreditLedgerOperation(operation: {
  queueType: string | null;
  requestPayload: unknown;
}): boolean {
  return readAppliedCreditLedgerQueueType(operation) !== null;
}

/**
 * The queue types that change one booking invoice's applied-credit allocations
 * (#3635 N9; #5204 adds the cash return). One list (`INV-SSOT`): the reader
 * below, and each worker's wait for another one running on the same payment.
 */
export const XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES = [
  XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
  XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
] as const;

type AppliedCreditLedgerQueueType = (typeof XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES)[number];

/** Which of the applied-credit ledger types a row is, or null. */
export function readAppliedCreditLedgerQueueType(operation: {
  queueType: string | null;
  requestPayload: unknown;
}): AppliedCreditLedgerQueueType | null {
  const queueType =
    operation.queueType ?? readString(asRecord(operation.requestPayload)?.queueType);
  return XERO_APPLIED_CREDIT_LEDGER_QUEUE_TYPES.find((type) => type === queueType) ?? null;
}

/**
 * The Xero operation each applied-credit ledger type records, and what an
 * officer's retry of it says (#1620; #5204 adds the overpayment return, retried
 * once finance has resolved Xero's refusal).
 */
const APPLIED_CREDIT_LEDGER_RETRY = {
  [XERO_OUTBOX_APPLIED_CREDIT_ALLOCATION_TYPE]: {
    operationType: "ALLOCATE",
    message: "Queued applied-credit allocation retry.",
  },
  [XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE]: {
    operationType: "UPDATE",
    message: "Queued applied-credit deallocation retry.",
  },
  [XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE]: {
    operationType: "DELETE",
    message: "Queued overpayment return retry.",
  },
} as const satisfies Record<AppliedCreditLedgerQueueType, { operationType: string; message: string }>;

/** The ledger type an officer's retry requeues through the outbox, or null when the row is not one. */
export function appliedCreditRequeueType(operation: {
  entityType: string;
  localModel: string | null;
  operationType: string;
  queueType?: string | null;
  requestPayload: unknown;
}): AppliedCreditLedgerQueueType | null {
  if (operation.entityType !== "ALLOCATION" || operation.localModel !== "Payment") return null;
  const queueType = readAppliedCreditLedgerQueueType({
    queueType: operation.queueType ?? null,
    requestPayload: operation.requestPayload,
  });
  return queueType && APPLIED_CREDIT_LEDGER_RETRY[queueType].operationType === operation.operationType
    ? queueType
    : null;
}

export function appliedCreditRetryMessage(queueType: AppliedCreditLedgerQueueType): string {
  return APPLIED_CREDIT_LEDGER_RETRY[queueType].message;
}

/**
 * A claimed applied-credit worker found another claimed operation for the same
 * Payment. The outbox treats this as transient contention and returns this
 * operation to PENDING instead of creating a durable FAILED dead-end.
 */
export class XeroAppliedCreditOperationBusyError extends Error {
  /**
   * #3791: the fencing deallocation's status, where a fence raised this. A
   * PENDING or RUNNING one converges by itself; FAILED or PARTIAL waits for an
   * operator to retry the Xero operation, and a caller telling a person what to
   * do next has to be able to tell the two apart.
   */
  readonly fenceStatus: string | null;
  /**
   * #3954 round 8: the `lastErrorCode` the outbox records as it returns the
   * row to PENDING, where the wait is one its scan should space out
   * (`BILLED_OFFSET_AWAITING_OWN_NOTE_CODE`, the waiting receipt's, and
   * `XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE`); null for every other wait.
   */
  readonly waitCode: string | null;

  constructor(message: string, fenceStatus: string | null = null, waitCode: string | null = null) {
    super(message);
    this.name = "XeroAppliedCreditOperationBusyError";
    this.fenceStatus = fenceStatus;
    this.waitCode = waitCode;
  }
}

/** #3791: a fence only an operator's retry of the Xero operation clears. */
export function needsOperatorXeroRetry(error: XeroAppliedCreditOperationBusyError): boolean {
  return error.fenceStatus === "FAILED" || error.fenceStatus === "PARTIAL";
}

/**
 * A deallocation worker read a provider allocation state that is inconsistent
 * with the durable checkpoints only in a way explainable by Xero's eventual
 * (non read-after-write) consistency — e.g. a just-deleted allocation still
 * listed, or a just-created recreate not yet listed. This is transient and
 * self-heals once Xero converges, so it is a subclass of the busy error: the
 * outbox catch returns the row to PENDING for a bounded, backed-off retry
 * instead of stranding it FAILED (which would defer cancellation/IB-expiry
 * behind the unconverged fence). A mismatch NOT explainable by eventual
 * consistency stays a genuine, fail-closed terminal error.
 */
export class XeroAppliedCreditDeallocationEventualConsistencyError extends XeroAppliedCreditOperationBusyError {
  constructor(message: string) {
    super(message);
    this.name = "XeroAppliedCreditDeallocationEventualConsistencyError";
  }
}

/**
 * #4919: a group settlement's combined invoice is raised, but its email fence
 * committed with the email owed. The outbox returns the row to PENDING under
 * the deferred code, marker kept, rather than failing it. It lives beside its
 * base rather than in the widely imported group outbox module, so importing
 * that module never subclasses at load time.
 */
export class GroupSettlementInvoiceEmailDeferredError extends XeroAppliedCreditOperationBusyError {
  constructor(settlementId: string, invoiceId: string) {
    super(
      `The combined invoice ${invoiceId} for group settlement ${settlementId} is raised but its email was not sent; the outbox asks Xero again shortly`,
      null,
      GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED_CODE,
    );
    this.name = "GroupSettlementInvoiceEmailDeferredError";
  }
}

/**
 * ALP-1198 (`INV-INT-058`): an earlier invoice of this group settlement is being
 * sent, or Xero never answered for it. The settlement points at neither, so
 * nothing would void it once this one is raised. The outbox returns the row to
 * PENDING until the earlier one is recorded or an officer settles it.
 */
export class GroupInvoiceEarlierAttemptError extends XeroAppliedCreditOperationBusyError {
  constructor(settlementId: string | null, earlierOperationId: string, earlier: "sending" | "unanswered") {
    super(
      earlier === "sending"
        ? `Group invoice operation ${earlierOperationId}, an earlier invoice for group settlement ${settlementId}, is still being sent; this invoice waits for it to finish`
        : `Xero did not answer group invoice operation ${earlierOperationId}, an earlier invoice for group settlement ${settlementId}, so that invoice may already be in Xero; this invoice waits until an officer checks Xero, voids the earlier invoice if it is there, then retries ${earlierOperationId}`,
      null,
      GROUP_INVOICE_AWAITING_EARLIER_ATTEMPT_CODE,
    );
    this.name = "GroupInvoiceEarlierAttemptError";
  }
}

/**
 * #3880 (`INV-PAY-111`): another refund credit note on this payment is being
 * sized, raised or recorded right now. A subclass of the applied-credit busy
 * error so the outbox treats it the same way: the row goes back to PENDING,
 * reason kept, and the next scan raises it once the other has recorded.
 */
export class XeroRefundCreditNoteInFlightError extends XeroAppliedCreditOperationBusyError {
  constructor(paymentId: string, inFlightOperationId: string, waitCode: string | null = null) {
    super(
      `Refund credit note operation ${inFlightOperationId} on payment ${paymentId} is still running; this note waits for it to record before sizing`,
      null,
      waitCode,
    );
    this.name = "XeroRefundCreditNoteInFlightError";
  }
}

/**
 * #4688 (`INV-INT-035`): Xero holds a refund note on this payment that the
 * app never recorded (its create's record lost its wait), so any note sized
 * now would leave it out. A subclass of the in-flight error, so the outbox and
 * the retry queue hold the row in PENDING the same way, until an officer
 * resolves the unrecorded note's operation by hand.
 */
export class XeroRefundCreditNoteUnrecordedError extends XeroRefundCreditNoteInFlightError {
  constructor(paymentId: string, unrecordedOperationId: string) {
    // #4692 review: a wait the scans space out, since it can last days.
    super(paymentId, unrecordedOperationId, XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE);
    this.message = `Xero made a refund credit note on payment ${paymentId} that operation ${unrecordedOperationId} could not record; this note waits until an officer resolves ${unrecordedOperationId} by hand with that note's number`;
    this.name = "XeroRefundCreditNoteUnrecordedError";
  }
}

export class LateCaptureReceiptAwaitedError extends XeroRefundCreditNoteInFlightError {
  constructor(paymentId: string, intent: string) {
    super(paymentId, intent, XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE);
    this.message = `The receipt of late capture ${intent} has not reached Xero yet, so its refund credit note waits for it`;
    this.name = "LateCaptureReceiptAwaitedError";
  }
}

/**
 * ALP-1198 (`INV-INT-058`): Xero never answered for a refund note on this
 * payment, so it may be there, and any note sized now could cover the same
 * cash. Held in PENDING as above, until that note's operation is settled.
 */
export class XeroRefundCreditNoteUnansweredError extends XeroRefundCreditNoteInFlightError {
  constructor(paymentId: string, unansweredOperationId: string) {
    super(paymentId, unansweredOperationId, XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE);
    this.message = `Xero did not answer refund credit note operation ${unansweredOperationId} on payment ${paymentId}, so that note may already be in Xero; this note waits until an officer checks Xero, then retries or resolves ${unansweredOperationId}`;
    this.name = "XeroRefundCreditNoteUnansweredError";
  }
}

/**
 * ALP-1198 (`INV-INT-058`): Xero never answered for the credit note this
 * booking's credit allocation makes, so it may be there and a second is not
 * made. The allocation waits in PENDING until an officer settles that note.
 */
export class XeroRemainderNoteUnansweredError extends XeroAppliedCreditOperationBusyError {
  constructor(paymentId: string, unansweredOperationId: string) {
    super(
      `Xero did not answer credit note operation ${unansweredOperationId} for the credit applied to payment ${paymentId}, so that credit note may already be in Xero; this allocation waits until an officer checks Xero, then resolves ${unansweredOperationId} with the credit note's number, or retries it if the note is not there`,
      null,
      ADMIN_GRANT_NOTE_AWAITING_RETRY_CODE,
    );
    this.name = "XeroRemainderNoteUnansweredError";
  }
}

/**
 * #6010 (`INV-ADDPAY-069`): another note was recorded on this payment, or an
 * officer answered about a voided one, while this note was being sized. Nothing
 * was raised. The row goes back to PENDING, and the next scan sizes it afresh.
 */
export class XeroRefundCreditNoteCoverMovedError extends XeroAppliedCreditOperationBusyError {
  constructor(paymentId: string) {
    super(`The notes covering payment ${paymentId} changed while its credit note was sized; the note waits for the next run`);
    this.name = "XeroRefundCreditNoteCoverMovedError";
  }
}

export function isXeroAppliedCreditOperationBusyError(
  error: unknown
): error is XeroAppliedCreditOperationBusyError {
  return error instanceof XeroAppliedCreditOperationBusyError;
}

/**
 * A cancel/expiry transition must not freeze its Xero clearing amount while a
 * queued deallocation still represents a newer local applied-credit target.
 * FAILED/PARTIAL remain blocking because provider and local slice state may
 * have diverged; an operator must retry the operation to COMPLETE it first.
 */
export async function findUnconvergedAppliedCreditDeallocation(
  paymentId: string,
  db: Prisma.TransactionClient,
): Promise<{ id: string; status: string } | null> {
  return db.xeroSyncOperation.findFirst({
    where: {
      localModel: "Payment",
      localId: paymentId,
      queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
      status: {
        in: [...XERO_RERUNNABLE_OPERATION_STATUSES],
      },
    },
    select: { id: true, status: true },
  });
}

/**
 * #5204 (`INV-PAY-167`): the oldest overpayment return on this payment that has
 * not succeeded. PENDING or RUNNING converges by itself; FAILED or PARTIAL
 * (Xero refused, e.g. a locked period) waits for finance and an operator's
 * retry. Every clearing note on the payment's booking waits while one exists:
 * the return removes cents from the invoice that the note is sized to close.
 */
export async function findUnfinishedCashCreditReturn(
  paymentId: string,
  db: Pick<Prisma.TransactionClient, "xeroSyncOperation">,
): Promise<{ id: string; status: string; lastErrorMessage: string | null } | null> {
  return db.xeroSyncOperation.findFirst({
    where: {
      localModel: "Payment",
      localId: paymentId,
      queueType: XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE,
      status: { in: [...XERO_RERUNNABLE_OPERATION_STATUSES] },
    },
    select: { id: true, status: true, lastErrorMessage: true },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Provider work is deliberately outside the member-ledger transaction. Once a
 * deallocation is RUNNING, or has failed after possibly changing Xero, local
 * writers must stop until that operation converges. Call this only while the
 * caller holds the member-credit ledger lock; that makes the worker's snapshot
 * and every competing mutation strictly ordered.
 *
 * A fresh PENDING row fences ordinary ledger writers because it represents a
 * clamp target that inbound provider truth must not undo. The allocation and
 * deallocation workers may explicitly allow an uncheckpointed PENDING row to
 * preserve queue ordering; checkpointed retries always remain fences.
 */
export async function findAppliedCreditDeallocationFence(
  paymentId: string,
  db: Prisma.TransactionClient,
  options?: {
    excludeOperationId?: string;
    allowUncheckpointedPending?: boolean;
  },
): Promise<{ id: string; status: string } | null> {
  const candidates = await db.xeroSyncOperation.findMany({
    where: {
      ...(options?.excludeOperationId
        ? { id: { not: options.excludeOperationId } }
        : {}),
      localModel: "Payment",
      localId: paymentId,
      queueType: XERO_OUTBOX_APPLIED_CREDIT_DEALLOCATION_TYPE,
      status: {
        in: [...XERO_RERUNNABLE_OPERATION_STATUSES],
      },
    },
    select: { id: true, status: true, requestPayload: true },
    orderBy: { createdAt: "asc" },
  });
  const fence = candidates.find((candidate) => {
    if (candidate.status !== "PENDING") return true;
    const payload =
      candidate.requestPayload &&
      typeof candidate.requestPayload === "object" &&
      !Array.isArray(candidate.requestPayload)
        ? (candidate.requestPayload as Record<string, unknown>)
        : null;
    const hasDurableProviderEvidence = Boolean(
      payload?.ledgerSnapshot || payload?.checkpoint || payload?.history,
    );
    return !options?.allowUncheckpointedPending || hasDurableProviderEvidence;
  });
  return fence ? { id: fence.id, status: fence.status } : null;
}

export async function assertNoAppliedCreditDeallocationFence(
  paymentId: string,
  db: Prisma.TransactionClient,
  options?: {
    excludeOperationId?: string;
    allowUncheckpointedPending?: boolean;
  },
): Promise<void> {
  const fence = await findAppliedCreditDeallocationFence(paymentId, db, options);
  if (fence) {
    throw new XeroAppliedCreditOperationBusyError(
      `Applied-credit deallocation ${fence.id} is ${fence.status} for payment ${paymentId}; converge it before changing applied credit`,
      fence.status,
    );
  }
}
