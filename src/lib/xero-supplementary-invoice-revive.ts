/**
 * The one write that revives a retired supplementary invoice (#4382, #3641).
 * Split from `xero-supplementary-invoice-late-capture.ts` so that module stays
 * inside its size budget. Callers hold the supplementary-invoice anchor lock.
 * No email and no provider call.
 */
import type { Prisma } from "@prisma/client";

import { anchorCaptureHasReceipt } from "@/lib/additional-capture-receipt-link";
import { asRecord } from "@/lib/xero-json";
import { readQueuedOutboxRequestFor, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { isActiveAttempt, readSupplementaryInvoiceAttempts, unansweredSend } from "@/lib/xero-supplementary-invoice-attempts";
import type { XeroSupplementaryInvoiceAnchorModel } from "@/lib/xero-supplementary-invoice-key";
import { readOfficerMarkedMoney } from "@/lib/xero-supplementary-invoice-officer-marks";
import {
  SUPPLEMENTARY_INVOICE_CREATE_WHERE,
  supplementaryInvoicesNamingIntentWhere,
} from "@/lib/xero-supplementary-invoice-statuses";
import { CAPTURED_NOT_ISSUED_ERROR_CODE, STALE_WAITING_PAYMENT_ERROR_CODE } from "@/lib/xero-supplementary-invoice-retired-codes";
import {
  billedByOthers,
  COVERED_ERROR_CODE,
  captureRefusalFor,
  ISSUE_REFUSAL_TEXT,
  type CapturedTransaction,
  type IssueRefusal,
} from "@/lib/xero-supplementary-invoice-capture-rules";

export type RetiredInvoiceRevival =
  | { outcome: "requeued" }
  | { outcome: "already" }
  | { outcome: "refused"; reason: IssueRefusal };

/**
 * THE RETIRED-ROW STEP, one body for both callers (`INV-SSOT`). The caller
 * holds `lockSupplementaryInvoiceAnchor` on `anchorId` for the whole call.
 * No email and no provider call: a caller that gets `refused` won the
 * `STALE_WAITING_PAYMENT_CAPTURED` claim, and it alone sends the officer
 * alert, after its transaction commits (#5220: the keep stamps inside its own
 * transaction too, so the stamp commits with the decision and the email
 * follows it).
 */
export async function reviveRetiredSupplementaryInvoice(
  tx: Prisma.TransactionClient,
  {
    operation,
    anchorId,
    supersededIds,
    paymentIntentId,
    transaction,
    bookingId,
  }: {
    operation: {
      id: string;
      localModel: string;
      requestPayload: Prisma.JsonValue | null;
    };
    anchorId: string;
    /** Older retired rows on this change and intent: stamped covered when this revival or a covering invoice commits. */
    supersededIds: string[];
    paymentIntentId: string;
    transaction: CapturedTransaction;
    /** The capture's booking, for its receipt check (#3953); null with no capture. */
    bookingId: string | null;
  },
): Promise<RetiredInvoiceRevival> {
  const retiredIds = [operation.id, ...supersededIds];
  const stampCovered = (ids: string[], message: string) =>
    ids.length === 0
      ? Promise.resolve()
      : tx.xeroSyncOperation.updateMany({
          where: {
            id: { in: ids },
            status: "CANCELLED",
            lastErrorCode: STALE_WAITING_PAYMENT_ERROR_CODE,
          },
          data: { lastErrorCode: COVERED_ERROR_CODE, lastErrorMessage: message },
        });

  // An invoice for this SAME request already on its way or sent (the repair
  // tool re-parked one on this intent and it has been released, or sent)
  // covers the capture. Checked first, because once that one is sent the
  // change carries an active link, and reading that as "already linked" is the
  // false alarm a correct booking must not raise.
  const covering = await tx.xeroSyncOperation.findFirst({
    where: {
      ...SUPPLEMENTARY_INVOICE_CREATE_WHERE,
      id: { notIn: retiredIds },
      localModel: operation.localModel,
      localId: anchorId,
      status: { not: "CANCELLED" },
      requestPayload: { path: ["paymentIntentId"], equals: paymentIntentId },
    },
    select: { id: true },
  });
  if (covering) {
    await stampCovered(
      retiredIds,
      `Retired, and the linked payment was captured later; outbox operation ${covering.id} already invoices that payment.`,
    );
    return { outcome: "already" };
  }

  const others = await tx.xeroSyncOperation.findMany({
    where: { ...supplementaryInvoicesNamingIntentWhere(paymentIntentId), id: { notIn: retiredIds } },
    select: { requestPayload: true },
  });
  // #5228 (`INV-INT-025`): revived only with a request the outbox can claim
  // under the row's column, which the revive's own write matches below.
  let refusal: IssueRefusal | null = readQueuedOutboxRequestFor(XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE, operation.requestPayload)
    ? captureRefusalFor(transaction, operation.requestPayload, billedByOthers(others))
    : "unreadable-invoice";
  if (!refusal) {
    // ALP-1125 (`INV-PAY-183`): the enqueue's own reading, so an officer's running retry and a combined invoice on another change count.
    const attempts = await readSupplementaryInvoiceAttempts(tx, { localModel: operation.localModel as XeroSupplementaryInvoiceAnchorModel, changeIds: [anchorId] });
    if (attempts.links.length > 0) {
      refusal = "invoice-already-linked";
    } else if (attempts.rows.some((row) => isActiveAttempt(row) && !retiredIds.includes(row.id))) {
      refusal = "another-invoice-queued";
    } else if (attempts.rows.some((row) => row.id !== operation.id && unansweredSend(row, attempts.rows) !== "none")) {
      // ALP-1154: a send Xero never answered may have raised that invoice, whatever became of its row. This row's own is asked as it is sent.
      refusal = "may-be-in-xero";
    } else if (await readOfficerMarkedMoney(tx, { localModel: operation.localModel as XeroSupplementaryInvoiceAnchorModel, changeIds: [anchorId] }, attempts)) {
      // ALP-1225: part of what this bills is the officer's.
      refusal = "officer-marked";
    }
  }

  await stampCovered(
    supersededIds,
    `Retired, and superseded by the newer invoice ${operation.id} for the same payment request, which that payment's capture was decided against.`,
  );

  if (refusal) {
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: {
        id: operation.id,
        status: "CANCELLED",
        lastErrorCode: STALE_WAITING_PAYMENT_ERROR_CODE,
      },
      data: {
        lastErrorCode: CAPTURED_NOT_ISSUED_ERROR_CODE,
        lastErrorMessage: `The linked payment was captured after this invoice was retired, and it was not re-issued: ${ISSUE_REFUSAL_TEXT[refusal]}.`,
      },
    });
    // Lost the claim: another caller already revived, covered or alerted it.
    return claimed.count === 1 ? { outcome: "refused", reason: refusal } : { outcome: "already" };
  }

  // #3953 round 8 (`INV-PAY-139`): the capture's own receipt may already
  // record it - linked, RUNNING or with a decision stored, which it stores
  // under this same anchor lock - so the invoice is revived unpaid there:
  // it still bills the change, and the capture has one recorder.
  const payload = asRecord(operation.requestPayload) ?? {};
  const unpaid =
    bookingId !== null &&
    payload.recordPayment !== false &&
    (await anchorCaptureHasReceipt(tx, {
      bookingId,
      bookingModificationId: operation.localModel === "BookingModification" ? anchorId : null,
      paymentIntentId,
    }));
  const revived = await tx.xeroSyncOperation.updateMany({
    where: {
      ...SUPPLEMENTARY_INVOICE_CREATE_WHERE,
      id: operation.id,
      status: "CANCELLED",
      lastErrorCode: STALE_WAITING_PAYMENT_ERROR_CODE,
    },
    data: {
      ...(unpaid ? { requestPayload: { ...payload, recordPayment: false } as Prisma.InputJsonObject } : {}),
      status: "PENDING",
      startedAt: null,
      completedAt: null,
      lastErrorCode: null,
      lastErrorMessage: null,
    },
  });
  return revived.count === 1 ? { outcome: "requeued" } : { outcome: "already" };
}
