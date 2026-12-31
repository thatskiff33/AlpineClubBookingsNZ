/**
 * WHICH CREDIT AN ALLOCATION CAME FROM (`INV-PAY-196`, `INV-SSOT`): when Xero shows
 * one credit note allocated to a booking at an amount, this says what each of the
 * member's credit lots gives to it. The note's own slices on the booking are the
 * record. The app makes one note for a booking out of several lots that have none
 * (`mintAppliedCreditRemainderNote`), and those lots never carry its id, so a lot's
 * stamp cannot answer.
 *
 * Reads only, under the member's credit-ledger key its caller holds. The slices and
 * their Xero links are written by `xero-applied-credit-allocation-repair.ts`.
 */
import { CreditType, type Prisma } from "@prisma/client";
import { assertMintSlicesWaitForAdminGrantNotes } from "@/lib/admin-grant-credit-note";
import type { ClubFormat } from "@/lib/club-format";
import { cancellationCreditRestoreWhere } from "@/lib/member-credit-booking-rows";
import { assertPlannedLotsHaveReceipts } from "@/lib/own-money-receipt";
import { formatCents } from "@/lib/utils";
import { loadFreeCreditLots } from "@/lib/xero-applied-credit-lots";
import { type AppliedCreditLot, fillLotsInOrder, releaseNewestSlicesFirst } from "@/lib/xero-applied-credit-plan";
import { findFundingLotsForNote } from "@/lib/xero-applied-credit-slice-lookup";

/** One stored slice: what one lot gives a booking through one credit note. */
export interface CreditNoteSlice {
  id: string;
  memberCreditId: string;
  xeroCreditNoteId: string;
  amountCents: number;
  createdAt: Date;
}

/** What one lot gives the note after the sync, beside its stored slice where it has one. */
export interface NoteShare {
  memberCreditId: string;
  current: CreditNoteSlice | null;
  amountCents: number;
}

interface NoteTarget {
  bookingId: string;
  /** Whose credit ledger the caller holds locked. */
  memberId: string;
  xeroCreditNoteId: string;
  /** The cents Xero shows of the note on the booking. */
  targetCents: number;
  /** Every note slice on the booking, this note's and any other's. */
  bookingSlices: readonly CreditNoteSlice[];
  /** The app made this note out of the member's lots (`bookingOfMembersRemainderNote`). */
  minted: boolean;
  format: ClubFormat;
}

/**
 * The note's amount shared over the member's lots. The same total moves nothing. A
 * cut comes off the newest slice first, as the app's own give-back does. A rise fills
 * the oldest lot first, up to its free cents, and is refused whole where they fall short.
 */
export async function shareNoteTarget(db: Prisma.TransactionClient, target: NoteTarget): Promise<NoteShare[]> {
  const slices = target.bookingSlices.filter((slice) => slice.xeroCreditNoteId === target.xeroCreditNoteId);
  await assertSlicesAreTheMembers(db, target, slices);
  const recordedCents = slices.reduce((sum, slice) => sum + slice.amountCents, 0);
  const riseCents = target.targetCents - recordedCents;
  if (riseCents === 0) return slices.map((slice) => ({ memberCreditId: slice.memberCreditId, current: slice, amountCents: slice.amountCents }));
  if (riseCents < 0) {
    const heldAfter = releaseNewestSlicesFirst(slices, -riseCents);
    return slices.map((slice) => ({ memberCreditId: slice.memberCreditId, current: slice, amountCents: heldAfter.get(slice.id) ?? slice.amountCents }));
  }

  const lots = await lotsARiseMayDraw(db, target, slices);
  const { slices: drawn, outstanding } = fillLotsInOrder(lots, riseCents);
  if (outstanding > 0) {
    throw new Error(
      `Cannot repair applied credit note ${target.xeroCreditNoteId} for booking ${target.bookingId}: Xero allocates ${formatCents(riseCents, target.format)} more of it than is recorded, which exceeds remaining funding lot ${formatCents(riseCents - outstanding, target.format)}`,
    );
  }
  if (target.minted) {
    // A lot waiting for a document of its own is never spent through another note: the mint waits for it too.
    const drawnLots = drawn.map(({ lot }) => ({ memberCreditId: lot.memberCreditId }));
    await assertPlannedLotsHaveReceipts(db, drawnLots);
    await assertMintSlicesWaitForAdminGrantNotes(drawnLots, db);
  }
  const drawnCents = new Map(drawn.map(({ lot, amountCents }) => [lot.memberCreditId, amountCents]));
  const held = new Set(slices.map((slice) => slice.memberCreditId));
  return [
    ...slices.map((slice) => ({ memberCreditId: slice.memberCreditId, current: slice, amountCents: slice.amountCents + (drawnCents.get(slice.memberCreditId) ?? 0) })),
    ...drawn.filter(({ lot }) => !held.has(lot.memberCreditId)).map(({ lot, amountCents }) => ({ memberCreditId: lot.memberCreditId, current: null, amountCents })),
  ];
}

/**
 * Every slice's lot is this member's, and where it is stamped, with this note. A lot
 * the app made the note from had no note then, and its own may have been raised since
 * (a queued refund note), so there the slice alone is the record.
 */
async function assertSlicesAreTheMembers(db: Prisma.TransactionClient, target: NoteTarget, slices: readonly CreditNoteSlice[]): Promise<void> {
  if (slices.length === 0) return;
  const lots = new Map(
    (await db.memberCredit.findMany({
      where: { id: { in: slices.map((slice) => slice.memberCreditId) } },
      select: { id: true, memberId: true, xeroCreditNoteId: true },
    })).map((lot) => [lot.id, lot]),
  );
  for (const slice of slices) {
    const lot = lots.get(slice.memberCreditId);
    if (!lot || lot.memberId !== target.memberId || (!target.minted && lot.xeroCreditNoteId !== null && lot.xeroCreditNoteId !== target.xeroCreditNoteId)) {
      throw new Error(`Applied-credit allocation slice ${slice.id} has invalid funding provenance`);
    }
  }
}

/**
 * The lots a rise may draw, oldest first, each with its free cents
 * (`loadFreeCreditLots`, which takes off what every booking has drawn).
 *
 * A note the app made: the member's lots with no note and no overpayment. Never a
 * `BOOKING_APPLIED` row, which is a booking's own entry and not credit granted; never
 * the row that gave this booking's credit back when it was cancelled; and never a lot
 * another note already draws for this booking, which holds one slice per lot.
 *
 * Any other note: the lots its slices here draw, or its one funding lot.
 */
async function lotsARiseMayDraw(db: Prisma.TransactionClient, target: NoteTarget, slices: readonly CreditNoteSlice[]): Promise<AppliedCreditLot[]> {
  const { bookingId, memberId, xeroCreditNoteId } = target;
  const free = (await loadFreeCreditLots(db, [memberId])).get(memberId)?.lots ?? [];
  if (!target.minted) {
    const own = new Set(slices.length > 0 ? slices.map((slice) => slice.memberCreditId) : [(await findUniqueFundingLot(db, memberId, xeroCreditNoteId)).id]);
    return free.filter((lot) => own.has(lot.memberCreditId));
  }
  const givenBack = await db.memberCredit.findMany({ where: { memberId, ...cancellationCreditRestoreWhere(bookingId) }, select: { id: true } });
  const barred = new Set([
    ...givenBack.map((row) => row.id),
    ...target.bookingSlices.filter((slice) => slice.xeroCreditNoteId !== xeroCreditNoteId).map((slice) => slice.memberCreditId),
  ]);
  return free.filter(
    (lot) => lot.xeroCreditNoteId === null && lot.xeroCashCreditId === null && lot.creditType !== CreditType.BOOKING_APPLIED && !barred.has(lot.memberCreditId),
  );
}

/** The one positive lot stamped with the note, or a refusal. */
export async function findUniqueFundingLot(db: Prisma.TransactionClient, memberId: string, xeroCreditNoteId: string) {
  const lots = await findFundingLotsForNote(db, memberId, xeroCreditNoteId);
  // "Exactly one positive funding lot" said as a first with no rest, so the
  // lot this returns is a value the check already holds (#2800).
  const [lot, ...extraLots] = lots;
  if (lot === undefined || extraLots.length > 0) {
    throw new Error(`Cannot repair applied credit note ${xeroCreditNoteId}: expected one positive funding lot, found ${lots.length}`);
  }
  return lot;
}
