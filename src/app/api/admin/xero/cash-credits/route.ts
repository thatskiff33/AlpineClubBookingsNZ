import { NextRequest, NextResponse } from "next/server";
import {
  XERO_CASH_CREDITS_CONNECTION_SHAPE,
  XERO_CASH_CREDITS_REFRESHED_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/finance-xero-contacts";
import { connectionJson } from "@/lib/mcp-connection-request";
import { requireAdmin } from "@/lib/session-guards";
import { checkRateLimit, rateLimitedResponse } from "@/lib/rate-limit";
import { createAuditLog } from "@/lib/audit";
import logger from "@/lib/logger";
import { unconfirmedCashCreditRefresh } from "@/lib/unverified-write-copy";
import { getXeroApiErrorInfo } from "@/lib/xero-api-errors";
import {
  listXeroCashCreditQueue,
  refreshXeroCashCredits,
  XeroCashCreditReadError,
  XeroCashCreditSnapshotError,
  XeroCashCreditStoredListError,
} from "@/lib/xero-cash-credits";

// #5204: the finance queue of unallocated Xero overpayments and prepayments.
// Reading it is finance:view and touches no provider; Refresh reads Xero and is
// finance:edit, like the other officer-run Xero reads.
const limiter = { id: "xero-cash-credits-refresh-post", limit: 3, windowSeconds: 60 };

// Not `logAudit`: this route must know the audit write was attempted before it
// answers, and `logAudit` is deliberately fire-and-forget for every other caller.
function reportAuditFailure(err: unknown) {
  logger.error({ err }, "Could not audit the Xero cash-credit refresh");
}

function refreshFailure(error: unknown) {
  if (error instanceof XeroCashCreditSnapshotError) return { status: 500, message: unconfirmedCashCreditRefresh };
  if (error instanceof XeroCashCreditStoredListError) return { status: 500, message: error.message };
  if (error instanceof XeroCashCreditReadError) return { status: 502, message: error.message };
  const info = getXeroApiErrorInfo(error, "Xero could not be read. Nothing was changed; it is safe to try again.");
  return { status: info.handled ? info.status : 500, message: info.clientMessage };
}

export async function GET(request: NextRequest) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "view" } });
  if (!guard.ok) return guard.response;
  return connectionJson(request, await listXeroCashCreditQueue(), XERO_CASH_CREDITS_CONNECTION_SHAPE);
}

export async function POST(request: NextRequest) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const limit = await checkRateLimit(limiter, guard.session.user.id);
  if (!limit.success) return rateLimitedResponse(limit);
  let result: Awaited<ReturnType<typeof refreshXeroCashCredits>>;
  try {
    result = await refreshXeroCashCredits();
  } catch (error) {
    const { message, status } = refreshFailure(error);
    await createAuditLog({
      action: "XERO_CASH_CREDITS_REFRESH", category: "xero", memberId: guard.session.user.id,
      entityType: "Xero", entityId: "cash-credits", outcome: "failure", summary: message,
    }).catch(reportAuditFailure);
    return NextResponse.json({ error: message }, { status });
  }
  // Saved from here on: a later fault is never reported as "nothing was changed".
  await createAuditLog({
    action: "XERO_CASH_CREDITS_REFRESH", category: "xero", memberId: guard.session.user.id,
    entityType: "Xero", entityId: "cash-credits",
    summary: result.current
      ? `Refreshed ${result.open} open Xero overpayment(s) and prepayment(s).`
      : "A refresh that started later had already been saved; nothing was changed.",
    metadata: { ...result },
  }).catch(reportAuditFailure);
  const queue = await listXeroCashCreditQueue().catch((err: unknown) => {
    logger.error({ err }, "Could not reload the saved Xero cash-credit queue");
    return null;
  });
  return connectionJson(
    request,
    { result, queue },
    XERO_CASH_CREDITS_REFRESHED_CONNECTION_SHAPE,
  );
}
