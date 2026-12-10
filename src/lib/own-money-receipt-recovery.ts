import type { Prisma } from "@prisma/client";
import { createAuditLog } from "@/lib/audit";
import { OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, OWN_MONEY_RECEIPT_AUDIT_ACTION } from "@/lib/admin-credit-grant-account";
import { writeNotelessCreditDeduction } from "@/lib/admin-credit-deduction-reserve";
import { lockMemberCreditLedger } from "@/lib/member-credit";
import { postMemberCreditGrantReversal, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { readOwnMoneyOverpaymentPayload, ownMoneyOverpaymentReference, OWN_MONEY_RECEIPT_BANK_TRANSACTION_ROLE, OWN_MONEY_RECEIPT_OVERPAYMENT_ROLE } from "@/lib/own-money-overpayment-payload";
import { MemberCreditValidationError } from "@/lib/policies/member-credit";
import { prisma } from "@/lib/prisma";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { fillLotsInOrder } from "@/lib/xero-applied-credit-plan";
import { engineDrawCentsByMember } from "@/lib/xero-credit-note-spent-outside-flag";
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
  // Until the repair's transaction commits nothing is written, so a refusal puts
  // the row back as it was (its status and message are what finance needs).
  let committed = false;
  try {
    await assertNoLiveOwnMoneyReceipts(payload);
    // #4517 (M5c): a withdrawal reverses the lot's R11 grant; the context is resolved before the transaction (`INV-LOCK-004`).
    const journal = input.action === "withdraw" ? await resolveBookingMoneyPostingContext() : null;
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockMemberCreditLedger(owner.memberId, tx);
      const lot = await tx.memberCredit.findUnique({ where: { id: payload.memberCreditId } });
      if (!lot || lot.memberId !== owner.memberId || lot.xeroCashCreditId || lot.outsideSpendConvergedAt) {
        throw new MemberCreditValidationError("This credit changed while Xero was checked. Reload the page.");
      }
      if (input.action === "withdraw") {
        // The engine's own view: free lots after every slice, and what it will still draw
        // for bookings no slice covers yet (a cancel that settled a booking draws nothing).
        const free = (await loadFreeCreditLots(tx, [owner.memberId])).get(owner.memberId)?.lots ?? [];
        const toDraw = (await engineDrawCentsByMember(tx, [owner.memberId])).get(owner.memberId) ?? 0;
        const drawn = fillLotsInOrder(free, toDraw).slices;
        if (free.find(item => item.memberCreditId === lot.id)?.remainingCents !== lot.amountCents || drawn.some(slice => slice.lot.memberCreditId === lot.id)) {
          throw new MemberCreditValidationError("This credit has been spent in part. Finance must cancel or correct the booking and restore its credit before withdrawing it.");
        }
      }
      const retiredAt = new Date();
      if (input.action === "withdraw") {
        // Claim the lot first: a merge takes no credit-ledger key, so a lot that moved
        // since the read above is a lost claim, and a lost claim writes nothing.
        const lotClaim = await tx.memberCredit.updateMany({
          where: { id: lot.id, memberId: owner.memberId, xeroCashCreditId: null, outsideSpendConvergedAt: null },
          data: { outsideSpendConvergedAt: retiredAt, approvalRequestId: null },
        });
        if (lotClaim.count !== 1) throw new MemberCreditValidationError("This credit changed while Xero was checked. Reload the page.");
      }
      const generation = (payload.receiptGeneration ?? 1) + 1;
      const nextPayload = { ...payload, receiptGeneration: generation };
      const key = ownMoneyReceiptKey(nextPayload);
      const where = { id: operation.id, ...ownRunningClaim(claim) };
      const updated = input.action === "withdraw"
        ? await tx.xeroSyncOperation.updateMany({ where, data: { status: "CANCELLED", completedAt: retiredAt, replayable: false, lastErrorMessage: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION } })
        : await tx.xeroSyncOperation.updateMany({ where, data: { requestPayload: nextPayload, idempotencyKey: key, correlationKey: key, replayable: true } });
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
        const withdrawal = await writeNotelessCreditDeduction(tx, {
          memberId: owner.memberId, amountCents: -lot.amountCents, approvedById: input.adminId,
          description: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, retiredAt,
        });
        // Skipped, never refused, unless the journal still holds the whole lot for this member.
        if (journal) await postMemberCreditGrantReversal(tx, journal, {
          memberCreditId: lot.id, reason: OWN_MONEY_CREDIT_WITHDRAWN_DESCRIPTION, actorMemberId: input.adminId, origin: "OFFICER",
          withdrawnBy: { memberId: owner.memberId, rowId: withdrawal.id },
        });
      }
      await createAuditLog({
        action: OWN_MONEY_RECEIPT_AUDIT_ACTION[input.action],
        category: "payment", entityType: "MemberCredit", entityId: lot.id,
        memberId: input.adminId, targetId: owner.memberId, details: input.reason,
        metadata: { operationId: operation.id, approvalRequestId: lot.approvalRequestId, memberCreditId: lot.id, previousReference: ownMoneyOverpaymentReference(lot.id, payload.receiptGeneration),
          ...(input.action === "record-again" ? { nextReference: ownMoneyOverpaymentReference(lot.id, generation) } : {}) },
      }, tx);
    });
    committed = true;
    if (input.action === "record-again") await createOwnMoneyOverpayment({ syncOperation: claim, payload: { ...payload, receiptGeneration: (payload.receiptGeneration ?? 1) + 1 } });
  } catch (error) {
    if (!committed) {
      await prisma.xeroSyncOperation.updateMany({
        where: { id: operation.id, ...ownRunningClaim(claim) },
        data: {
          // Only the two statuses the claim took it from: never PENDING (#5228) or SUCCEEDED.
          status: operation.status === "PARTIAL" ? "PARTIAL" : "FAILED", startedAt: operation.startedAt, completedAt: operation.completedAt,
          lastErrorCode: operation.lastErrorCode, lastErrorMessage: operation.lastErrorMessage,
        },
      }).catch(() => failXeroSyncOperation(claim, error));
      throw error;
    }
    await failXeroSyncOperation(claim, error);
    throw error;
  }
}
