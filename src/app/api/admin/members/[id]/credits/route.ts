import { NextRequest, NextResponse } from "next/server";
import { parseJsonRequestBody } from "@/lib/api-json";
import {
  CREDIT_ADJUSTMENT_REQUESTED_CONNECTION_SHAPE,
  MEMBER_CREDITS_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/finance-payments";
import { connectionJson } from "@/lib/mcp-connection-request";
import { requireAdmin } from "@/lib/session-guards";
import { adminCreditAdjustmentRequestSchema } from "@/lib/admin-credit-adjustment-schemas";
import {
  getMemberCreditBalance,
  getAdminMemberCreditHistory,
  getPendingAdminAdjustmentRequests,
  createAdminAdjustmentRequest,
} from "@/lib/member-credit";
import { getPendingCreditDeductionCorrections } from "@/lib/admin-credit-deduction-queries";
import { ownMoneyGrantDocumentNotice, ownMoneyReceiptAccountCodes } from "@/lib/own-money-receipt";
import { getClientIp } from "@/lib/rate-limit";
import logger from "@/lib/logger";
import { formatCentsPlain } from "@/lib/utils";
import { isAdminCreditGrantAccount } from "@/lib/admin-credit-grant-account";
import {
  ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT,
  MemberCreditValidationError,
} from "@/lib/policies/member-credit";

/**
 * GET /api/admin/members/[id]/credits
 * Returns credit balance and history for a member (admin only).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdmin({
      permission: { area: "finance", level: "view" },
    });
    if (!guard.ok) return guard.response;
    const { id } = await params;

    const [balanceCents, history, pendingRequests, pendingCorrections, ownMoneyReceiptAccounts, ownMoneyDocumentNotice] = await Promise.all([
      getMemberCreditBalance(id),
      getAdminMemberCreditHistory(id),
      getPendingAdminAdjustmentRequests(id),
      getPendingCreditDeductionCorrections(id),
      ownMoneyReceiptAccountCodes(), // #5527: which receipt accounts can be chosen
      ownMoneyGrantDocumentNotice(id),
    ]);

    return connectionJson(
      request,
      { balanceCents, history, pendingRequests, pendingCorrections, ownMoneyReceiptAccounts, ownMoneyDocumentNotice },
      MEMBER_CREDITS_CONNECTION_SHAPE,
    );
  } catch (error) {
    logger.error({ err: error }, "Error fetching member credit history");
    return NextResponse.json(
      { error: "Failed to fetch credit history" },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/members/[id]/credits
 * Submit a manual credit adjustment for second-admin approval.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdmin({
      permission: { area: "finance", level: "edit" },
    });
    if (!guard.ok) return guard.response;
    const session = guard.session;
    const { id } = await params;
    const jsonBody = await parseJsonRequestBody(request);
    if (!jsonBody.ok) return jsonBody.response;
    const parsed = adminCreditAdjustmentRequestSchema.safeParse(jsonBody.body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Validation failed", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const grantAccount = parsed.data.grantAccount ?? null;
    // #5204: a conversion names its Xero overpayment or prepayment instead of an account.
    // #5527: a member's own money names the account it arrived in; the server checks that account is mapped.
    // #5682: a mark that an overlap was sorted in Xero names the grant and the document, and adds no credit.
    // ALP-1205: a deduction of a duplicate names the same two, and takes only that document's credit.
    const source = parsed.data.sortedInXero
      ? { sortedInXero: parsed.data.sortedInXero }
      : parsed.data.duplicateDeduction
        ? { duplicateDeduction: parsed.data.duplicateDeduction }
        : parsed.data.xeroCashCreditId
          ? { xeroCashCreditId: parsed.data.xeroCashCreditId }
          : parsed.data.ownMoneyReceiptAccount
            ? { ownMoneyReceiptAccount: parsed.data.ownMoneyReceiptAccount }
            : grantAccount && isAdminCreditGrantAccount(grantAccount) ? grantAccount : null;
    const result = await createAdminAdjustmentRequest(
      id,
      parsed.data.amountCents,
      parsed.data.description,
      session.user.id,
      parsed.data.idempotencyKey,
      source,
      getClientIp(request)
    );

    return connectionJson(
      request,
      {
        success: true,
        requestId: result.request.id,
        requestStatus: result.request.status,
        replayed: result.replayed,
        message: parsed.data.sortedInXero
          ? `Mark that ${formatCentsPlain(parsed.data.amountCents)} was sorted in Xero submitted for approval`
          : `Adjustment of ${parsed.data.amountCents > 0 ? "+" : ""}${formatCentsPlain(parsed.data.amountCents)} submitted for approval`,
      },
      CREDIT_ADJUSTMENT_REQUESTED_CONNECTION_SHAPE,
    );
  } catch (error) {
    logger.error({ err: error }, "Error creating credit adjustment");

    if (error instanceof MemberCreditValidationError) {
      return NextResponse.json(
        { error: error.message },
        {
          status:
            error.message === ADMIN_ADJUSTMENT_IDEMPOTENCY_CONFLICT ? 409 : 400,
        }
      );
    }

    return NextResponse.json(
      { error: "Failed to create adjustment" },
      { status: 500 }
    );
  }
}
