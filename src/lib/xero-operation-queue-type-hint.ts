import {
  XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
  XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE,
  readQueueType,
} from "@/lib/xero-operation-outbox-payload";

/**
 * WHAT A CHANGE'S CREDIT NOTE IS CALLED IN ITS KEY (`INV-SSOT-001`).
 *
 * #1427: which outbox queue type did an operation belong to? The immutable
 * column first (#1347), then the payload's own name - but the pre-column
 * EXECUTED ledger has neither: executors overwrite requestPayload at
 * dispatch, and the #1347 backfill copied the column from those
 * already-overwritten payloads. An officer's Retry of an account-credit note
 * ran on a row with neither until ALP-1270. For those rows the correlation/
 * idempotency key is decisive: it carries a kind segment and no executor ever
 * rewrites it.
 *
 * An account-credit note has two: the enqueue's, and the one its create and so a
 * Retry's own row uses. They name one document. The first listed is the one it
 * was queued under.
 */
const OPERATION_KEY_SEGMENT_QUEUE_TYPES: Record<string, string> = {
  "mod-credit-note": XERO_OUTBOX_MODIFICATION_CREDIT_NOTE_TYPE,
  "mod-account-credit-note": XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
  "mod-unapplied-credit-note": XERO_OUTBOX_MODIFICATION_ACCOUNT_CREDIT_NOTE_TYPE,
};

/** The queue type of the note a key's segment names, or null where it names none. */
const segmentQueueType = (segment: string): string | null =>
  Object.hasOwn(OPERATION_KEY_SEGMENT_QUEUE_TYPES, segment) ? OPERATION_KEY_SEGMENT_QUEUE_TYPES[segment]! : null;

/** Null only for rows whose column, payload and key all name no kind (REQUEUE/backfill/inbound rows, or the pre-outbox era). */
export function getOperationQueueTypeHint(operation: {
  queueType: string | null;
  requestPayload: unknown;
  correlationKey: string | null;
  idempotencyKey?: string | null;
}): string | null {
  if (operation.queueType) return operation.queueType;
  const payloadQueueType = readQueueType(operation.requestPayload);
  if (payloadQueueType) return payloadQueueType;
  for (const key of [operation.correlationKey, operation.idempotencyKey]) {
    for (const segment of key?.split(":") ?? []) {
      const queueType = segmentQueueType(segment);
      if (queueType) return queueType;
    }
  }
  return null;
}

/**
 * ALP-1270: every key the document `key` names can have been sent under, the one
 * it was queued under first. Only the kind's name differs: the change, a review
 * task's share of it (`review-task:<id>`) and the amount stay part of the key.
 */
export function documentKeys(key: string): string[] {
  const segments = key.split(":");
  const at = segments.findIndex((segment) => segmentQueueType(segment) !== null);
  if (at === -1) return [key];
  const queueType = segmentQueueType(segments[at]!);
  return Object.keys(OPERATION_KEY_SEGMENT_QUEUE_TYPES)
    .filter((name) => segmentQueueType(name) === queueType)
    .map((name) => [...segments.slice(0, at), name, ...segments.slice(at + 1)].join(":"));
}

/** The one key that stands for the document, whichever of its names the row carries. */
export const documentKey = (key: string): string => documentKeys(key)[0]!;
