/**
 * The outbox's dispatch for the queue types that settle a member's credit in
 * Xero: an officer's manual credit (a grant's note, #4431, and a deduction's
 * correction, #5241, both through `xero-admin-credit-outbox.ts`) and a
 * mid-season age-up credit (#5190 PR 3). One seam, so the outbox's dispatch
 * chain (a file past its length ceiling, #4926) routes them through one arm.
 */
import { scanSpacesAdminGrantNotesAwaitingRetry } from "@/lib/admin-grant-credit-note";
import type { AgeUpCreditPayload } from "@/lib/age-up-credit-payload";
import { XERO_OUTBOX_AGE_UP_CREDIT_TYPE } from "@/lib/age-up-credit-payload";
import { createAgeUpCredit, scanSpacesAgeUpCreditsAwaitingSeasonInvoice } from "@/lib/subscription-age-up-credit";
import { isAdminCreditQueuePayload, runAdminCreditQueueOperation, type AdminCreditQueuePayload } from "@/lib/xero-admin-credit-outbox";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";

type CreditLotPayload = AdminCreditQueuePayload | AgeUpCreditPayload;

export function isCreditLotOutboxPayload(payload: { queueType: string } | null): payload is CreditLotPayload {
  return isAdminCreditQueuePayload(payload) || payload?.queueType === XERO_OUTBOX_AGE_UP_CREDIT_TYPE;
}

export async function runCreditLotOutboxOperation(
  payload: CreditLotPayload,
  syncOperation: XeroOperationClaim,
  createdByMemberId: string | null,
): Promise<void> {
  if (payload.queueType === XERO_OUTBOX_AGE_UP_CREDIT_TYPE) {
    await createAgeUpCredit({ syncOperation, payload, createdByMemberId: createdByMemberId ?? undefined });
    return;
  }
  await runAdminCreditQueueOperation(syncOperation, payload);
}

/** The grant note's and the age-up credit's waits, spaced out by the outbox scan (`scanSpacesWaitCode`). */
export function scanSpacesCreditLotWaits(now: Date) {
  return { AND: [scanSpacesAdminGrantNotesAwaitingRetry(now), scanSpacesAgeUpCreditsAwaitingSeasonInvoice(now)] };
}
