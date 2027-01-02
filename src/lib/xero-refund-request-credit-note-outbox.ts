import type { Prisma } from "@prisma/client";

import { prisma } from "@/lib/prisma";
import { refundRequestCreditNoteKey } from "@/lib/xero-credit-notes";
import { XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { readResolvedRefundCreditNoteCoverage } from "@/lib/xero-resolved-in-xero-fences";
import { refundNoteKeyAfterVoidParts } from "@/lib/xero-refund-note-status";
import { startXeroSyncOperation } from "@/lib/xero-sync";
import { reRaiseAfterVoidsStamp } from "@/lib/xero-voided-request-note";

/**
 * #3827, owner decision D-3813-8 (`INV-PAY-118`): queue a refund request's
 * OWN Xero refund credit note, for exactly the amount the treasurer paid back,
 * when its refund task is marked paid back - after the money has moved.
 *
 * ONE NOTE PER REQUEST, keyed by the request (`refundRequestCreditNoteKey`),
 * never by the payment or the amount: a second request on the same payment
 * gets its own note, and a replay of this request's completion finds this
 * request's row - whatever its status - and queues nothing. The note is not a
 * per-delta Stripe note (no watermark) and never takes the payment's one
 * refund-note pointer (`refund-request-credit-note.ts`). A note an officer
 * raised and resolved by hand in Xero under this key is honoured as for any
 * refund note (`INV-INT-025`).
 *
 * #4391 (`INV-ADDPAY-041`, `INV-ADDPAY-042`): `reRaise` is a person's answer
 * that the request's voided note needs a fresh one. Its row takes the request's
 * after-void key, which names the notes Xero voided, so the voided note's own
 * row never swallows it and Xero never replays it; and it carries the voided
 * note's own date (owner, 17 Oct 2026), for the note and its refund payment. It
 * always queues a new row or refuses, so nobody is told a note is on its way
 * when one is not: where the key would not name `voidedCreditNoteId` (a link that
 * names no request), or where this fresh note was queued before.
 */
export async function enqueueXeroRefundRequestCreditNoteOperation(params: {
  paymentId: string;
  refundRequestId: string;
  amountCents: number;
  reRaise?: { documentDate: string; voidedCreditNoteId: string };
  createdByMemberId?: string;
  store?: Prisma.TransactionClient;
}): Promise<{ queueOperationId: string | null; message: string }> {
  const { paymentId, refundRequestId, amountCents } = params;
  const db = params.store ?? prisma;
  if (amountCents <= 0) {
    return { queueOperationId: null, message: "No refund was paid back, so no credit note is required." };
  }
  const afterVoid = params.reRaise ? await refundNoteKeyAfterVoidParts(paymentId, { refundRequestId }, db) : [];
  if (params.reRaise && !afterVoid.includes(params.reRaise.voidedCreditNoteId)) {
    return { queueOperationId: null, message: "the app's record of the voided credit note does not say which refund request it was for. Make the credit note in Xero yourself, then answer with its number." };
  }
  const correlationKey = refundRequestCreditNoteKey(paymentId, refundRequestId, afterVoid);

  const resolvedCoverage = await readResolvedRefundCreditNoteCoverage(paymentId, db);
  if (resolvedCoverage.correlationKeys.includes(correlationKey)) {
    return {
      queueOperationId: null,
      message: "An officer resolved this refund request's Xero credit note by hand in Xero, so no new note is queued.",
    };
  }

  const existing = await db.xeroSyncOperation.findFirst({
    where: {
      correlationKey,
      direction: "OUTBOUND",
      entityType: "CREDIT_NOTE",
      operationType: "CREATE",
      localModel: "Payment",
      localId: paymentId,
    },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (existing && params.reRaise) {
    return { queueOperationId: null, message: "a fresh credit note for this refund request was queued before. Find it on the Xero Operations page and retry it or mark it resolved there." };
  }
  if (existing) {
    return {
      queueOperationId: existing.id,
      message: "This refund request's Xero credit note is already queued or raised.",
    };
  }

  const queuedOperation = await startXeroSyncOperation({
    direction: "OUTBOUND",
    entityType: "CREDIT_NOTE",
    operationType: "CREATE",
    localModel: "Payment",
    localId: paymentId,
    status: "PENDING",
    idempotencyKey: correlationKey,
    correlationKey,
    requestPayload: {
      queueType: XERO_OUTBOX_REFUND_CREDIT_NOTE_TYPE,
      refundAmountCents: amountCents,
      refundMethod: "internet-banking",
      refundRequestId,
      ...(params.reRaise ? { documentDate: params.reRaise.documentDate, ...reRaiseAfterVoidsStamp(afterVoid) } : {}),
    },
    createdByMemberId: params.createdByMemberId ?? null,
    store: db,
  });
  return {
    queueOperationId: queuedOperation.id,
    message: "This refund request's Xero credit note is queued for background processing.",
  };
}
