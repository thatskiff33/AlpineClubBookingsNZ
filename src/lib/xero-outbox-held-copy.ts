import type { XeroSyncOperation } from "@prisma/client";
import { GroupInvoiceEarlierAttemptError, XeroRefundCreditNoteUnansweredError } from "@/lib/xero-applied-credit-operation-serialization";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { findResolvedSiblingSince, resolvedSiblingCopySkippedPayload } from "@/lib/xero-resolved-in-xero-fences";
import { completeXeroSyncOperation } from "@/lib/xero-sync";
import { findEarlierGroupInvoiceSending, findResolvedUnansweredCreate, findUnansweredCreateHolding, unansweredCopySkippedPayload } from "@/lib/xero-unanswered-write";

/**
 * The outbox's last look, before any Xero call, for the document a claimed row
 * asks for: does another row show it is in Xero, or may be? Such a copy is closed
 * CANCELLED ("closed"). A refund note waits for one Xero never answered instead,
 * as a group's replacement invoice waits for the one before it: what comes back
 * is the error that returns the row to PENDING. Null: it may go.
 */
export async function closeCopyOfHeldDocument(
  queuedOperation: XeroSyncOperation,
  claimed: XeroOperationClaim,
): Promise<"closed" | XeroRefundCreditNoteUnansweredError | GroupInvoiceEarlierAttemptError | null> {
  // ALP-1198: read BEFORE the unanswered ones, so one that times out between the two reads is seen by one of them.
  const sending = await findEarlierGroupInvoiceSending(queuedOperation);
  // ALP-1198 (`INV-INT-058`): an earlier create Xero never answered. Read BEFORE the
  // resolve below, so one resolved between the two reads still closes this copy.
  const unanswered = await findUnansweredCreateHolding(queuedOperation);
  // #3635 round 4 (review N3, `INV-INT-025`): a copy queued before an
  // officer resolved a sibling for the same document is stale - the
  // hand-made document stands for it.
  // ALP-1198: one Xero never answered stands for a copy queued after its resolve too.
  const resolvedSibling = (await findResolvedSiblingSince(queuedOperation)) ?? (await findResolvedUnansweredCreate(queuedOperation));
  if (resolvedSibling) {
    await completeXeroSyncOperation(claimed, { status: "CANCELLED", responsePayload: resolvedSiblingCopySkippedPayload(resolvedSibling.id) });
    return "closed";
  }
  if (!unanswered) return sending && new GroupInvoiceEarlierAttemptError(queuedOperation.localId, sending.id, "sending");
  if (unanswered.refundNoteOf) return new XeroRefundCreditNoteUnansweredError(unanswered.refundNoteOf, unanswered.id);
  if (!unanswered.sameDocument) return new GroupInvoiceEarlierAttemptError(queuedOperation.localId, unanswered.id, "unanswered");
  await completeXeroSyncOperation(claimed, { status: "CANCELLED", responsePayload: unansweredCopySkippedPayload(unanswered.id) });
  return "closed";
}
