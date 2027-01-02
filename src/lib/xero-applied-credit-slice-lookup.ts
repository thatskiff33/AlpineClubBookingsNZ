/**
 * Two lookups every applied-credit reader asks of one allocation slice or one
 * credit note, said once (`INV-SSOT`): whether Xero holds the slice, and which
 * positive funding lots a note has. The allocation engine, the legacy repair, the
 * credit-note convergence and the early warning (#4220) all use them.
 */
import type { Prisma } from "@prisma/client";
import { APPLIED_CREDIT_ALLOCATION_ROLE } from "./xero-applied-credit-link-roles";
import { NOT_A_CONVERGENCE_ROW } from "./xero-credit-note-write-down";

/** The active completion link that says Xero holds a slice. */
const HELD_SLICE_LINK = {
  localModel: "MemberCreditNoteAllocation",
  xeroObjectType: "ALLOCATION",
  role: APPLIED_CREDIT_ALLOCATION_ROLE,
  active: true,
} as const;

/** Whether an active completion link says Xero holds this slice. */
export async function sliceHeldInXero(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  sliceId: string,
): Promise<boolean> {
  const link = await db.xeroObjectLink.findFirst({
    where: { ...HELD_SLICE_LINK, localId: sliceId },
    select: { id: true },
  });
  return link !== null;
}

/** The same question for many slices at once: the ids of those Xero holds. */
export async function slicesHeldInXero(
  db: Pick<Prisma.TransactionClient, "xeroObjectLink">,
  sliceIds: readonly string[],
): Promise<Set<string>> {
  if (sliceIds.length === 0) return new Set();
  const links = await db.xeroObjectLink.findMany({
    where: { ...HELD_SLICE_LINK, localId: { in: [...sliceIds] } },
    select: { localId: true },
  });
  return new Set(links.map((link) => link.localId));
}

/**
 * An opening credit (#4988, `INV-PAY-162`) is a lot only until its batch is
 * reversed: the reversal's negative row cancels it in the balance, so a booking
 * must never draw on it after.
 */
const NOT_A_REVERSED_OPENING_CREDIT = {
  OR: [{ openingCreditBatchId: null }, { openingCreditBatch: { is: { reversedAt: null } } }],
} satisfies Prisma.MemberCreditWhereInput;

/**
 * THE CREDIT-LOT PREDICATE: a member's positive credit row (stamped with a note or
 * not), never one the credit-note convergence wrote nor a reversed opening credit.
 * The allocation engine uses these lots (`gatherAppliedCreditLots`) and the early
 * warning (#4220) replays its draw over the same set.
 */
export function creditLotWhere(memberId: Prisma.MemberCreditWhereInput["memberId"]): Prisma.MemberCreditWhereInput {
  return { memberId, amountCents: { gt: 0 }, ...NOT_A_CONVERGENCE_ROW, ...NOT_A_REVERSED_OPENING_CREDIT };
}

/**
 * {@link creditLotWhere} as it stood at `asOf` (#4521, Ledger M9's history alone): the credit that existed then. An
 * opening credit reversed since, and a grant of the member's own money withdrawn since, were still lots. A withdrawal
 * marks its lot as the convergence marks its rows, but every positive row the convergence wrote names a Xero note.
 */
export function creditLotAsOfWhere(memberId: Prisma.MemberCreditWhereInput["memberId"], asOf: Date): Prisma.MemberCreditWhereInput {
  return { memberId, amountCents: { gt: 0 }, createdAt: { lte: asOf }, AND: [
    { OR: [NOT_A_CONVERGENCE_ROW, { outsideSpendConvergedAt: { gt: asOf }, xeroCreditNoteId: null }] },
    { OR: [...NOT_A_REVERSED_OPENING_CREDIT.OR, { openingCreditBatch: { is: { reversedAt: { gt: asOf } } } }] },
  ] };
}

/**
 * THE FUNDING-LOT PREDICATE: a positive credit row stamped with a Xero note (this
 * one, or any matching `xeroCreditNoteId` filter), never one the credit-note
 * convergence wrote. The lookup below, the inbound mirror, its sweep and the early
 * warning (#4220) all ask it.
 */
export function fundingLotWhere(
  xeroCreditNoteId: Prisma.MemberCreditWhereInput["xeroCreditNoteId"],
): Prisma.MemberCreditWhereInput {
  return { xeroCreditNoteId, amountCents: { gt: 0 }, ...NOT_A_CONVERGENCE_ROW };
}

/**
 * The member's positive funding lots for a credit note, at most two (the callers
 * only need to know whether there is exactly one). A row the credit-note
 * convergence wrote is never a funding lot.
 */
export async function findFundingLotsForNote(
  db: Pick<Prisma.TransactionClient, "memberCredit">,
  memberId: string,
  xeroCreditNoteId: string,
): Promise<Array<{ id: string; amountCents: number }>> {
  return db.memberCredit.findMany({
    where: { memberId, ...fundingLotWhere(xeroCreditNoteId) },
    select: { id: true, amountCents: true },
    take: 2,
  });
}
