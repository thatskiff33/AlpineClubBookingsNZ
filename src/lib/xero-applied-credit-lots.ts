/**
 * THE ONE LOADER OF A MEMBER'S CREDIT LOTS AS THE ALLOCATION ENGINE USES THEM
 * (#1620, #4219, #4220; `INV-SSOT`, `INV-PAY-127`). The engine's
 * `gatherAppliedCreditLots` reads one member's lots here, and the early warning
 * (`xero-credit-note-spent-outside-flag.ts`) reads many members' at once to replay
 * the engine's draw. Both see the same rows, in the same order, with the same
 * slices and write-downs taken off (`freeCreditLots`).
 */
import type { Prisma } from "@prisma/client";
import { CREDIT_LOT_USE_ORDER, freeCreditLots, type FreeCreditLots } from "./xero-applied-credit-plan";
import { creditLotWhere } from "./xero-applied-credit-slice-lookup";
import { writtenDownCentsByMemberAndNote } from "./xero-credit-note-write-down";
import { cashCentsDrawnByLot } from "./xero-cash-credit-slices";
import { deductedCentsByMemberAndCashCredit } from "./xero-cash-credit-deductions";
import { notelessDeductedCentsByMember } from "./admin-credit-noteless-deductions";

/** A member's lots, each with its free credit, where their noteless deductions landed, and their net write-down per note. */
export interface MemberFreeCreditLots extends FreeCreditLots {
  writtenDownByNote: Map<string, number>;
}

/**
 * Per member: every positive lot that is not a convergence row, in
 * `CREDIT_LOT_USE_ORDER` (oldest first, ties by `id`), with its free credit - the
 * amount less the slices other bookings drew from it (credit-note slices, and
 * #5204's overpayment slices held or on their way back, and the cents a
 * restoration handed back to one), less its note's net write-down, and less
 * what an officer deducted of its document's credit (#5204).
 * `exceptBookingId` sets that booking's own slices aside (its overpayment cents
 * on their way back stay counted): the engine's retry re-plans the booking's
 * whole applied amount, so counting its own committed slices would read its
 * lots as consumed (see `gatherAppliedCreditLots`). Ten reads at most, whatever the
 * number of members. A member with no lot maps to empty lists.
 */
export async function loadFreeCreditLots(
  db: Prisma.TransactionClient,
  memberIds: readonly string[],
  options: { exceptBookingId?: string } = {},
): Promise<Map<string, MemberFreeCreditLots>> {
  const byMember = new Map<string, MemberFreeCreditLots>();
  if (memberIds.length === 0) return byMember;
  const positiveLots = await db.memberCredit.findMany({
    where: creditLotWhere({ in: [...memberIds] }),
    // `type` and `openingCreditBatchId` are read for the mint's account mapping
    // (#2717, #4988) — see `mintSliceMappingKey`. Blue/green runtime-prep: name
    // only what is read.
    // #5204: `xeroCashCreditId` decides that a lot is spent from its overpayment, never minted.
    select: { id: true, memberId: true, amountCents: true, type: true, xeroCreditNoteId: true, openingCreditBatchId: true, xeroCashCreditId: true },
    orderBy: [...CREDIT_LOT_USE_ORDER],
  });

  const allocated = await db.memberCreditNoteAllocation.groupBy({
    by: ["memberCreditId"],
    where: {
      memberCreditId: { in: positiveLots.map((l) => l.id) },
      ...(options.exceptBookingId === undefined ? {} : { appliedToBookingId: { not: options.exceptBookingId } }),
    },
    _sum: { amountCents: true },
  });
  const allocatedById = new Map(allocated.map((a) => [a.memberCreditId, a._sum.amountCents ?? 0]));
  // #5204: and what each row gave to overpayment slices, or handed back to one.
  const cashDrawn = await cashCentsDrawnByLot(db, positiveLots.map((l) => l.id), options);
  for (const [id, cents] of cashDrawn) allocatedById.set(id, (allocatedById.get(id) ?? 0) + cents);

  // #4219: credit written down because its note was used outside the app is gone.
  const writtenDown = await writtenDownCentsByMemberAndNote(
    db,
    [...memberIds],
    [...new Set(positiveLots.flatMap((l) => (l.xeroCreditNoteId ? [l.xeroCreditNoteId] : [])))],
  );
  const backedLots = positiveLots.filter((l) => l.xeroCashCreditId);
  const unbackedLots = positiveLots.filter((l) => !l.xeroCashCreditId && !l.xeroCreditNoteId);
  const [deducted, notelessDeducted] = await Promise.all([
    deductedCentsByMemberAndCashCredit(db, [...new Set(backedLots.map((l) => l.memberId))]),
    notelessDeductedCentsByMember(db, [...new Set(unbackedLots.map((l) => l.memberId))]),
  ]);
  // The retried booking's own cents on a lot a deduction can write down (held overpayment cents,
  // and its slices of an unbacked lot), so the deduction is placed there as everywhere else.
  const retried = options.exceptBookingId;
  const [heldAside, slicedAside] = retried === undefined ? [[], []] : await Promise.all([
    backedLots.length === 0 ? [] : db.memberCreditCashAllocation.groupBy({
      by: ["memberCreditId"],
      where: { memberCreditId: { in: backedLots.map((l) => l.id) }, appliedToBookingId: retried },
      _sum: { heldCents: true },
    }),
    unbackedLots.length === 0 ? [] : db.memberCreditNoteAllocation.groupBy({
      by: ["memberCreditId"],
      where: { memberCreditId: { in: unbackedLots.map((l) => l.id) }, appliedToBookingId: retried },
      _sum: { amountCents: true },
    }),
  ]);
  const setAsideByLotId = new Map<string, number>([
    ...heldAside.map((row) => [row.memberCreditId, row._sum.heldCents ?? 0] as const),
    ...slicedAside.map((row) => [row.memberCreditId, row._sum.amountCents ?? 0] as const),
  ]);
  for (const memberId of memberIds) {
    const writtenDownByNote = writtenDown.get(memberId) ?? new Map<string, number>();
    const own = positiveLots.filter((lot) => lot.memberId === memberId);
    byMember.set(memberId, {
      ...freeCreditLots(own, allocatedById, writtenDownByNote, {
        deductedByCashCredit: deducted.get(memberId),
        notelessDeductedCents: notelessDeducted.get(memberId) ?? 0,
        setAsideByLotId,
      }),
      writtenDownByNote,
    });
  }
  return byMember;
}
