/**
 * The entrance-fee context a joining fee invoice row was queued with: from its
 * queued outbox payload (`buildPrecomputedEntranceFeeContext`, moved here
 * verbatim from `xero-operation-outbox.ts` so that module stays within its size
 * ceiling, #5005), or, for an officer's Retry, from the row itself
 * (`entranceFeeContextForRetry`, #5419). Pure: each reads the row or payload it
 * is given and touches nothing else.
 */
import { EntranceFeeCategory, type XeroSyncOperation } from "@prisma/client";
import { buildEntranceFeeInvoiceIdempotencyKey, type EntranceFeeContext } from "@/lib/xero-mappings";
import {
  readQueuedOutboxPayload,
  XERO_OUTBOX_ENTRANCE_FEE_TYPE,
  type QueuedOutboxPayload,
} from "@/lib/xero-operation-outbox-payload";
import { asArray, asRecord, readString } from "@/lib/xero-json";
import { providerAmountToCents } from "@/lib/money-provider-amount";

export function buildPrecomputedEntranceFeeContext(
  payload: QueuedOutboxPayload
): EntranceFeeContext | null {
  if (
    payload.queueType !== XERO_OUTBOX_ENTRANCE_FEE_TYPE ||
    !payload.category ||
    payload.feeAmountCents === null ||
    payload.feeAmountCents === undefined
  ) {
    return null;
  }

  const entranceFeeContext: EntranceFeeContext = {
    category: payload.category,
    feeMapping: {
      itemCode: payload.itemCode ?? null,
      amountCents: payload.feeAmountCents,
    },
  };
  if (payload.description) {
    entranceFeeContext.description = payload.description;
  }

  return entranceFeeContext;
}

/**
 * #5419: the fee a joining fee invoice row bills, read from the row and never
 * from the club's current settings, so an officer's Retry sends the amount and
 * narration the row was queued with. `null` when the row does not say.
 *
 * 1. Its queued request, while it still holds one.
 * 2. Otherwise the execution request the handler saved over it
 *    (`createXeroEntranceFeeInvoice` records its invoice before calling Xero):
 *    its one `quantity: 1` line gives the amount, item code and narration. The
 *    category is the one whose correlation key, built with that amount, is the
 *    row's own (`buildEntranceFeeInvoiceIdempotencyKey`); the key was written
 *    at enqueue and never changes, so a line that does not reproduce it is not
 *    trusted. A line with no item code always carries its narration, so
 *    sending it back as the description rebuilds the same line.
 */
export function entranceFeeContextForRetry(
  operation: Pick<XeroSyncOperation, "localId" | "requestPayload" | "correlationKey">,
): EntranceFeeContext | null {
  const queued = readQueuedOutboxPayload(operation.requestPayload);
  if (queued) return buildPrecomputedEntranceFeeContext(queued);

  const { localId: memberId, correlationKey } = operation;
  if (!memberId || !correlationKey) return null;
  const invoices = asArray(asRecord(operation.requestPayload)?.invoices);
  const lines = invoices.length === 1 ? asArray(asRecord(invoices[0])?.lineItems) : [];
  const line = lines.length === 1 ? asRecord(lines[0]) : null;
  if (!line || line.quantity !== 1) return null;
  const amountCents = providerAmountToCents(line.unitAmount);
  if (amountCents === null || amountCents <= 0) return null;

  const category = Object.values(EntranceFeeCategory).find(
    (candidate) => buildEntranceFeeInvoiceIdempotencyKey(memberId, candidate, amountCents) === correlationKey,
  );
  if (!category) return null;

  const description = readString(line.description);
  return {
    category,
    feeMapping: { itemCode: readString(line.itemCode), amountCents },
    ...(description ? { description } : {}),
  };
}

/** #5419: why an officer's Retry of a joining fee invoice row sent nothing, when the row does not say what it bills. */
export const ENTRANCE_FEE_RETRY_UNREADABLE_MESSAGE =
  "This joining fee invoice was not retried: the operation no longer records the amount it was queued with, so it cannot be sent again from here. Check Xero for the member's joining fee invoice; if it is missing, raise it by hand, then mark this operation resolved.";

/** #5419: why an officer's Retry of a joining fee invoice row sent nothing, from the outcome its handler recorded. */
export function entranceFeeRetrySentNothingMessage(responsePayload: unknown): string {
  const outcome = asRecord(responsePayload);
  const reason = readString(outcome?.reason);
  if (reason) return `No joining fee invoice was sent: ${reason} The operation was closed.`;
  if (readString(outcome?.conflict)) {
    return "No joining fee invoice was sent: Xero already holds a joining fee invoice for this member that does not match this one. Reconcile it in Xero; the operation was closed.";
  }
  return "No joining fee invoice was sent. Check the operation's response and the member's invoices in Xero.";
}
