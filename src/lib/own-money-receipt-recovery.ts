import type { Prisma } from "@prisma/client";
import { createAuditLog } from "@/lib/audit";
import { writeNotelessCreditDeduction } from "@/lib/admin-credit-deduction-reserve";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { readOwnMoneyOverpaymentPayload, ownMoneyOverpaymentReference, OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE } from "@/lib/own-money-overpayment-payload";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { fillLotsInOrder } from "@/lib/xero-applied-credit-plan";
import { ownMoneyReceiptKey } from "@/lib/own-money-receipt";
import { XERO_RETRYABLE_ENDED_STATUSES } from "@/lib/xero-active-operation-statuses";
import { runningClaimTransition } from "@/lib/xero-operation-claim";
import { ownRunningClaim } from "@/lib/xero-operation-outcome-guard";
import { assertNoLiveOwnMoneyReceipts, createOwnMoneyOverpayment } from "@/lib/xero-own-money-overpayment";
import { failXeroSyncOperation } from "@/lib/xero-sync";

export type OwnMoneyReceiptRecoveryAction = "record-again" | "withdraw";

export async function recoverOwnMoneyReceipt(input: {
  operationId: string; adminId: string; action: OwnMoneyReceiptRecoveryAction; reason: string;
}): Promise<void> {
  const operation = await prisma.xeroSyncOperation.findUnique({ where: { id: input.operationId } });
  const payload = readOwnMoneyOverpaymentPayload(operation?.requestPayload);
  if (!operation || !payload || operation.queueType !== payload.queueType || operation.localModel !== "MemberCredit" || operation.localId !== payload.memberCreditId) {
    throw new MemberCreditValidationError("Own-money receipt operation not found.");
  }
  if (!XERO_RETRYABLE_ENDED_STATUSES.some(status => status === operation.status)) throw new MemberCreditValidationError("Only failed or partial receipts can be repaired.");
  const owner = await prisma.memberCredit.findUnique({ where: { id: payload.memberCreditId }, select: { memberId: true } });
  if (!owner) throw new MemberCreditValidationError("The receipt's credit was not found.");
  const startedAt = new Date();
  const claim = { id: operation.id, startedAt };
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await lockMemberCreditLedger(owner.memberId, tx);
    const lot = await tx.memberCredit.findUnique({ where: { id: payload.memberCreditId } });
    if (!lot || lot.memberId !== owner.memberId || lot.xeroCashCreditId || lot.outsideSpendConvergedAt) {
      throw new MemberCreditValidationError("This credit moved, was withdrawn or already has its receipt. Reload the page.");
    }
    const claimed = await tx.xeroSyncOperation.updateMany({
      where: { id: operation.id, status: operation.status, updatedAt: operation.updatedAt },
      data: { ...runningClaimTransition(startedAt) },
    });
    if (claimed.count !== 1) throw new MemberCreditValidationError("This receipt changed or a retry is running. Reload the page.");
  });
  try {
    await assertNoLiveOwnMoneyReceipts(payload);
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockMemberCreditLedger(owner.memberId, tx);
      const lot = await tx.memberCredit.findUnique({ where: { id: payload.memberCreditId } });
      if (!lot || lot.memberId !== owner.memberId || lot.xeroCashCreditId || lot.outsideSpendConvergedAt) {
        throw new MemberCreditValidationError("This credit changed while Xero was checked. Reload the page.");
      }
      if (input.action === "withdraw") {
        const free = (await loadFreeCreditLots(tx, [owner.memberId])).get(owner.memberId)?.lots ?? [];
        const balance = await tx.memberCredit.aggregate({ where: { memberId: owner.memberId }, _sum: { amountCents: true } });
        const unplannedSpend = Math.max(0, free.reduce((sum, item) => sum + item.remainingCents, 0) - (balance._sum.amountCents ?? 0));
        const drawn = fillLotsInOrder(free, unplannedSpend).slices;
        if (free.find(item => item.memberCreditId === lot.id)?.remainingCents !== lot.amountCents || drawn.some(slice => slice.lot.memberCreditId === lot.id)) {
          throw new MemberCreditValidationError("This credit has been spent in part. Finance must cancel or correct the booking and restore its credit before withdrawing it.");
        }
      }
      const generation = (payload.receiptGeneration ?? 1) + 1;
      const nextPayload = { ...payload, receiptGeneration: generation };
      const key = ownMoneyReceiptKey(nextPayload);
      const updated = await tx.xeroSyncOperation.updateMany({
        where: { id: operation.id, ...ownRunningClaim(claim) },
        data: input.action === "withdraw"
          ? { status: "CANCELLED", completedAt: new Date(), replayable: false, lastErrorMessage: "Credit withdrawn: the money did not arrive." }
          : { requestPayload: nextPayload, idempotencyKey: key, correlationKey: key, replayable: true },
      });
      if (updated.count !== 1) throw new MemberCreditValidationError("The receipt claim changed. Reload the page.");
      await tx.xeroObjectLink.updateMany({
        where: { localModel: "MemberCredit", localId: lot.id, active: true, role: { in: [OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE] } },
        data: { active: false },
      });
      await tx.xeroCashCredit.updateMany({
        where: { appReceiptMemberCreditId: lot.id },
        data: { appReceiptMemberCreditId: null, xeroBankTransactionId: null },
      });
      if (input.action === "withdraw") {
        const retiredAt = new Date();
        await writeNotelessCreditDeduction(tx, {
          memberId: lot.memberId, amountCents: -lot.amountCents, approvedById: input.adminId,
          description: `Own-money credit withdrawn: ${input.reason}`, retiredAt,
        });
        await tx.memberCredit.update({ where: { id: lot.id }, data: { outsideSpendConvergedAt: retiredAt, approvalRequestId: null } });
      }
      await createAuditLog({
        action: input.action === "withdraw" ? "member.credit.receipt.withdraw" : "member.credit.receipt.record_again",
        category: "payment", entityType: "MemberCredit", entityId: lot.id,
        memberId: input.adminId, targetId: lot.memberId, details: input.reason,
        metadata: { operationId: operation.id, approvalRequestId: lot.approvalRequestId, memberCreditId: lot.id, previousReference: ownMoneyOverpaymentReference(lot.id, payload.receiptGeneration),
          ...(input.action === "record-again" ? { nextReference: ownMoneyOverpaymentReference(lot.id, generation) } : {}) },
      }, tx);
    });
    if (input.action === "record-again") await createOwnMoneyOverpayment({ syncOperation: claim, payload: { ...payload, receiptGeneration: (payload.receiptGeneration ?? 1) + 1 } });
  } catch (error) {
    await failXeroSyncOperation(claim, error);
    throw error;
  }
}
