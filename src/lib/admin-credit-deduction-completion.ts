import type { Prisma } from "@prisma/client";
import { creditDeductedDisclosureText } from "@/lib/admin-credit-deduction-reserve";
import { createAuditLog } from "@/lib/audit";
import type { ClubFormat } from "@/lib/club-format";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

/**
 * What a deduction correction leaves behind once its corrected lines are final:
 * a link to each correction invoice in Xero, and the member's own notice of the
 * cents taken. The worker writes it when every line is corrected, a cancel when
 * some were (#5551). The caller holds the member's credit-ledger key and has won
 * the guarded move to COMPLETED in `tx`, so it is written once.
 */
export async function recordDeductionCorrectionCompleted(
  tx: Prisma.TransactionClient,
  input: {
    correctionId: string;
    requestId: string;
    memberId: string;
    /** The corrected lines only. */
    lines: readonly { xeroInvoiceId: string | null }[];
    /** The cents that stay deducted, and the officer's reason. */
    deducted: { amountCents: number; description: string };
    /** The officers' own sentence for the row. */
    details: string;
    format: ClubFormat;
  },
): Promise<void> {
  for (const line of input.lines) {
    if (line.xeroInvoiceId) await upsertXeroObjectLink({
      localModel: "AdminCreditDeductionCorrection", localId: input.correctionId,
      xeroObjectType: "INVOICE", xeroObjectId: line.xeroInvoiceId,
      role: "CREDIT_DEDUCTION_CORRECTION",
    }, { store: tx });
  }
  // Read again here (ALP-1236): the approving officer's own record can be merged away during the Xero calls.
  const approved = await tx.adminCreditDeductionCorrection.findUnique({ where: { id: input.correctionId }, select: { request: { select: { reviewedById: true } } } });
  await createAuditLog({
    action: "member.credit.deduction.xero_correction.complete", category: "payment",
    entityType: "AdminCreditAdjustmentRequest", entityId: input.requestId,
    targetId: input.memberId, memberId: approved?.request.reviewedById ?? undefined,
    details: input.details,
    memberDisclosure: { visibility: "member-facing", text: creditDeductedDisclosureText(input.deducted, input.format) },
  }, tx);
}
