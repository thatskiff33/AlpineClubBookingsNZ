/**
 * The applied-credit engine's last write (#1620): stamping a booking's
 * `BOOKING_APPLIED` rows as allocated in Xero once every allocation is in
 * place. Split from `xero-applied-credit-allocation.ts` so the engine stays
 * within its size budget; the engine alone decides WHEN to stamp.
 */
import { CreditType } from "@prisma/client";
import { lockMemberCreditLedger } from "./member-credit";
import { prisma } from "./prisma";
import { UNSTAMPED_APPLIED_CREDIT } from "./xero-applied-credit-ledger-state";

type AppliedCreditStamp = { xeroCreditNoteId: string } | { xeroCashCreditId: string };

/**
 * What the rows are stamped with: a credit note that covered the booking, or
 * (#5204) with no note at all, the overpayment or prepayment that did.
 */
export function appliedCreditStamp(
  representativeNoteId: string | null | undefined,
  cashSlices: readonly { xeroCashCreditId: string }[],
): AppliedCreditStamp | null {
  if (representativeNoteId) return { xeroCreditNoteId: representativeNoteId };
  return cashSlices[0] ? { xeroCashCreditId: cashSlices[0].xeroCashCreditId } : null;
}

export async function stampAppliedCreditAllocated(
  bookingId: string,
  creditLedgerMemberId: string | null,
  stamp: AppliedCreditStamp,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // #3369: applied credit is a MEMBER ledger entry, so an organisation-owned
    // booking has no ledger to lock and cannot reach this worker with credit
    // applied. A null key would degenerate to a shared advisory key, which is
    // an `INV-LOCK` hazard visible only under concurrency.
    if (creditLedgerMemberId) {
      await lockMemberCreditLedger(creditLedgerMemberId, tx);
    }
    await tx.memberCredit.updateMany({
      where: {
        appliedToBookingId: bookingId,
        type: CreditType.BOOKING_APPLIED,
        ...UNSTAMPED_APPLIED_CREDIT,
      },
      // Written out, so the credit-row census can read that only a stamp changes, never a row's money.
      data: {
        xeroCreditNoteId: "xeroCreditNoteId" in stamp ? stamp.xeroCreditNoteId : undefined,
        xeroCashCreditId: "xeroCashCreditId" in stamp ? stamp.xeroCashCreditId : undefined,
      },
    });
  });
}
