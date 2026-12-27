import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { parseJsonRequestBody } from "@/lib/api-json";
import { xeroOperationReasonBodySchema } from "@/lib/admin-xero-sync-schemas";
import { createAuditLog } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { XERO_OPERATION_MARKED_CONNECTION_SHAPE } from "@/lib/connection-shapes/finance-xero-sync";
import { connectionJson } from "@/lib/mcp-connection-request";
import { requireAdmin } from "@/lib/session-guards";
import { getXeroOperationRetryMeta } from "@/lib/xero-operation-retry";
import { readAppliedCreditLedgerQueueType } from "@/lib/xero-applied-credit-operation-serialization";
import { overtakenMarkRefusal } from "@/lib/xero-operation-resolve-guards";
import { markSupplementaryInvoiceAttempt, readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";
import { isRetriedCreate } from "@/lib/xero-supplementary-invoice-retry-source";
import { XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE } from "@/lib/xero-cash-credit-return-payload";
import logger from "@/lib/logger";
import { transactionContendedResponse } from "@/lib/transaction-contended-response";
import { readOwnMoneyOverpaymentPayload } from "@/lib/own-money-overpayment-payload";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdmin({
    permission: { area: "finance", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const session = guard.session;
  const jsonBody = await parseJsonRequestBody(request);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = xeroOperationReasonBodySchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid review payload", details: parsed.error.flatten() },
      { status: 400 }
    );
  }

  const { id } = await params;

  try {
    const operation = await prisma.xeroSyncOperation.findUnique({
      where: { id },
    });

    if (!operation) {
      return NextResponse.json({ error: "Xero operation not found." }, { status: 404 });
    }
    const beside = await readAttemptsBeside(operation);

    if (operation.status !== "FAILED" && operation.status !== "PARTIAL") {
      return NextResponse.json(
        { error: "Only failed or partially-completed Xero operations can be marked non-replayable." },
        { status: 409 }
      );
    }

    // #5204: every clearing note on the booking waits for this return, and only
    // a retry finishes it; a return that can never be retried holds them for good.
    if (readAppliedCreditLedgerQueueType(operation) === XERO_OUTBOX_APPLIED_CREDIT_CASH_RETURN_TYPE) {
      return NextResponse.json(
        { error: "An overpayment return cannot be marked non-replayable: the booking's clearing notes wait for it. Resolve the cause in Xero, then retry it." },
        { status: 409 }
      );
    }

    if (readOwnMoneyOverpaymentPayload(operation.requestPayload)) {
      return NextResponse.json(
        { error: "An own-money receipt cannot be marked non-replayable. Retry it, record the receipt again, or withdraw the unspent credit." },
        { status: 409 }
      );
    }

    const retryMeta = getXeroOperationRetryMeta(operation);
    // #3462: the flag and its audit row commit together or not at all, so a
    // failed audit never leaves an unattributed override behind a 500.
    // #4256: guarded on the status read, so a retry that claimed the row
    // (RUNNING) after that read is never marked under it, and no audit is written.
    const write = async (tx: Prisma.TransactionClient) => {
      const flagged = await tx.xeroSyncOperation.updateMany({
        where: { id, status: { in: ["FAILED", "PARTIAL"] } },
        data: {
          replayable: false,
        },
      });
      if (flagged.count !== 1) return false;

      await createAuditLog({
        action: "xero.operation.marked_non_replayable",
        memberId: session.user.id,
        actorMemberId: session.user.id,
        targetId: operation.id,
        entityType: "XeroSyncOperation",
        entityId: operation.id,
        category: "xero",
        severity: "critical",
        outcome: "success",
        summary: "Xero operation marked non-replayable",
        details: parsed.data.reason,
        metadata: {
          operationId: operation.id,
          direction: operation.direction,
          entityType: operation.entityType,
          operationType: operation.operationType,
          localModel: operation.localModel,
          localId: operation.localId,
          previousReplayable: operation.replayable,
          retrySupportedBeforeReview: retryMeta.supported,
          retryReasonBeforeReview: retryMeta.reason,
        },
      }, tx);
      return true;
    };
    // ALP-1179: a retry sends a supplementary invoice on another row, so its mark is written under the keys a
    // retry claims that row under, and rolled back where one is found beside it.
    const marked = isRetriedCreate(operation)
      ? await markSupplementaryInvoiceAttempt(operation, beside, { says: "one-request", write })
      : { outcome: (await prisma.$transaction(write)) ? "marked" as const : "lost" as const };
    if (marked.outcome === "overtaken") {
      return NextResponse.json({ error: overtakenMarkRefusal(marked.beside, "non-replayable") }, { status: 409 });
    }
    if (marked.outcome === "lost") {
      return NextResponse.json(
        { error: "A retry is running on this operation; try again when it finishes." },
        { status: 409 }
      );
    }

    return connectionJson(request, {
      ok: true,
      message: "Xero operation marked non-replayable with an audit record.",
    }, XERO_OPERATION_MARKED_CONNECTION_SHAPE);
  } catch (error) {
    const contended = transactionContendedResponse(error, "Xero operation mark non-replayable contended for a lock", { context: { operationId: id } });
    if (contended) return contended;
    logger.error({ err: error, operationId: id }, "Failed to mark Xero operation non-replayable");
    return NextResponse.json(
      { error: "Failed to mark Xero operation non-replayable" },
      { status: 500 }
    );
  }
}
