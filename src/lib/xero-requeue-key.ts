import { buildXeroIdempotencyKey } from "@/lib/xero-sync";

// The requeue correlation key is `${REQUEUE_CORRELATION_KEY_PREFIX}${originalOperationId}`.
// Operation IDs are cuids, so the key stays well under the idempotency-key
// length cap and is never hashed. A round-trip test guards against drift.
const REQUEUE_CORRELATION_KEY_PREFIX = "xero-operation:requeue:";

export function buildXeroOperationRequeueCorrelationKey(operationId: string) {
  return buildXeroIdempotencyKey("xero-operation", "requeue", operationId);
}

/**
 * Recover the original operation id a requeue points at from its correlation
 * key. The correlation key is stored verbatim (it is never run through the
 * secrets/PII redactor), so it remains the authoritative source even when the
 * requestPayload copy of `originalOperationId` has been redacted.
 */
export function parseXeroOperationRequeueOriginalId(
  correlationKey: string | null | undefined
): string | null {
  if (!correlationKey || !correlationKey.startsWith(REQUEUE_CORRELATION_KEY_PREFIX)) {
    return null;
  }

  const originalOperationId = correlationKey.slice(REQUEUE_CORRELATION_KEY_PREFIX.length);
  return originalOperationId.trim() ? originalOperationId : null;
}
