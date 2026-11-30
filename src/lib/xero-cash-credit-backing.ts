/**
 * #5204: what the app says each Xero overpayment or prepayment still backs.
 * One loader, read by the conversion's cap (`xero-cash-credit-conversion.ts`)
 * and by the finance queue's mismatch flags (`xero-cash-credit-mismatches.ts`),
 * so the two can never disagree about how much of a document is already the
 * app's (`INV-SSOT`). It reads the app's records only and never calls Xero.
 *
 * Of a document's credit, Xero still holds on the document:
 * - the free credit of every lot it backs, whichever member now holds the lot
 *   (a member merge can move one), after officers' deductions;
 * - cents a booking holds that Xero has not allocated yet (no allocation id).
 *
 * Cents allocated in Xero have left the document there. Cents on their way
 * back are neither: the return removes the whole allocation in Xero before it
 * records the removal, so for a moment Xero holds a returning slice's held and
 * returning cents while the app counts neither. A reader that must not
 * over-count waits until no slice on the document is returning
 * (`returningCents`).
 */
import type { Prisma } from "@prisma/client";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { CASH_CREDIT_DEDUCTION_WHERE } from "@/lib/xero-cash-credit-deductions";

export interface XeroCashCreditBacking {
  /** Free backed credit per member holding a lot on the document. */
  freeCentsByMember: Map<string, number>;
  /** Cents held on bookings that Xero has not allocated yet. */
  unallocatedHeldCents: number;
  /** Cents officers deducted from the document's credit; Xero was not told. */
  deductedCents: number;
  /** When a slice on the document last changed, or null with none. */
  lastSliceChangeAt: Date | null;
  /** Cents on their way back to the document after a cancel, not yet recorded as returned. */
  returningCents: number;
}

/** The cents of a document's credit that Xero should still hold on it. */
export function backedCentsXeroHolds(backing: XeroCashCreditBacking): number {
  let free = 0;
  for (const cents of backing.freeCentsByMember.values()) free += cents;
  return free + backing.unallocatedHeldCents;
}

const emptyBacking = (): XeroCashCreditBacking => ({
  freeCentsByMember: new Map(),
  unallocatedHeldCents: 0,
  deductedCents: 0,
  lastSliceChangeAt: null,
  returningCents: 0,
});

/**
 * Per document id (`XeroCashCredit.id`), what its credit backs. A document no
 * credit names maps to an empty backing.
 *
 * `allocatedSince`: a slice whose allocation was recorded at or after this
 * instant still counts as unallocated. The conversion passes the moment it
 * began reading the document from Xero, so an allocation that landed after
 * that read (and so is still in the balance it read) is never counted twice
 * as room to convert.
 */
export async function loadXeroCashCreditBacking(
  db: Prisma.TransactionClient,
  xeroCashCreditIds: readonly string[],
  options: { allocatedSince?: Date } = {},
): Promise<Map<string, XeroCashCreditBacking>> {
  const byDocument = new Map(xeroCashCreditIds.map((id) => [id, emptyBacking()] as const));
  if (xeroCashCreditIds.length === 0) return byDocument;
  const ids = [...xeroCashCreditIds];
  const owners = await db.memberCredit.findMany({
    where: { xeroCashCreditId: { in: ids }, amountCents: { gt: 0 } },
    select: { memberId: true },
    distinct: ["memberId"],
  });
  // Lots before slices: a holder the caller's keys do not cover may plan a spend
  // in between, and its cents are then counted twice (free, then held), never
  // missed. Twice only ever lowers the room to convert.
  const lots = await loadFreeCreditLots(db, owners.map((owner) => owner.memberId));
  const [slices, deductions] = await Promise.all([
    db.memberCreditCashAllocation.findMany({
      where: { xeroCashCreditId: { in: ids } },
      select: { xeroCashCreditId: true, heldCents: true, returningCents: true, xeroAllocationId: true, updatedAt: true },
    }),
    db.memberCredit.groupBy({
      by: ["xeroCashCreditId"],
      where: { ...CASH_CREDIT_DEDUCTION_WHERE, xeroCashCreditId: { in: ids } },
      _sum: { amountCents: true },
    }),
  ]);
  for (const [memberId, { lots: free }] of lots) {
    for (const lot of free) {
      const backing = lot.xeroCashCreditId ? byDocument.get(lot.xeroCashCreditId) : undefined;
      if (!backing) continue;
      backing.freeCentsByMember.set(memberId, (backing.freeCentsByMember.get(memberId) ?? 0) + lot.remainingCents);
    }
  }
  for (const slice of slices) {
    const backing = byDocument.get(slice.xeroCashCreditId);
    if (!backing) continue;
    const allocatedTooLate = options.allocatedSince !== undefined && slice.updatedAt >= options.allocatedSince;
    if (slice.xeroAllocationId === null || allocatedTooLate) backing.unallocatedHeldCents += slice.heldCents;
    backing.returningCents += slice.returningCents;
    if (!backing.lastSliceChangeAt || slice.updatedAt > backing.lastSliceChangeAt) backing.lastSliceChangeAt = slice.updatedAt;
  }
  for (const row of deductions) {
    const backing = row.xeroCashCreditId ? byDocument.get(row.xeroCashCreditId) : undefined;
    if (backing) backing.deductedCents = Math.max(0, -(row._sum.amountCents ?? 0));
  }
  return byDocument;
}
