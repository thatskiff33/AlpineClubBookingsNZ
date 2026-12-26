import type { Prisma, XeroSyncOperation } from "@prisma/client";

import { isPrimaryInvoiceGapPayload } from "@/lib/additional-capture-receipt-payload";
import { prisma } from "@/lib/prisma";
import { isPrismaUniqueConstraintError } from "@/lib/prisma-errors";
import { asRecord } from "@/lib/xero-json";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { supplementaryRetryFields, type SupplementaryRetryRecord } from "@/lib/xero-supplementary-invoice-attempts";
import { buildXeroSupplementaryInvoiceKey, type XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { planSupplementaryInvoiceRetry, retriedChangeIds, type SupplementaryRetryPlan, type SupplementaryRetrySource } from "@/lib/xero-supplementary-invoice-retry-source";
import { startXeroSyncOperation } from "@/lib/xero-sync";
import { NOT_AN_UNRECORDED_REVERSAL_INVOICE } from "@/lib/xero-unrecorded-reversal-invoice";

/**
 * ALP-1125 (`INV-PAY-183`): AN OFFICER'S RETRY TAKES ITS PLACE BEFORE IT LOOKS
 * ANYTHING UP IN XERO.
 *
 * A retry used to write its own row only after its Xero lookups, so whatever
 * settled in between found nothing on its way and queued a second invoice. It
 * now plans again under the keys the enqueue takes, and writes its RUNNING row
 * in that same short transaction. No Xero call is made here.
 */

const CHANGED_MEANWHILE_REASON =
  "What this invoice bills changed while the retry was starting, so nothing was sent. Refresh the list and retry it again if it is still there.";
const STARTED_MEANWHILE_REASON =
  "This invoice was already queued or being sent again when the retry started, so nothing was sent. Wait for that to finish, then check Xero.";

/** `refused` says why to the officer; `lost` names the row another writer moved first. Neither wrote a row. */
export type SupplementaryRetryClaimRefusal = { outcome: "refused"; reason: string } | { outcome: "lost"; operationId: string };

interface RetryUnderKeys {
  /** The row the officer clicked. */
  operation: XeroSyncOperation;
  /** The queued row it replays, as planned before the keys were taken; null for a rebuild. */
  source: SupplementaryRetrySource | null;
  /** The booking, where the invoice may record a card payment; a late capture's names its own capture. */
  mayRecordPaymentOf: string | null;
}

/**
 * The part both kinds of retry share: take the enqueue's keys in its order,
 * hold the clicked and the queued row against a mark, a resolve or another
 * claim until this commits, and plan again on what stands now.
 */
async function planUnderTheKeys(tx: Prisma.TransactionClient, retry: RetryUnderKeys): Promise<{ outcome: "planned"; plan: Exclude<SupplementaryRetryPlan, { kind: "refused" }> } | SupplementaryRetryClaimRefusal> {
  const { operation, source } = retry;
  const billedChangeIds = retriedChangeIds(operation, source);
  const queued = asRecord(source?.row.requestPayload);
  const { lockSupplementaryInvoiceAnchors, mayRecordUnnamedCapture } = await import("@/lib/xero-supplementary-invoice-enqueue");
  await lockSupplementaryInvoiceAnchors(tx, {
    bookingId: retry.mayRecordPaymentOf ?? "",
    billedChangeIds,
    mayRecordUnnamedCapture: mayRecordUnnamedCapture({ recordPayment: retry.mayRecordPaymentOf !== null, paymentIntentId: source?.payload.paymentIntentId, isPrimaryInvoiceGap: queued !== null && isPrimaryInvoiceGapPayload(queued) }),
  });

  for (const id of [...new Set([operation.id, source?.row.id ?? operation.id])].sort()) {
    const held = await tx.xeroSyncOperation.updateMany({
      where: { id, status: "FAILED", manuallyResolvedAt: null, replayable: true, ...NOT_AN_UNRECORDED_REVERSAL_INVOICE },
      data: { replayable: true },
    });
    if (held.count === 0) return { outcome: "lost", operationId: id };
  }

  const plan = await planSupplementaryInvoiceRetry(await tx.xeroSyncOperation.findUniqueOrThrow({ where: { id: operation.id } }), tx);
  if (plan?.kind === "refused") return { outcome: "refused", reason: plan.reason };
  const now = plan?.kind === "replay" ? plan.source : null;
  const same =
    plan !== null &&
    now?.row.id === source?.row.id &&
    now?.payload.priceDiffCents === source?.payload.priceDiffCents &&
    now?.payload.changeFeeCents === source?.payload.changeFeeCents &&
    retriedChangeIds(operation, now).every((id) => billedChangeIds.includes(id));
  return same ? { outcome: "planned", plan } : { outcome: "refused", reason: CHANGED_MEANWHILE_REASON };
}

/**
 * Claims the retry's own row, RUNNING, under the keys of every change it
 * bills. It holds no `queueType`, so no outbox pass takes it, and says what it
 * replays (`supplementaryRetry`). `recordPayment` is read again there: a
 * payment recorded elsewhere meanwhile wins.
 */
export async function claimSupplementaryInvoiceRetry(
  retry: Omit<RetryUnderKeys, "mayRecordPaymentOf"> & { bookingId: string; recordPayment: boolean; figures: { priceDiffCents: number; changeFeeCents: number }; createdByMemberId?: string },
): Promise<{ outcome: "claimed"; claim: XeroOperationClaim & { retry: SupplementaryRetryRecord }; recordPayment: boolean } | SupplementaryRetryClaimRefusal> {
  const { operation, source, figures } = retry;
  const localModel = operation.localModel as XeroSupplementaryInvoiceAnchorModel;
  const localId = operation.localId!;
  const key = buildXeroSupplementaryInvoiceKey({ localModel, localId, ...figures });
  const record = { sourceId: source?.row.id ?? operation.id, cents: figures.priceDiffCents + figures.changeFeeCents, billedChangeIds: retriedChangeIds(operation, source) };
  return prisma
    .$transaction(async (tx) => {
      const planned = await planUnderTheKeys(tx, { operation, source, mayRecordPaymentOf: retry.recordPayment ? retry.bookingId : null });
      if (planned.outcome !== "planned") return planned;
      const row = await startXeroSyncOperation({
        direction: "OUTBOUND",
        entityType: "INVOICE",
        operationType: "CREATE",
        localModel,
        localId,
        idempotencyKey: key,
        correlationKey: key,
        requestPayload: supplementaryRetryFields(record),
        createdByMemberId: retry.createdByMemberId ?? null,
        store: tx,
      });
      const recordPayment = retry.recordPayment && (planned.plan.kind !== "replay" || planned.plan.source.recordPayment);
      return { outcome: "claimed" as const, claim: { id: row.id, startedAt: row.startedAt, retry: record }, recordPayment };
    })
    .catch((error: unknown) => {
      // The key's one live row is someone else's: its invoice, never this retry's.
      if (isPrismaUniqueConstraintError(error)) return { outcome: "refused" as const, reason: STARTED_MEANWHILE_REASON };
      throw error;
    });
}

/** Rolls the requeue back: the queued row had moved. */
class LostRequeueError extends Error {}

/**
 * Runs `requeue` - a late capture's released change invoice going back to the
 * outbox - under the same keys, guards and second plan, on one transaction. It
 * says whether it moved the row.
 */
export async function requeueSupplementaryInvoiceUnderItsKeys(
  retry: Pick<RetryUnderKeys, "operation" | "source">,
  requeue: (tx: Prisma.TransactionClient) => Promise<boolean>,
): Promise<{ outcome: "requeued" } | SupplementaryRetryClaimRefusal> {
  return prisma
    .$transaction(async (tx) => {
      const planned = await planUnderTheKeys(tx, { ...retry, mayRecordPaymentOf: null });
      if (planned.outcome !== "planned") return planned;
      if (!(await requeue(tx))) throw new LostRequeueError();
      return { outcome: "requeued" as const };
    })
    .catch((error: unknown) => {
      if (error instanceof LostRequeueError) return { outcome: "lost" as const, operationId: retry.source?.row.id ?? retry.operation.id };
      throw error;
    });
}
