/**
 * A REFUND REQUEST'S OWN NOTE ONCE XERO VOIDED IT (#4195, #4391, `INV-ADDPAY-041`): whether anything live replaces it,
 * which create row is the fresh note a person asked for, and why every retry door refuses the rest.
 */
import type { Prisma } from "@prisma/client";

import { readRefundRequestIdFromOperation, readRefundRequestIdFromPayload, REFUND_REQUEST_CREDIT_NOTE_ROLE } from "@/lib/refund-request-credit-note";
import { asRecord } from "@/lib/xero-json";
import { isRefundCreditNoteLinkCancelledInXero, readRefundRequestNoteLinks } from "@/lib/xero-refund-note-status";

/**
 * #4391: what a fresh note's create row records of the voided notes it replaces, from its key's after-void parts
 * (`refundNoteKeyAfterVoidParts`). On the payload, because `buildXeroIdempotencyKey` shortens a key of this length to a
 * hash, so the ids cannot be read back out of it.
 */
export function reRaiseAfterVoidsStamp(afterVoidParts: readonly string[]): { afterVoidCreditNoteIds?: string[] } {
  const [, ...creditNoteIds] = afterVoidParts;
  return creditNoteIds.length > 0 ? { afterVoidCreditNoteIds: creditNoteIds } : {};
}

/** A refund request's note as its executed row records it. Only the fresh note a person asked for carries a date (#4391). */
export function requestNoteStamp(refundRequestId: string | null, documentDate: string | undefined, afterVoidParts: readonly string[]) {
  if (refundRequestId === null) return {};
  return { refundRequestId, ...(documentDate ? reRaiseAfterVoidsStamp(afterVoidParts) : {}) };
}

/**
 * #4391 (`INV-ADDPAY-041`): whether this create row is the FRESH note a person asked for after the request's own was
 * voided: it names every one of the request's notes Xero voided (`reRaiseAfterVoidsStamp`), so it can only
 * raise a note made after them. Such a row may be retried like any other; one from before the latest void may not.
 */
export function isReRaiseAfterVoids(operation: { requestPayload: unknown }, voidedNoteIds: Iterable<string>): boolean {
  const named = asRecord(operation.requestPayload)?.afterVoidCreditNoteIds;
  return Array.isArray(named) && named.length > 0 && [...voidedNoteIds].every((id) => named.includes(id));
}

type RepairNoteRow = { entityType: string; operationType: string; xeroObjectId: string | null; requestPayload: unknown; correlationKey?: string | null; idempotencyKey?: string | null };
type RepairNoteLink = { xeroObjectType: string; role: string; xeroObjectId: string; metadata: unknown };

/** The notes a refund request raised, from the booking repair's rows and its ACTIVE links, and whether one of them is live. */
export function requestNotesOnRecord(refundRequestId: string, operations: readonly RepairNoteRow[], activeLinks: readonly RepairNoteLink[]): { noteIds: Set<string>; live: boolean } {
  const noteIds = new Set(
    operations
      .filter((op) => op.entityType === "CREDIT_NOTE" && op.operationType === "CREATE" && op.xeroObjectId && readRefundRequestIdFromOperation(op) === refundRequestId)
      .map((op) => op.xeroObjectId!),
  );
  const own = activeLinks.filter(
    (link) =>
      link.xeroObjectType === "CREDIT_NOTE" &&
      link.role === REFUND_REQUEST_CREDIT_NOTE_ROLE &&
      (readRefundRequestIdFromPayload(link.metadata) === refundRequestId || noteIds.has(link.xeroObjectId)),
  );
  return { noteIds: new Set([...noteIds, ...own.map((link) => link.xeroObjectId)]), live: own.some((link) => !isRefundCreditNoteLinkCancelledInXero(link.metadata)) };
}

/**
 * #4195, #4391 (owner decision: a person re-raises): true when a refund
 * request raised a note that Xero has since voided and no live note of its own
 * replaces it, read from the booking repair's rows and its ACTIVE links (an
 * inactive request mirror is one a void wrote off). Such a request is never
 * re-raised automatically: the nightly follow-up puts its refund on the refund
 * list to re-confirm (`INV-ADDPAY-042`). Asked of one row (`operation`), false
 * when that row is the fresh note a person then asked for.
 */
export function refundRequestNoteVoidedWithNoLive(
  refundRequestId: string,
  operations: readonly RepairNoteRow[],
  activeLinks: readonly RepairNoteLink[],
  operation?: { requestPayload: unknown },
): boolean {
  const { noteIds, live } = requestNotesOnRecord(refundRequestId, operations, activeLinks);
  if (noteIds.size === 0 || live) return false;
  return !operation || !isReRaiseAfterVoids(operation, noteIds);
}

/** #4391: where a refund request's voided note is settled, in every finding and refusal about one. */
export const VOIDED_REQUEST_NOTE_HANDLED_BY = "Each night the app puts a refund like this back on the refund list under Money to settle, where the treasurer says whether to raise a fresh note, or lists it on Stuck States where it cannot tell which refund it was";

/** #4391 (owner decision): why no retry or requeue path re-raises a voided refund request note. */
export const VOIDED_REQUEST_NOTE_RETRY_REASON =
  `This refund request's own Xero credit note was voided in Xero and nothing live replaces it, so no retry raises one. ${VOIDED_REQUEST_NOTE_HANDLED_BY}.`;

/**
 * #4195 review F-A, #4391 (owner decision: a person re-raises): true when
 * this row is a refund request's own note create whose request's note Xero
 * voided with no live replacement (`refundRequestNoteVoidedWithNoLive`). The
 * retry, requeue and retry-all doors and the queued retry's worker refuse it,
 * whatever the row's state, so no retry raises a second credit after a void.
 * #4391: never the fresh note a person asked for after it, which an outage or a
 * locked period can fail: it is retried as itself, under its own key and date.
 */
export async function isRetryOfVoidedRefundRequestNote(
  operation: { localModel: string | null; localId: string | null; entityType: string; operationType: string; requestPayload: unknown; correlationKey?: string | null; idempotencyKey?: string | null },
  db: Pick<Prisma.TransactionClient, "xeroObjectLink" | "xeroSyncOperation">,
): Promise<boolean> {
  const refundRequestId = readRefundRequestIdFromOperation(operation);
  const paymentId = operation.localId;
  if (!refundRequestId || !paymentId || operation.localModel !== "Payment" || operation.entityType !== "CREDIT_NOTE" || operation.operationType !== "CREATE") {
    return false;
  }
  const operations = (await db.xeroSyncOperation.findMany({
    where: { localModel: "Payment", localId: paymentId, entityType: "CREDIT_NOTE", operationType: "CREATE", xeroObjectId: { not: null } },
    select: { entityType: true, operationType: true, xeroObjectId: true, requestPayload: true, correlationKey: true, idempotencyKey: true },
  })) ?? [];
  const links = (await readRefundRequestNoteLinks(paymentId, db)).map((link) => ({ ...link, xeroObjectType: "CREDIT_NOTE", role: REFUND_REQUEST_CREDIT_NOTE_ROLE }));
  if (!refundRequestNoteVoidedWithNoLive(refundRequestId, operations, links.filter((link) => link.active))) return false;
  // Every voided note of the request, a hand-made one no row raised included.
  const voided = links.filter((link) => readRefundRequestIdFromPayload(link.metadata) === refundRequestId && isRefundCreditNoteLinkCancelledInXero(link.metadata));
  return !isReRaiseAfterVoids(operation, voided.map((link) => link.xeroObjectId));
}
