import type { MemberMoneyOrigin, Prisma } from "@prisma/client";
import { compareOrdinal } from "@/lib/ordinal-order";
import { evidenceString } from "./application-read";
import type { CreditDeductionSlice, CreditLotSlice, CreditOfficerApproval } from "./credit-plan";
import { approvalProblems, planCreditDeduction, planCreditMergeTransfer, planCreditOutsideSpend } from "./credit-plan";
import {
  activePosting,
  creditLotBalances,
  deductionLotWhere,
  lotFacts,
  sliceOfLot,
  rowsJournaledByReversal,
  skipped,
  writeDownReversalSource,
  type CreditHistory,
  type CreditOrigin,
} from "./credit-posting";
import { slicesFromLots, slicesFromReserved, type CreditSkipReason } from "./credit-skip-rules";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { CREDIT_EVENT_KEY_PREFIX, memberMoneyEventKeys } from "./keys";
import { postMemberMoneyEvent, reverseMemberMoneyJournal } from "./post";
import type { MemberMoneyPosting } from "./store";

/**
 * M5C'S CREDIT WRITE-DOWNS AND THE MERGE TRANSFER (#4517, Ledger M5c; design R11 debit, R22, D4). The doors for
 * an officer's deduction, an outside spend and the undoing of either, and member merge's credit transfer. Like
 * `credit-posting.ts`, each checks what the store would refuse first and returns a skip reason
 * (`CREDIT_SKIP_REASONS`) instead, so the legacy credit write it follows always commits. Lots come from
 * `lotFacts` in `CREDIT_LOT_USE_ORDER`, or from the one lot the caller names (`INV-MONEY-054`).
 */

type Db = Prisma.TransactionClient;
const active = activePosting;

/**
 * R22 (#4517, M5c): credit spent in Xero outside the app, written down from the one lot the note funded.
 * Skipped (`over remaining`) when the journal holds less on that lot for this member than the write-down.
 * `afterGiveBack` is the outcome of the give-back this write-down follows (the converge releases the
 * booking's credit first): a skipped one skips it too (`unjournaled give-back`), so the journal never burns
 * credit it still holds applied to the booking.
 */
export async function postMemberCreditOutsideSpend(
  db: Db,
  context: BookingJournalContext,
  input: {
    memberId: string; memberCreditId: string; creditLotId: string; cents: number; reason: string; actorMemberId?: string | null;
    afterGiveBack?: CreditSkipReason | null; history?: CreditHistory;
  } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  if (input.afterGiveBack) return skipped("unjournaled give-back", input.memberCreditId);
  const drawn = await sliceOfLot(db, input.memberId, input.creditLotId, input.cents, input.history);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  await postMemberMoneyEvent(db, posting, planCreditOutsideSpend({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: input.origin ?? "XERO", reason: input.reason,
    actorMemberId: input.actorMemberId, slices: drawn.slices,
  }));
  return null;
}

/**
 * Which lots an officer's deduction row takes from, as `reserveNotedCreditDeduction` wrote it: a noted
 * line's own source lot, the lots that carry a converted Xero document, or the member's other lots (no
 * note, no document) in `CREDIT_LOT_USE_ORDER`.
 */
export type CreditDeductionLots =
  | { kind: "reserved"; slices: readonly CreditLotSlice[] }
  | { kind: "cash"; xeroCashCreditId: string }
  | { kind: "noteless" };

/**
 * Each slice with the account its lot's posted R11 grant debited, so the deduction reverses that identified grant
 * leg (design R11, `creditDeductionCounterpart`). A lot with no posted R11 grant (R09, a restore, never posted) has none.
 */
async function withGrantDebits(db: Db, slices: readonly CreditLotSlice[]): Promise<CreditDeductionSlice[]> {
  const events = await db.memberMoneyEvent.findMany({
    where: { eventKey: { in: slices.map((slice) => memberMoneyEventKeys.credit(slice.creditLotId)) } },
    select: { eventKey: true, kind: true, journal: { select: { lines: { where: { side: "DEBIT" }, select: { account: true, evidence: true } } } } },
  });
  const debits = new Map(events.flatMap((event) => {
    const leg = event.kind === "CREDIT_GRANT" ? event.journal?.lines.find((line) => evidenceString(line.evidence, "rule") === "R11") : undefined;
    return leg ? [[event.eventKey, leg.account] as const] : [];
  }));
  return slices.map((slice) => ({ ...slice, grantDebit: debits.get(memberMoneyEventKeys.credit(slice.creditLotId)) ?? null }));
}

/**
 * R11 debit (#4517, M5c): one row of an officer's approved deduction, written down from the lots that row
 * names (`CreditDeductionLots`) against its documented counterpart. Skipped when the journal cannot fund it.
 */
export async function postMemberCreditDeduction(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; memberCreditId: string; cents: number; lots: CreditDeductionLots; approval: CreditOfficerApproval; reason: string; history?: CreditHistory },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  if (approvalProblems(input.approval)) return skipped("incomplete approval", input.memberCreditId);
  const { lots } = input;
  const reserved = lots.kind === "reserved" ? new Map(lots.slices.map((slice) => [slice.creditLotId, slice.cents])) : null;
  const where = reserved ? { id: { in: [...reserved.keys()] } } : deductionLotWhere(null, lots.kind === "cash" ? lots.xeroCashCreditId : null);
  const facts = await lotFacts(db, input.memberId, where, input.history);
  const drawn = reserved ? slicesFromReserved(facts, reserved, input.cents) : slicesFromLots(facts, input.cents);
  if ("skip" in drawn) return skipped(drawn.skip, input.memberCreditId);
  await postMemberMoneyEvent(db, posting, planCreditDeduction({
    memberId: input.memberId, memberCreditId: input.memberCreditId, origin: "OFFICER", reason: input.reason,
    approval: input.approval, slices: await withGrantDebits(db, drawn.slices),
  }));
  return null;
}

/**
 * Which posted write-downs a reversal undoes: named rows, or every deduction row of one approval request
 * except the named ones, which must add up to `cents` (a cancelled deduction's noteless restore covers its
 * noteless and converted-document rows together, and only the journal still links those rows to the request).
 */
export type CreditWriteDowns = { memberId: string } & (
  | { rowIds: readonly string[] }
  | { approvalRequestId: string; exceptRowIds: readonly string[]; cents: number }
);

type WriteDownJournal = { rowId: string; journalId: string; reversed: boolean };

/**
 * The write-down rows' posted batches, or why they cannot be reversed for `memberId`, the member whose key the
 * caller holds: one the journal never took (`unposted write-down`), or one a member merge left naming the
 * merged-away member (`merged member`), whose key nobody holds and whose lot the merge already moved.
 */
async function writeDownJournals(db: Db, writeDowns: CreditWriteDowns): Promise<{ journals: WriteDownJournal[] } | { skip: CreditSkipReason }> {
  if ("rowIds" in writeDowns) {
    const events = await db.memberMoneyEvent.findMany({
      where: { eventKey: { in: writeDowns.rowIds.map((id) => memberMoneyEventKeys.credit(id)) } },
      select: { eventKey: true, journal: { select: { id: true, reversedBy: { select: { id: true } },
        lines: { where: { account: "MEMBER_CREDIT" }, select: { memberId: true } } } } },
    });
    const journals = new Map(events.map((event) => [event.eventKey, event.journal]));
    const found = writeDowns.rowIds.map((rowId) => ({ rowId, journal: journals.get(memberMoneyEventKeys.credit(rowId)) }));
    if (found.some((row) => !row.journal)) return { skip: "unposted write-down" };
    if (found.some((row) => row.journal!.lines.some((line) => line.memberId !== writeDowns.memberId))) return { skip: "merged member" };
    return { journals: found.map(({ rowId, journal }) => ({ rowId, journalId: journal!.id, reversed: journal!.reversedBy !== null })) };
  }
  const deductionLines = {
    account: "MEMBER_CREDIT", side: "DEBIT",
    AND: [{ evidence: { path: ["deduction"], equals: true } }, { evidence: { path: ["approval", "requestId"], equals: writeDowns.approvalRequestId } }],
  } satisfies Prisma.MemberMoneyLineWhereInput;
  const lines = await db.memberMoneyLine.findMany({
    where: { ...deductionLines, memberId: writeDowns.memberId, journal: { event: { kind: "ADJUSTMENT" } } },
    select: { amountCents: true, journal: { select: { id: true, reversedBy: { select: { id: true } }, event: { select: { eventKey: true } } } } },
  });
  const batches = new Map<string, { rowId: string; journalId: string; reversed: boolean; cents: number }>();
  for (const line of lines) {
    const rowId = line.journal.event.eventKey.slice(CREDIT_EVENT_KEY_PREFIX.length);
    if (writeDowns.exceptRowIds.includes(rowId)) continue;
    const batch = batches.get(line.journal.id) ?? { rowId, journalId: line.journal.id, reversed: line.journal.reversedBy !== null, cents: 0 };
    batch.cents += line.amountCents;
    batches.set(line.journal.id, batch);
  }
  const found = [...batches.values()].sort((a, b) => compareOrdinal(a.rowId, b.rowId));
  if (found.reduce((sum, batch) => sum + batch.cents, 0) === writeDowns.cents) return { journals: found };
  // Only the reason is left to settle (ALP-1236): does a batch of this request name a merged-away member?
  const elsewhere = await db.memberMoneyLine.findMany({
    where: {
      ...deductionLines, memberId: { not: writeDowns.memberId },
      journal: { event: { kind: "ADJUSTMENT", eventKey: { notIn: writeDowns.exceptRowIds.map((id) => memberMoneyEventKeys.credit(id)) } } },
    },
    select: { id: true }, take: 1,
  });
  return { skip: elsewhere.length > 0 ? "merged member" : "unposted write-down" };
}

/**
 * A write-down undone (#4517, M5c): the exact whole-batch reversal of each write-down's posted batch,
 * recorded against the row that undoes them (`writeDownReversalSource`). All or none: a write-down the
 * journal never took, or one naming a merged-away member, skips the lot; one already reversed is not reversed again.
 * A reversal can never return more than its write-down took.
 */
export async function postMemberCreditWriteDownReversal(
  db: Db,
  context: BookingJournalContext,
  input: { restoreRowId: string; writeDowns: CreditWriteDowns; reason: string; actorMemberId?: string | null; origin: MemberMoneyOrigin },
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting) return null;
  const found = await writeDownJournals(db, input.writeDowns);
  if ("skip" in found) return skipped(found.skip, input.restoreRowId);
  for (const journal of found.journals) {
    if (journal.reversed) continue;
    await reverseMemberMoneyJournal(db, posting, {
      reversesJournalId: journal.journalId, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId,
      source: writeDownReversalSource(input.restoreRowId, journal.rowId),
    });
  }
  return null;
}

/**
 * An outside spend Xero shows undone (#4517, M5c; design R22: "an undone spend is the exact reverse"). Reverses
 * the newest unreversed R22 batches on this lot, one lot each, only when their totals equal `cents` exactly;
 * anything else is `partial un-spend`, because a reversal is whole and must never return more than was spent.
 */
export async function postMemberCreditOutsideSpendUndo(
  db: Db,
  context: BookingJournalContext,
  input: { memberId: string; restoreRowId: string; creditLotId: string; cents: number; reason: string; history?: CreditHistory } & CreditOrigin,
): Promise<CreditSkipReason | null> {
  const posting = active(context);
  if (!posting || input.cents <= 0) return null;
  if ((await rowsJournaledByReversal(db, [input.restoreRowId])).has(input.restoreRowId)) return null;
  const lines = await db.memberMoneyLine.findMany({
    where: {
      account: "MEMBER_CREDIT", side: "DEBIT", memberId: input.memberId, creditLotId: input.creditLotId,
      evidence: { path: ["rule"], equals: "R22" },
      // An old undo looks only at what had been written down by then.
      journal: { reversedBy: null, event: { kind: "ADJUSTMENT", ...(input.history ? { effectiveAt: { lte: input.history.asOf } } : {}) } },
    },
    select: { amountCents: true, journal: { select: { id: true, event: { select: { eventKey: true, effectiveAt: true, recordedAt: true } },
      lines: { where: { account: "MEMBER_CREDIT" }, select: { id: true } } } } },
  });
  // Newest first, and by their own days where one run recorded several at once; a batch that touches another lot is
  // never part of an exact match on this one.
  const batches = lines
    .filter((line) => line.journal.lines.length === 1)
    .sort((a, b) => b.journal.event.recordedAt.getTime() - a.journal.event.recordedAt.getTime()
      || b.journal.event.effectiveAt.getTime() - a.journal.event.effectiveAt.getTime() || compareOrdinal(b.journal.id, a.journal.id));
  const chosen: { journalId: string; rowId: string }[] = [];
  let total = 0;
  for (const batch of batches) {
    if (total >= input.cents) break;
    total += batch.amountCents;
    chosen.push({ journalId: batch.journal.id, rowId: batch.journal.event.eventKey.slice(CREDIT_EVENT_KEY_PREFIX.length) });
  }
  if (total !== input.cents) return skipped("partial un-spend", input.restoreRowId);
  for (const batch of chosen) {
    await reverseMemberMoneyJournal(db, posting, {
      reversesJournalId: batch.journalId, origin: input.origin ?? "XERO", reason: input.reason,
      source: writeDownReversalSource(input.restoreRowId, batch.rowId),
    });
  }
  return null;
}

/**
 * D4 for credit (#4517, M5c): after a merge has moved the merged-away member's `MemberCredit` rows to the
 * survivor, under both members' credit-ledger keys, move what the journal still holds on each such lot to
 * the survivor, so the survivor's lot remaining equals the merged-away member's. A lot whose row did not
 * move (none here names it), or that the journal holds nothing on, stays. Applications, give-backs and
 * restores already posted stay on the merged-away member, so their bookings' per-booking nets do not move.
 */
export async function postMemberCreditMergeTransfer(
  tx: Db,
  context: BookingJournalContext,
  input: { fromMemberId: string; toMemberId: string; actorMemberId: string },
): Promise<MemberMoneyPosting | null> {
  // Merge refuses before its transaction while the journal is inactive, as for the receivable transfer.
  if (isBookingJournalInactive(context)) throw new Error("A member merge cannot post its credit transfer while the journal is inactive (#4517).");
  const posted = await tx.memberMoneyEvent.findUnique({
    where: { eventKey: memberMoneyEventKeys.mergeCredit(input.fromMemberId, input.toMemberId) }, select: { id: true },
  });
  if (posted) return null;
  const balances = await creditLotBalances(tx, { memberId: input.fromMemberId });
  const remaining = new Map([...balances].map(([creditLotId, byMember]) => [creditLotId, byMember.get(input.fromMemberId) ?? 0]));
  const held = [...remaining].filter(([, cents]) => cents > 0).map(([creditLotId]) => creditLotId);
  if (held.length === 0) return null;
  const moved = await tx.memberCredit.findMany({ where: { id: { in: held }, memberId: input.toMemberId }, select: { id: true } });
  const lots = moved.map((row) => ({ creditLotId: row.id, cents: remaining.get(row.id)! })).sort((a, b) => compareOrdinal(a.creditLotId, b.creditLotId));
  const plan = planCreditMergeTransfer({ ...input, lots });
  return plan ? postMemberMoneyEvent(tx, context, plan) : null;
}
