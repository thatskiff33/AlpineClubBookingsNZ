import { asRecord, readString } from "@/lib/xero-json";

export const XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE = "ADMIN_CREDIT_DEDUCTION_CORRECTION" as const;
export interface AdminCreditDeductionPayload {
  queueType: typeof XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE;
  correctionId: string;
}
export function buildAdminCreditDeductionPayload(input: { correctionId: string }): AdminCreditDeductionPayload {
  return { queueType: XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE, correctionId: input.correctionId };
}
export function readAdminCreditDeductionPayload(value: unknown): AdminCreditDeductionPayload | null {
  const row = asRecord(value);
  const correctionId = row && readString(row.correctionId);
  return row?.queueType === XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE && correctionId
    ? buildAdminCreditDeductionPayload({ correctionId }) : null;
}
/** The one outbox operation that corrects Xero for this deduction. */
export function adminCreditDeductionOperationWhere(correctionId: string) {
  return { localModel: "AdminCreditDeductionCorrection", localId: correctionId, queueType: XERO_OUTBOX_ADMIN_CREDIT_DEDUCTION_CORRECTION_TYPE } as const;
}
/** What the row that gives a cancelled deduction's credit back says. M9's history finds the deduction by it (#4521). */
export const creditDeductionCancelledDescription = (requestDescription: string): string => `Credit deduction cancelled: ${requestDescription}`;
/** A deduction's cents with no Xero note: all the request took, less each noted line. They need no correction (`INV-SSOT`). */
export const deductionNotelessCents = (request: { amountCents: number }, lines: ReadonlyArray<{ amountCents: number }>): number =>
  -request.amountCents - lines.reduce((sum, line) => sum + line.amountCents, 0);
/**
 * What a cancelled deduction gives back as credit with no Xero note. Nothing
 * once a line was corrected: noteless cents need nothing from Xero, so a part cancel leaves them deducted (#5551). One
 * rule for the cancel and M9's history (`INV-SSOT`).
 */
export const cancelledDeductionNotelessCents = (request: { amountCents: number }, lines: ReadonlyArray<{ amountCents: number; completedAt: Date | null }>): number =>
  lines.some((line) => line.completedAt !== null) ? 0 : deductionNotelessCents(request, lines);
/** Immutable identifiers keep a lost reply discoverable even if an officer renumbers the note. */
export function adminCreditDeductionReference(requestId: string, noteId: string): string {
  return `Credit deduction ${requestId} / ${noteId}`;
}
