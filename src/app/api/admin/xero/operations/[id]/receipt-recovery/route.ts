import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { parseJsonRequestBody } from "@/lib/api-json";
import { recoverOwnMoneyReceipt } from "@/lib/own-money-receipt-recovery";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { requireAdmin } from "@/lib/session-guards";
import { OwnMoneyReceiptNeedsFinanceError } from "@/lib/xero-own-money-overpayment";
import logger from "@/lib/logger";

const recoverySchema = z.object({ action: z.enum(["record-again", "withdraw"]), reason: z.string().trim().min(1).max(2000) });

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const guard = await requireAdmin({ permission: { area: "finance", level: "edit" } });
  if (!guard.ok) return guard.response;
  const body = await parseJsonRequestBody(request);
  if (!body.ok) return body.response;
  const parsed = recoverySchema.safeParse(body.body);
  if (!parsed.success) return NextResponse.json({ error: "Choose a receipt recovery action and give a reason." }, { status: 400 });
  const { id } = await params;
  try {
    await recoverOwnMoneyReceipt({ operationId: id, adminId: guard.session.user.id, ...parsed.data });
    return NextResponse.json({ ok: true, message: parsed.data.action === "withdraw" ? "The unspent credit was withdrawn." : "The receipt was checked and its replacement attempted. Refresh the operation for its result." });
  } catch (error) {
    if (error instanceof MemberCreditValidationError || error instanceof OwnMoneyReceiptNeedsFinanceError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    logger.error({ err: error, operationId: id }, "Own-money receipt recovery failed");
    return NextResponse.json({ error: "Xero could not be checked or the receipt could not be recorded. Refresh the operation before trying again." }, { status: 500 });
  }
}
