import type { CreditType } from "@prisma/client";
import { isCancellationCreditRestoreRow } from "../../member-credit-booking-rows";
import { creditNoteWriteDownDescription } from "../../xero-credit-note-write-down";

/**
 * What kind of credit row a missing event belongs to. `officer-grant` is an approved positive adjustment
 * (goodwill, own money or a converted Xero document), `write-down` any negative row that is not an
 * application (a deduction, an outside spend, an own-money withdrawal), and `write-down-reversal` a positive
 * adjustment no officer approved (a cancelled deduction, an undone outside spend).
 */
export type CreditRowClass =
  | "opening" | "age-up" | "grant" | "application" | "give-back" | "restore"
  | "officer-grant" | "write-down" | "write-down-reversal";

export interface CensusRow {
  id: string;
  memberId: string;
  amountCents: number;
  type: CreditType;
  description: string;
  openingCreditBatchId: string | null;
  restoredFromBookingId: string | null;
  approvalRequestId: string | null;
  appliedToBookingId: string | null;
  sourceBookingId: string | null;
  outsideSpendConvergedAt: Date | null;
  requestedById: string | null;
  approvedById: string | null;
  xeroCreditNoteId: string | null;
  xeroCashCreditId: string | null;
  deductionCorrectionLine: { sourceMemberCreditId: string } | null;
  ageUpAdjustment: { id: string } | null;
}

export function convergencePairKey(row: CensusRow): string | null {
  if (!row.outsideSpendConvergedAt) return null;
  const release = row.type === "BOOKING_APPLIED" && row.amountCents > 0 && row.appliedToBookingId;
  if (!release && !(row.type === "ADMIN_ADJUSTMENT" && row.amountCents < 0)) return null;
  return JSON.stringify([row.memberId, row.outsideSpendConvergedAt, Math.abs(row.amountCents),
    release ? creditNoteWriteDownDescription(release) : row.description]);
}

/**
 * A positive adjustment no officer requested: an undone outside spend or a noted deduction's restore (marked,
 * `outsideSpendConvergedAt`), or a noteless deduction's restore (the cancelling officer alone, no request).
 */
function isWriteDownReversalRow(row: CensusRow): boolean {
  if (row.requestedById !== null || row.approvalRequestId !== null) return false;
  return row.outsideSpendConvergedAt !== null || row.approvedById !== null;
}

export function creditRowClass(row: CensusRow): CreditRowClass {
  if (row.ageUpAdjustment) return "age-up";
  if (row.openingCreditBatchId) return "opening";
  if (isCancellationCreditRestoreRow(row)) return "restore";
  if (row.type === "BOOKING_APPLIED") return row.amountCents > 0 ? "give-back" : "application";
  if (row.type === "ADMIN_ADJUSTMENT" && row.amountCents > 0) return isWriteDownReversalRow(row) ? "write-down-reversal" : "officer-grant";
  if (row.amountCents < 0) return "write-down";
  return "grant";
}
