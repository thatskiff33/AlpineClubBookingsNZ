/**
 * ALP-1198 (`INV-INT-058`): ONE ALERT FOR EACH MONEY DOCUMENT XERO NEVER
 * ANSWERED FOR. The repeated-failure alert needs three failures in a day, and
 * the hourly Xero error alert can be held by another error, so one unanswered
 * invoice could wait with nobody told. This says so the first time.
 *
 * Once ever for each operation row: a copy the app queues later is closed before
 * it is sent, so only an officer's own Retry can go unanswered again. Nothing
 * raises the alert a second time, so it is stored for the payments cron's sweep
 * (`sendReplayableAdminAlertOnceEver`, `INV-INT-042`).
 */
import type { XeroSyncOperation } from "@prisma/client";
import { sendReplayableAdminAlertOnceEver } from "@/lib/admin-alert-once-replayable";
import { XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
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

/** Tells the officers of `operation` once, when it is a money document Xero never answered for. Never throws. */
export async function alertUnansweredXeroWrite(operation: XeroSyncOperation): Promise<void> {
  const noun = MONEY_DOCUMENTS[operation.entityType];
  if (!noun || !isUnansweredCreatingRow(operation) || isPartOfAJob(operation)) return;
  const madeFirst = operation.status === "PARTIAL"; // Xero made the document; a payment or allocation after it went unanswered.
  await sendReplayableAdminAlertOnceEver({
    key: `xero-write-unanswered:${operation.id}`,
    label: "unanswered Xero write alert",
    context: { operationId: operation.id, localModel: operation.localModel, localId: operation.localId },
    alert: {
      kind: "xero-sync-error",
      errorType: XERO_WRITE_UNANSWERED_ERROR_CODE,
      operation: `${operation.operationType} ${operation.entityType} for ${operation.localModel ?? "record"} ${operation.localId ?? "unknown"} (outbox operation ${operation.id})`,
      errorMessage: madeFirst
        ? `Xero made ${noun} ${operation.xeroObjectNumber ?? operation.xeroObjectId ?? ""} but did not answer the payment or allocation the app sent after it, so that may already be there too. Check it in Xero before anything is sent again: find this operation on the Xero operations screen and follow the steps on it.`
        : `Xero did not answer in time when the app sent this ${noun}, so it may or may not be there. Check it in Xero before anything is sent again: find this operation on the Xero operations screen and follow the steps on it.`,
      timestamp: new Date().toISOString(),
    },
  });
}
