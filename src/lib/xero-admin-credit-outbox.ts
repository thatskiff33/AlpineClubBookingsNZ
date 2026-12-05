/**
 * The outbox's one branch for an officer's manual credit in Xero: a grant's credit
 * note (#4431), a deduction's correction of an existing note (#5241) and the
 * receive overpayment recording a credit of a member's own money (#5527). Kept here
 * so the queue's dispatch chain stays one branch for all three.
 */
import { XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE, type AdminCreditDeductionPayload } from "@/lib/admin-credit-deduction-payload";
import { XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE, type AdminGrantCreditNotePayload } from "@/lib/admin-grant-credit-note-payload";
import { XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE, type OwnMoneyOverpaymentPayload } from "@/lib/own-money-overpayment-payload";
import { completeAdminCreditDeductionCorrection } from "@/lib/xero-admin-credit-deduction-correction";
import { createAdminGrantCreditNote } from "@/lib/xero-admin-grant-credit-note";
import type { XeroOperationClaim } from "@/lib/xero-operation-outcome-guard";
import { createOwnMoneyOverpayment } from "@/lib/xero-own-money-overpayment";

export type AdminCreditQueuePayload = AdminGrantCreditNotePayload | AdminCreditDeductionPayload | OwnMoneyOverpaymentPayload;

const ADMIN_CREDIT_QUEUE_TYPES: readonly unknown[] = [
  XERO_OUTBOX_ADMIN_GRANT_CREDIT_NOTE_TYPE,
  XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE,
  XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE,
];

export function isAdminCreditQueuePayload(payload: { queueType?: unknown } | null | undefined): payload is AdminCreditQueuePayload {
  return ADMIN_CREDIT_QUEUE_TYPES.includes(payload?.queueType);
}

export async function runAdminCreditQueueOperation(syncOperation: XeroOperationClaim, payload: AdminCreditQueuePayload): Promise<void> {
  if (payload.queueType === XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE) {
    await completeAdminCreditDeductionCorrection({ syncOperation, payload });
  } else if (payload.queueType === XERO_OUTBOX_OWN_MONEY_OVERPAYMENT_TYPE) {
    await createOwnMoneyOverpayment({ syncOperation, payload });
  } else {
    await createAdminGrantCreditNote({ syncOperation, payload });
  }
}
