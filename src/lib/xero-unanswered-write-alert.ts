/**
 * ALP-1198 (`INV-INT-058`): ONE ALERT FOR EACH MONEY DOCUMENT XERO NEVER
 * ANSWERED FOR. The repeated-failure alert needs three failures in a day, and
 * the hourly Xero error alert can be held by another error, so one unanswered
 * invoice could wait with nobody told. This says so the first time.
 *
 * Once ever for each DOCUMENT, not each operation row: the officer's Retry sends
 * some documents on a row of their own, and those rows, like the Retry's, are the
 * same one. The document is the key it was first sent under. What Xero never answered AFTER
 * it made the document, a payment or an allocation, is told once more. Nothing
 * raises the alert a second time, so it is stored for the payments cron's sweep
 * (`sendReplayableAdminAlertOnceEver`, `INV-INT-042`).
 */
import type { XeroSyncOperation } from "@prisma/client";
import { sendReplayableAdminAlertOnceEver } from "@/lib/admin-alert-once-replayable";
import { prisma } from "@/lib/prisma";
import { readRetryOfOperationId } from "@/lib/refund-note-retry-group";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { parseXeroOperationRequeueOriginalId } from "@/lib/xero-requeue-key";
import { isUnansweredCreatingRow } from "@/lib/xero-unanswered-write";

/** What each money entity is called in the alert. A contact or a contact group holds no money, and is not told. */
const MONEY_DOCUMENTS: Readonly<Record<string, string>> = {
  INVOICE: "invoice",
  CREDIT_NOTE: "credit note",
  PAYMENT: "payment",
  ALLOCATION: "credit allocation",
  BANK_TRANSACTION: "bank transaction",
};

/** A payment or allocation sent inside a larger job, whose own row ends with the same error and is told instead. */
const isPartOfAJob = (row: Pick<XeroSyncOperation, "queueType" | "entityType">) =>
  row.queueType === null && (row.entityType === "PAYMENT" || row.entityType === "ALLOCATION");

/** A read that fails is no original: the officers are then told again rather than not at all. */
async function rowOf(id: string): Promise<XeroSyncOperation | null> {
  try {
    return await prisma.xeroSyncOperation.findUnique({ where: { id } });
  } catch {
    return null;
  }
}

/** The row that records the document: an officer's Retry has a row of its own, which names the one it runs again. */
async function documentRow(operation: XeroSyncOperation): Promise<XeroSyncOperation> {
  const originalId = parseXeroOperationRequeueOriginalId(operation.correlationKey);
  return (originalId && (await rowOf(originalId))) || operation;
}

/** The key the document was FIRST sent under: a refund note's retry has a key of its own, and names its original. */
async function documentKey(row: XeroSyncOperation): Promise<string> {
  const seen = new Set<string>();
  let first = row;
  for (;;) {
    seen.add(first.id);
    const originalId = readRetryOfOperationId(first.requestPayload);
    const original = originalId && !seen.has(originalId) ? await rowOf(originalId) : null;
    if (!original) return first.correlationKey ?? first.id;
    first = original;
  }
}

/** Tells the officers of `operation` once, when it is a money document Xero never answered for. Never throws. */
export async function alertUnansweredXeroWrite(operation: XeroSyncOperation): Promise<void> {
  const noun = MONEY_DOCUMENTS[operation.entityType];
  if (!noun || !isUnansweredCreatingRow(operation) || isPartOfAJob(operation)) return;
  const document = await documentRow(operation);
  const madeFirst = document.status === "PARTIAL"; // Xero made the document; a payment or allocation after it went unanswered.
  await sendReplayableAdminAlertOnceEver({
    key: `xero-write-unanswered:${await documentKey(document)}${madeFirst ? ":after" : ""}`,
    label: "unanswered Xero write alert",
    context: { operationId: document.id, localModel: document.localModel, localId: document.localId },
    alert: {
      kind: "xero-sync-error",
      errorType: XERO_WRITE_UNANSWERED_ERROR_CODE,
      operation: `${document.operationType} ${document.entityType} for ${document.localModel ?? "record"} ${document.localId ?? "unknown"} (outbox operation ${document.id})`,
      errorMessage: madeFirst
        ? `Xero made ${noun} ${document.xeroObjectNumber ?? document.xeroObjectId ?? ""} but gave no clear answer to the payment or allocation the app sent after it, so that may already be there too. Check it in Xero before anything is sent again: find this operation on the Xero operations screen and follow the steps on it.`
        : `Xero gave no clear answer when the app sent this ${noun}, so it may or may not be there. Check it in Xero before anything is sent again: find this operation on the Xero operations screen and follow the steps on it.`,
      timestamp: new Date().toISOString(),
    },
  });
}
