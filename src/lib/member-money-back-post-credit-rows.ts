import "server-only";

/**
 * ONE OLD CREDIT ROW, ONE CALL OF THE LIVE CREDIT DOOR (#4521, Ledger M9 part 3): which door each `MemberCredit` row
 * takes, with what its own records say of it, on its own day.
 *
 *   opening credit, age-up, approved grant   R11
 *   credit issued by a booking               R09
 *   spent on a booking, given back, restored R10
 *   an officer's deduction                   R11 debit; cancelled, its exact reversal
 *   spent in Xero outside the app            R22; undone, its exact reversal
 *
 * NEVER GUESSED. The app never stored which grant a spend drew on, so a spend takes the oldest credit that existed that
 * day, as the live door does. Anything else a row needs and no record says leaves it out with the door's own reason
 * (`CREDIT_SKIP_REASONS`): who approved it, where the money arrived, which of two deductions was cancelled.
 *
 * WHAT A ROW LEFT OUT TOOK IS HELD. $100.00 given, $60.00 spent on a booking that cannot be proved, then $40.00 on one
 * that can: the $40.00 takes what the $60.00 left. Were the $60.00 not held, a later spend could take it from an older
 * grant, and the left-out spend could then never post.
 */
import type { Prisma } from "@prisma/client";

import { splitCorrectionLines } from "@/lib/admin-credit-deduction-lines";
import { cancelledDeductionNotelessCents, creditDeductionCancelledDescription } from "@/lib/admin-credit-deduction-payload";
import { approvedGrantFunding } from "@/lib/admin-credit-grant-account";
import { bookingIdOfCreditRow, isCancellationCreditRestoreRow, restoredBookingIdOf } from "@/lib/member-credit-booking-rows";
import { memberMoneyEventKeys } from "@/lib/member-money";
import {
  CREDIT_ROW_SELECT,
  creditDeductionLotWhere,
  creditRowClass,
  creditRowsInUseOrder,
  journalOnDay,
  pairReversedGrants,
  postMemberCreditApplication,
  postMemberCreditDeduction,
  postMemberCreditGiveBack,
  postMemberCreditGrant,
  postMemberCreditGrantReversal,
  postMemberCreditOutsideSpend,
  postMemberCreditOutsideSpendUndo,
  postMemberCreditRestore,
  postMemberCreditWriteDownReversal,
  readCreditLots,
  signedCredit,
  type CreditDeductionLots,
  type CreditHistory,
  type CreditLot,
  type CreditRowClass,
  type CreditSkipReason,
} from "@/lib/member-money/doors";
import type { TrialContext } from "@/lib/member-money-back-post-booking";
import type { TrialCreditRow } from "@/lib/member-money-back-post-credit-report";
import { fundingLotWhere } from "@/lib/xero-applied-credit-slice-lookup";
import { convergePairKey, CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION } from "@/lib/xero-credit-note-write-down";

type Tx = Prisma.TransactionClient;

const REQUEST = { select: { id: true, requestedById: true, description: true, amountCents: true, grantAccount: true, ownMoneyReceiptAccount: true, xeroCashCreditId: true } } as const;
const HISTORY_ROW_SELECT = { ...CREDIT_ROW_SELECT, approvalRequest: REQUEST, deductionCorrectionLine: { select: { correction: { select: { request: REQUEST } } } } } as const satisfies Prisma.MemberCreditSelect;
export type HistoryRow = Prisma.MemberCreditGetPayload<{ select: typeof HISTORY_ROW_SELECT }>;
type ApprovalRequest = NonNullable<HistoryRow["approvalRequest"]>;

/** The booking a row belongs to, whichever of its links names it; null for a grant or a deduction. */
export const bookingOfRow = (row: HistoryRow): string | null => (isCancellationCreditRestoreRow(row) ? restoredBookingIdOf(row) : bookingIdOfCreditRow(row));

/**
 * These members' rows, oldest first as they were used. A converge writes its write-down and then the release that frees
 * the credit it writes down, in one moment: the release comes first here, as its door posts it.
 */
export async function readHistoryRows(tx: Tx, memberIds: readonly string[]): Promise<HistoryRow[]> {
  const rows = await creditRowsInUseOrder(tx, { memberId: { in: [...memberIds] } }, HISTORY_ROW_SELECT);
  const isRelease = (row: HistoryRow) => row.type === "BOOKING_APPLIED" && convergePairKey(row) !== null;
  const releases = new Map(rows.filter(isRelease).map((row) => [convergePairKey(row)!, row]));
  const paired = new Set(rows.flatMap((row) => (isRelease(row) ? [] : releases.get(convergePairKey(row) ?? "")?.id ?? [])));
  return rows.filter((row) => !paired.has(row.id)).flatMap((row) => {
    const release = isRelease(row) ? undefined : releases.get(convergePairKey(row) ?? "");
    return release ? [release, row] : [row];
  });
}

/** Why a door did not take a row, and why the run leaves one out: for that, or with its booking. */
type RowLeftOut = { reason: CreditSkipReason; detail: string };
export type WhyLeftOut = Pick<TrialCreditRow, "reason" | "detail">;

/** What posting a subject's rows one after another has to remember, and what the run already knows of them. */
export interface CreditReplay {
  tx: Tx;
  context: TrialContext;
  rows: readonly HistoryRow[];
  /** The day of each booking's charge in the journal; one not in it has none. */
  chargeDays: ReadonlyMap<string, Date>;
  /** Rows that came back from a booking never sold, whose cents never left the credit they came from. */
  carried: ReadonlySet<string>;
  /** Per lot, what rows left out took from it. */
  held: Map<string, number>;
  /** The same, by the booking it was spent on, so credit given back on that booking frees it again. */
  heldOn: Map<string, Array<{ lotId: string; cents: number }>>;
  /** Of `held`, per lot, what left-out write-downs took, so that undoing one frees it again. */
  heldByWriteDown: Map<string, number>;
  /** Per lot, each day's net move of it the live journal held before the run, oldest first, its own grant apart. */
  liveMoves: ReadonlyMap<string, ReadonlyArray<{ at: number; cents: number }>>;
  /** Lots a left-out deduction may have drawn on, where the app did not keep how it was split. */
  unknown: Set<string>;
  /** Rows left out so far, by id. */
  leftOut: Map<string, WhyLeftOut>;
  /** Cents of each grant shown as goodwill because no account was chosen for it, by row. */
  goodwillAssumed: Map<string, number>;
  reversedGrants: ReadonlyMap<string, string>;
}

/** Before the first row is posted: what the live journal holds already is read here. */
export async function startCreditReplay(tx: Tx, context: TrialContext, rows: readonly HistoryRow[], chargeDays: ReadonlyMap<string, Date>, carried: ReadonlySet<string>): Promise<CreditReplay> {
  const lotIds = rows.filter((row) => row.amountCents > 0 && row.type !== "BOOKING_APPLIED").map((row) => row.id);
  const lines = await tx.memberMoneyLine.findMany({ where: { account: "MEMBER_CREDIT", creditLotId: { in: lotIds } },
    select: { creditLotId: true, side: true, amountCents: true, journal: { select: { event: { select: { eventKey: true, effectiveAt: true } } } } } });
  const byLot = new Map<string, Map<number, number>>();
  for (const { creditLotId, side, amountCents, journal: { event } } of lines) {
    const lotId = creditLotId!;
    if (event.eventKey === memberMoneyEventKeys.credit(lotId) || event.eventKey === memberMoneyEventKeys.creditRestore(lotId)) continue;
    const days = byLot.get(lotId) ?? new Map<number, number>();
    const at = event.effectiveAt.getTime();
    byLot.set(lotId, days.set(at, (days.get(at) ?? 0) + signedCredit({ side, amountCents })));
  }
  const liveMoves = new Map([...byLot].map(([lotId, days]) => [lotId, [...days].map(([at, cents]) => ({ at, cents })).sort((left, right) => left.at - right.at)]));
  return { tx, context, rows, chargeDays, carried, held: new Map(), heldOn: new Map(), heldByWriteDown: new Map(), liveMoves, unknown: new Set(), leftOut: new Map(), goodwillAssumed: new Map(), reversedGrants: pairReversedGrants(rows) };
}

/**
 * What a row may take of each credit is the least the live journal held of it from that day on, less what rows left out
 * took. $100.00 given, $60.00 of it spent on 1 June and $10.00 of that returned on 20 June: on 10 June $40.00 was there,
 * not the $50.00 there is now.
 */
const historyOf = ({ carried, held, liveMoves, unknown }: CreditReplay, { createdAt }: HistoryRow): CreditHistory => {
  const notThere = new Map(held);
  for (const [lotId, moves] of liveMoves) {
    let since = 0;
    let most = 0;
    for (const { at, cents } of [...moves].reverse()) {
      if (at <= createdAt.getTime()) break;
      since += cents;
      most = Math.max(most, since);
    }
    if (most > 0) notThere.set(lotId, (notThere.get(lotId) ?? 0) + most);
  }
  return { asOf: createdAt, carried, held: notThere, unknown };
};
const lotsOf = (replay: CreditReplay, row: HistoryRow, where: Prisma.MemberCreditWhereInput = {}): Promise<CreditLot[]> =>
  readCreditLots(replay.tx, row.memberId, where, historyOf(replay, row));

/** The row's pair in a converge: the write-down a release frees credit for, and the other way round. */
const pairOf = (replay: CreditReplay, row: HistoryRow): HistoryRow | undefined => {
  const key = convergePairKey(row);
  return key === null ? undefined : replay.rows.find((other) => other.id !== row.id && convergePairKey(other) === key);
};

/** The one credit a Xero note funded when this row was written; null where it funded none, or several. */
async function fundingLotOf(replay: CreditReplay, row: HistoryRow, noteId: string | null): Promise<CreditLot | null> {
  const lots = noteId === null ? [] : await lotsOf(replay, row, fundingLotWhere(noteId));
  return lots.length === 1 ? lots[0]! : null;
}

// ---------------------------------------------------------------------------
// What a row left out holds
// ---------------------------------------------------------------------------

function hold({ held, heldOn, heldByWriteDown }: CreditReplay, lotId: string, cents: number, by: { bookingId: string } | "write-down" | null): void {
  held.set(lotId, (held.get(lotId) ?? 0) + cents);
  if (by === "write-down") heldByWriteDown.set(lotId, (heldByWriteDown.get(lotId) ?? 0) + cents);
  else if (by !== null) heldOn.set(by.bookingId, [...(heldOn.get(by.bookingId) ?? []), { lotId, cents }]);
}

/** Credit given back on a booking frees what its left-out spends hold, as the live give-back releases them: of `lotId` alone where it was let go for that credit's note, else oldest first. */
function free({ held, heldOn }: CreditReplay, bookingId: string, cents: number, lotId: string | null): void {
  let need = cents;
  const rest = (heldOn.get(bookingId) ?? []).flatMap((slice) => {
    const freed = lotId === null || slice.lotId === lotId ? Math.min(slice.cents, need) : 0;
    need -= freed;
    held.set(slice.lotId, held.get(slice.lotId)! - freed);
    return slice.cents > freed ? [{ lotId: slice.lotId, cents: slice.cents - freed }] : [];
  });
  heldOn.set(bookingId, rest);
}

/**
 * A write-down undone on a Xero note frees what left-out write-downs hold of the credit that note funded, oldest first:
 * $30.00 written down and then put back, neither in the journal, leaves the credit as it was for a later spend.
 */
async function freeWriteDown(replay: CreditReplay, row: HistoryRow): Promise<void> {
  let need = row.amountCents;
  for (const { id } of await lotsOf(replay, row, fundingLotWhere(row.xeroCreditNoteId!))) {
    const freed = Math.min(need, replay.heldByWriteDown.get(id) ?? 0);
    if (freed <= 0) continue;
    replay.heldByWriteDown.set(id, replay.heldByWriteDown.get(id)! - freed);
    replay.held.set(id, replay.held.get(id)! - freed);
    need -= freed;
  }
}

/** Leave the row out of the journal, and hold what it took from older credit so that no later row spends it. */
export async function leaveRowOut(replay: CreditReplay, row: HistoryRow, why: WhyLeftOut): Promise<void> {
  replay.leftOut.set(row.id, why);
  await holdForRow(replay, row);
}

/** What a spend on a booking not paid yet, or any row left out, took. */
export async function holdForRow(replay: CreditReplay, row: HistoryRow): Promise<void> {
  const creditClass = creditRowClass(row);
  const bookingId = bookingOfRow(row);
  if (creditClass === "give-back") {
    const writeDown = pairOf(replay, row);
    return free(replay, bookingId!, row.amountCents, writeDown ? (await fundingLotOf(replay, row, writeDown.xeroCreditNoteId))?.id ?? null : null);
  }
  // With no note it is a credit of its own, not in the journal, and a later row that reaches it stops there.
  if (creditClass === "write-down-reversal" && row.amountCents > 0 && row.xeroCreditNoteId !== null) return freeWriteDown(replay, row);
  // A reversed or withdrawn grant is no credit to spend after its reversal, so there is nothing of it to hold.
  if (row.amountCents >= 0 || replay.reversedGrants.has(row.id)) return;
  const by = creditClass === "write-down" ? "write-down" as const : creditClass === "application" ? { bookingId: bookingId! } : null;
  const drawn = creditClass === "write-down" ? await deductionLots(replay, row) : { where: {} };
  if ("slices" in drawn) return drawn.slices.forEach((slice) => hold(replay, slice.creditLotId, slice.cents, by));
  if ("unknown" in drawn) return drawn.unknown.forEach((lotId) => replay.unknown.add(lotId));
  let need = -row.amountCents;
  for (const lot of await lotsOf(replay, row, drawn.where)) {
    // Past credit that is not posted itself, every later row stops too.
    if (need === 0 || !lot.posted) return;
    const cents = Math.min(need, Math.max(0, lot.remaining));
    if (cents > 0) hold(replay, lot.id, cents, by);
    need -= cents;
  }
}

/**
 * The credits a deduction can only have come from: the one that still held any, or every one, where it took all they
 * held. Null where that leaves a choice, because how it was split is not stored.
 */
function onlySplit(lots: readonly CreditLot[], cents: number): Array<{ creditLotId: string; cents: number }> | null {
  const holding = lots.filter((lot) => lot.remaining > 0);
  if (holding.length === 1 && holding[0]!.remaining >= cents) return [{ creditLotId: holding[0]!.id, cents }];
  return holding.reduce((sum, lot) => sum + lot.remaining, 0) === cents ? holding.map((lot) => ({ creditLotId: lot.id, cents: lot.remaining })) : null;
}

/** Each of these credits that has a Xero note now: whether a stored link shows the note was there when `row` was written, or nothing says. */
async function notedOn({ tx, rows }: CreditReplay, { createdAt }: HistoryRow, lots: readonly CreditLot[]): Promise<Map<string, "by then" | "not known">> {
  const noteOf = new Map(rows.flatMap((each) => (each.xeroCreditNoteId !== null && lots.some((lot) => lot.id === each.id) ? [[each.id, each.xeroCreditNoteId] as const] : [])));
  const links = noteOf.size === 0 ? [] : await tx.xeroObjectLink.findMany({ where: { xeroObjectType: "CREDIT_NOTE", xeroObjectId: { in: [...noteOf.values()] }, createdAt: { lte: createdAt } }, select: { xeroObjectId: true } });
  return new Map([...noteOf].map(([lotId, noteId]) => [lotId, links.some((link) => link.xeroObjectId === noteId) ? "by then" : "not known"]));
}

/** Which credit a deduction took: oldest first among these, exactly these, or nobody can say which of these. */
type DeductionLots = { where: Prisma.MemberCreditWhereInput; lots?: CreditDeductionLots } | { slices: Array<{ creditLotId: string; cents: number }> } | { unknown: string[] };

/** From a converted Xero document, from a Xero note, or from the credit with neither, as the reserve took it (`reserveNotedCreditDeduction`). */
async function deductionLots(replay: CreditReplay, row: HistoryRow): Promise<DeductionLots> {
  const cents = -row.amountCents;
  if (row.xeroCashCreditId !== null) return { where: creditDeductionLotWhere(null, row.xeroCashCreditId), lots: { kind: "cash", xeroCashCreditId: row.xeroCashCreditId } };
  const isShort = (lots: readonly CreditLot[]) => lots.some((lot) => !lot.posted) || lots.reduce((sum, lot) => sum + Math.max(0, lot.remaining), 0) < cents;
  const where = row.xeroCreditNoteId === null ? { xeroCashCreditId: null } : fundingLotWhere(row.xeroCreditNoteId);
  let lots = await lotsOf(replay, row, where);
  if (row.xeroCreditNoteId === null) {
    // A grant gets its Xero note later than the day it was given, so credit with a note by now may have had none then.
    const noted = await notedOn(replay, row, lots);
    const perhaps = lots.filter((lot) => noted.get(lot.id) !== "by then");
    let need = cents;
    for (const lot of perhaps) {
      if (need <= 0 || !lot.posted || (noted.has(lot.id) && lot.remaining > 0)) break;
      need -= Math.max(0, lot.remaining);
    }
    // Oldest first, credit that never had a note covers it before any that may have had none is reached.
    if (need <= 0) return { where: creditDeductionLotWhere(null, null), lots: { kind: "noteless" } };
    if (perhaps.some((lot) => !lot.posted)) return { where: { id: { in: perhaps.map((lot) => lot.id) } } };
    if (!isShort(perhaps)) lots = perhaps;
  }
  if (isShort(lots)) return { where };
  const slices = onlySplit(lots, cents);
  return slices ? { slices } : { unknown: lots.filter((lot) => lot.remaining > 0).map((lot) => lot.id) };
}

// ---------------------------------------------------------------------------
// The doors
// ---------------------------------------------------------------------------

type Posted = RowLeftOut | null;

const DETAIL: Record<CreditSkipReason, string> = {
  "no charge obligation": "its booking has no charge in the journal",
  "older unposted lot": "it needs older credit that is left out",
  "over remaining": "the credit there was that day does not cover it",
  "over give-back": "more came back than the journal holds as spent on the booking",
  "unrestorable link": "the credit it restores is not in the journal, or is restored already",
  "unposted grant": "the credit it takes back is not in the journal",
  "unjournaled give-back": "credit that came back from the booking before it is not in the journal",
  "over the live charge": "it is more than any charge the records show the booking had. If its price was cut before the old ledger began, the first price is not kept as one",
  "merged member": "the booking's charge, or the credit, is still in the name of the member who was merged into this one",
  "unposted write-down": "no one cancelled deduction matches it, or that deduction is not in the journal",
  "partial un-spend": "no whole amount written down for that Xero note matches it",
  "incomplete approval": "no approved request on record says who asked for it, who agreed and why",
};
const said = (reason: CreditSkipReason | null, detail?: string): Posted => (reason === null ? null : { reason, detail: detail ?? DETAIL[reason] });

/** Which of the credits it was to come from stops it: the oldest not in the journal on its day, with what is wrong with that. */
async function needsOlder(replay: CreditReplay, row: HistoryRow, where: Prisma.MemberCreditWhereInput = {}): Promise<Posted> {
  const lot = (await lotsOf(replay, row, where)).find((each) => !each.posted);
  if (!lot) return said("older unposted lot");
  return said("older unposted lot", replay.leftOut.has(lot.id) ? `it needs ${lot.id}, which is left out`
    : replay.unknown.has(lot.id) ? `it needs ${lot.id}, and how much an older deduction took from that is not known` : `it needs ${lot.id}, which is not in the journal`);
}

/**
 * The request behind an officer's grant. Withdrawing a grant of the member's own money takes its link to its request
 * away, so that one is found by what both still say, and only where one request alone says it.
 */
async function requestOfGrant({ tx }: CreditReplay, row: HistoryRow): Promise<ApprovalRequest | null> {
  if (row.approvalRequest || row.outsideSpendConvergedAt === null || !row.requestedById || !row.approvedById) return row.approvalRequest;
  const requests = await tx.adminCreditAdjustmentRequest.findMany({
    where: { memberId: row.memberId, status: "APPROVED", amountCents: row.amountCents, requestedById: row.requestedById, reviewedById: row.approvedById,
      description: row.description, ownMoneyReceiptAccount: { not: null }, approvedCredit: { is: null } },
    select: REQUEST.select, take: 2,
  });
  return requests.length === 1 ? requests[0]! : null;
}

async function postGrant(replay: CreditReplay, row: HistoryRow, creditClass: CreditRowClass): Promise<Posted> {
  const { tx, context } = replay;
  const journal = journalOnDay(context.journal, row.createdAt);
  const common = { memberId: row.memberId, memberCreditId: row.id, cents: row.amountCents, reason: row.description, actorMemberId: row.approvedById, rule: "R11" as const };
  if (creditClass === "age-up") {
    return said(await postMemberCreditGrant(tx, journal, { ...common, classification: "age-up", approval: { system: true, requestId: row.ageUpAdjustment!.id, reason: row.description } }));
  }
  const approverId = row.approvedById ?? "";
  if (creditClass === "opening") {
    // The admin who posted the batch is both sides of its one approval, as its live door has it.
    return said(await postMemberCreditGrant(tx, journal, { ...common, classification: "opening", approval: { requestId: row.openingCreditBatchId!, requesterId: approverId, approverId, reason: row.description } }));
  }
  const request = await requestOfGrant(replay, row);
  if (!request) return said("incomplete approval");
  const funding = approvedGrantFunding(request);
  if (funding.classification === "own-money-account-unknown") return said("incomplete approval", "it was the member's own money, and the app did not keep which account it arrived in");
  const approval = { requestId: request.id, requesterId: request.requestedById, approverId, reason: request.description };
  const assumed = funding.classification === "no-account-chosen";
  const skip = await postMemberCreditGrant(tx, journal, { ...common, ...(assumed ? { classification: "officer" as const } : funding), approval });
  if (assumed && skip === null) replay.goodwillAssumed.set(row.id, row.amountCents);
  return said(skip);
}

/** A row that takes a whole grant back: a reversed opening credit, or the member's own money that never arrived. */
const postGrantReversal = async (replay: CreditReplay, row: HistoryRow, grantId: string): Promise<Posted> =>
  said(await postMemberCreditGrantReversal(replay.tx, journalOnDay(replay.context.journal, row.createdAt), { memberId: row.memberId, memberCreditId: grantId, reason: row.description,
    actorMemberId: row.approvedById, origin: "OFFICER", history: historyOf(replay, row), ...(row.openingCreditBatchId === null ? { withdrawalRowId: row.id } : {}) }));

/**
 * The request behind an officer's deduction. The reserve names it on the first row alone, and a noted row by its
 * correction; one more row, from a converted Xero document, says only the same words by the same two people. Those are
 * the request's where its own rows leave exactly their cents to find, and no other request of those words does.
 */
function requestOfDeduction({ rows }: CreditReplay, row: HistoryRow): ApprovalRequest | null {
  const named = (each: HistoryRow) => each.approvalRequest ?? each.deductionCorrectionLine?.correction.request ?? null;
  if (named(row) !== null) return named(row);
  const alike = rows.filter((each) => each.amountCents < 0 && each.type === row.type && each.memberId === row.memberId && each.description === row.description
    && each.requestedById === row.requestedById && each.approvedById === row.approvedById);
  const took = (of: readonly HistoryRow[]) => of.reduce((sum, each) => sum - each.amountCents, 0);
  const requests = new Map(alike.flatMap((each) => (named(each) ? [[named(each)!.id, named(each)!] as const] : [])));
  const short = [...requests.values()].filter((request) => -request.amountCents !== took(alike.filter((each) => named(each)?.id === request.id)));
  return short.length === 1 && -short[0]!.amountCents === took(alike.filter((each) => named(each) === null || named(each)!.id === short[0]!.id)) ? short[0]! : null;
}

async function postDeduction(replay: CreditReplay, row: HistoryRow): Promise<Posted> {
  const request = requestOfDeduction(replay, row);
  if (!request || !row.approvedById) return said("incomplete approval");
  const drawn = await deductionLots(replay, row);
  if ("unknown" in drawn) return said("over remaining", "it could have come from more than one credit, and the app did not keep which");
  const lots: CreditDeductionLots | undefined = "slices" in drawn ? { kind: "reserved", slices: drawn.slices } : drawn.lots;
  const where = "where" in drawn ? drawn.where : {};
  if (!lots) return (await lotsOf(replay, row, where)).some((lot) => !lot.posted) ? needsOlder(replay, row, where) : said("over remaining");
  const skip = await postMemberCreditDeduction(replay.tx, journalOnDay(replay.context.journal, row.createdAt), { memberId: row.memberId, memberCreditId: row.id, cents: -row.amountCents, lots,
    approval: { requestId: request.id, requesterId: request.requestedById, approverId: row.approvedById, reason: request.description }, reason: request.description, history: historyOf(replay, row) });
  return skip === "older unposted lot" ? needsOlder(replay, row, where) : said(skip);
}

type WriteDownsOf = { rowIds: string[] } | { approvalRequestId: string; exceptRowIds: string[]; cents: number };

/**
 * A cancelled deduction's credit given back: the exact reversal of what was taken. The row does not name the deduction,
 * so it posts only where exactly one correction of the member's that an officer cancelled says the same words, officer and
 * cents. Found by `cancelledAt`, not by status: a cancel that kept its corrected lines ends COMPLETED (#5551), and gave back
 * only the lines Xero had not corrected (`splitCorrectionLines`).
 */
async function postDeductionCancelled({ tx, context }: CreditReplay, row: HistoryRow): Promise<Posted> {
  const corrections = await tx.adminCreditDeductionCorrection.findMany({
    where: { memberId: row.memberId, cancelledAt: { not: null }, cancelledById: row.approvedById },
    select: { requestId: true, request: { select: { description: true, amountCents: true } }, lines: { select: { memberCreditId: true, xeroCreditNoteId: true, amountCents: true, completedAt: true } } },
  });
  const matches = corrections.filter(({ request }) => creditDeductionCancelledDescription(request.description) === row.description).flatMap(({ requestId, request, lines }): WriteDownsOf[] => {
    if (row.xeroCreditNoteId !== null) {
      return splitCorrectionLines(lines).unfinished.filter((line) => line.xeroCreditNoteId === row.xeroCreditNoteId && line.amountCents === row.amountCents).map((line) => ({ rowIds: [line.memberCreditId] }));
    }
    return cancelledDeductionNotelessCents(request, lines) === row.amountCents ? [{ approvalRequestId: requestId, exceptRowIds: lines.map((line) => line.memberCreditId), cents: row.amountCents }] : [];
  });
  if (matches.length !== 1) return said("unposted write-down", matches.length === 0 ? "no cancelled deduction on record matches it" : "more than one cancelled deduction matches it, and the app did not keep which");
  return said(await postMemberCreditWriteDownReversal(tx, journalOnDay(context.journal, row.createdAt), { restoreRowId: row.id, writeDowns: { memberId: row.memberId, ...matches[0]! },
    reason: row.description, actorMemberId: row.approvedById, origin: "OFFICER" }));
}

/** Credit spent in Xero outside the app, and that undone: each on the one credit its note funded. */
async function postOutsideSpend(replay: CreditReplay, row: HistoryRow, at: Date): Promise<Posted> {
  const lot = await fundingLotOf(replay, row, row.xeroCreditNoteId);
  if (!lot) return said(row.amountCents < 0 ? "over remaining" : "partial un-spend", "its Xero note funded no one credit on record");
  const journal = journalOnDay(replay.context.journal, at);
  const common = { memberId: row.memberId, creditLotId: lot.id, cents: Math.abs(row.amountCents), reason: row.description, history: historyOf(replay, row) };
  if (row.amountCents > 0) return said(await postMemberCreditOutsideSpendUndo(replay.tx, journal, { ...common, restoreRowId: row.id }));
  if (!lot.posted) return needsOlder(replay, row, fundingLotWhere(row.xeroCreditNoteId));
  const release = pairOf(replay, row);
  return said(await postMemberCreditOutsideSpend(replay.tx, journal, { ...common, memberCreditId: row.id, afterGiveBack: release && replay.leftOut.has(release.id) ? "over give-back" : null }));
}

/** A row of one booking's, on its own day, or its booking's charge day if later: the journal cannot hold it sooner. */
async function postOnBooking(replay: CreditReplay, row: HistoryRow, creditClass: CreditRowClass, bookingId: string, at: Date): Promise<Posted> {
  const { tx } = replay;
  const journal = journalOnDay(replay.context.journal, at);
  const common = { memberId: row.memberId, cents: Math.abs(row.amountCents), bookingId, reason: row.description };
  switch (creditClass) {
    case "application":
    {
      const skip = await postMemberCreditApplication(tx, journal, { ...common, memberCreditId: row.id, history: historyOf(replay, row) });
      return skip === "older unposted lot" ? needsOlder(replay, row) : said(skip);
    }
    case "give-back": {
      const writeDown = pairOf(replay, row);
      if (!writeDown) return said(await postMemberCreditGiveBack(tx, journal, { ...common, memberCreditId: row.id }));
      const lot = await fundingLotOf(replay, row, writeDown.xeroCreditNoteId);
      if (!lot) return said("over give-back", "the Xero note it was released for funded no one credit on record");
      return said(await postMemberCreditGiveBack(tx, journal, { ...common, memberCreditId: row.id, origin: "XERO", fromLotId: lot.id }));
    }
    case "restore":
      return said(await postMemberCreditRestore(tx, journal, { ...common, restoreRowId: row.id }));
    default:
      return said(await postMemberCreditGrant(tx, journal, { ...common, memberCreditId: row.id, rule: "R09" }));
  }
}

/** Post one row through its door. Null where it posted; otherwise why not, with nothing of it in the journal. */
export async function postHistoryRow(replay: CreditReplay, row: HistoryRow): Promise<Posted> {
  const creditClass = creditRowClass(row);
  const paired = pairOf(replay, row);
  const chargeDay = [row, ...(paired ? [paired] : [])].map((each) => replay.chargeDays.get(bookingOfRow(each) ?? "")).find((day) => day !== undefined);
  const at = chargeDay && chargeDay > row.createdAt ? chargeDay : row.createdAt;
  const bookingId = bookingOfRow(row);
  if (bookingId !== null) return postOnBooking(replay, row, creditClass, bookingId, at);
  const grantId = replay.reversedGrants.get(row.id);
  if (grantId) return postGrantReversal(replay, row, grantId);
  switch (creditClass) {
    case "write-down":
      return row.xeroCreditNoteId !== null && row.requestedById === null && row.approvedById === null ? postOutsideSpend(replay, row, at) : postDeduction(replay, row);
    case "write-down-reversal":
      return row.description === CREDIT_NOTE_MIRROR_RESTORE_DESCRIPTION ? postOutsideSpend(replay, row, at) : postDeductionCancelled(replay, row);
    default:
      return row.amountCents > 0 ? postGrant(replay, row, creditClass) : said("unposted grant", "the credit it takes back is not on record");
  }
}
