import "server-only";

/**
 * A MEMBER'S ACCOUNT CREDIT AND EVERY BOOKING IT TOUCHED, POSTED AND JUDGED TOGETHER (#4521, Ledger M9 part 3). A
 * booking says what credit it was paid with, and a member's credit says which bookings it paid, so neither can be proved
 * alone. One subject is the members, bookings and paid groups their credit rows tie together, in the caller's one
 * transaction, which it always rolls back. A booking with no credit on it never comes here.
 *
 *   1. locks     global, lodges, members, payment rows, booking rows, each sorted; then the credit rows are read again
 *   2. bookings  and groups: charges, receipts, held, and what went back (`-booking.ts`, `-group.ts`)
 *   3. credit    each row through its live door, oldest first, on its own day (`-credit-rows.ts`)
 *   4. cash      collects what the credit left owing
 *   5. the journal's deferred checks, once, then every booking and group is judged as it always is, then each member:
 *                the journal's credit is the app's own balance to the cent
 *
 * EXAMPLE. $100.00 given in February, $60.00 of it spent on a $200.00 booking in March with $140.00 by card: the grant,
 * the charge, the $60.00, then $140.00 collected. The booking owes $0.00 and $40.00 is left, as the app says.
 *
 * LEFT OUT. A booking that cannot be proved, or any credit on it, is left out with every credit row on it, and so is
 * each later row that needs one of those. Where a credit row or a judgement finds the fault, the booking is in the
 * journal already, so the subject is rolled back and run again without it (`CreditFindings` is what the next try
 * knows), until nothing more fails. No booking is ever shown without its credit.
 *
 * NOTHING TO POST. Credit spent on a booking that was never sold and all given back never left the credit it came from.
 * Credit on a booking not paid yet joins the journal when that booking does. Both are said, and neither is a fault.
 *
 * MEMBER MERGE (D4). A merge moved the rows to the member who was kept, and moved each lot the journal held, so history
 * posts in their name. Credit on a booking whose charge still names the other member is listed as `merged member`.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`): every lock is `lockBookingsForBackPost`'s; no new key, no new order, and no
 * provider is asked. A writer that holds only a member's key can add a row between the first read and that key, so what
 * is tied together is read again under every lock, and a change starts the transaction again, once.
 */
import type { Prisma } from "@prisma/client";

import { lockBookingsForBackPost } from "@/lib/booking-ledger-back-post";
import { isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import { getMemberCreditBalance } from "@/lib/member-credit";
import { bookingsCreditRowsWhere } from "@/lib/member-credit-booking-rows";
import { groupSettlementPopulationIds, listUnjournaledCreditRows, memberMoneyEventKeys, readCreditBalanceCensus, type CreditBalanceDifference } from "@/lib/member-money";
import { creditRowClass, readJournalCreditCents, type CreditRowClass } from "@/lib/member-money/doors";
import {
  collectBookingHistory,
  holdBookingHistory,
  isJournalRefusal,
  judgeBookingHistory,
  leftOut,
  plainMessage,
  readBookingStart,
  readFinalSaveRefusal,
  type BookingStart,
  type HeldBooking,
  type TrialContext,
} from "@/lib/member-money-back-post-booking";
import { bookingOfRow, holdForRow, leaveRowOut, postHistoryRow, readHistoryRows, startCreditReplay, type CreditReplay, type HistoryRow, type WhyLeftOut } from "@/lib/member-money-back-post-credit-rows";
import type { TrialCreditLeftOut, TrialCreditMoney, TrialCreditNote, TrialCreditOutcome, TrialCreditRow } from "@/lib/member-money-back-post-credit-report";
import { collectGroupHistory, holdGroupHistory, judgeGroupHistory, leaveGroupOut, readGroupStart, readJoinerOf, readPaidJoinerIds, type GroupStart, type HeldGroup } from "@/lib/member-money-back-post-group";
import type { TrialGroupLeftOut, TrialGroupOutcome } from "@/lib/member-money-back-post-group-report";
import type { TrialBookingOutcome, TrialLeftOut, TrialOutcome } from "@/lib/member-money-back-post-report";
import { isBookingOver, readSaleWithoutCharge } from "@/lib/member-money-back-post-sale";
import { isTransactionContention, isTransactionTimeLimit } from "@/lib/prisma-errors";

type Tx = Prisma.TransactionClient;

// ---------------------------------------------------------------------------
// What is tied together
// ---------------------------------------------------------------------------

/** What to start from: any one booking or member of a subject reaches all of it. */
export type CreditSeed = { bookingId: string } | { memberId: string };

export interface CreditSubject {
  memberIds: readonly string[];
  /** Every booking the credit rows name, and every joiner of a paid group one of them is in. */
  bookingIds: readonly string[];
  /** The paid groups, each with its organiser's booking, which is locked and never posted here. */
  groups: ReadonlyMap<string, { organiserBookingId: string; joinerIds: readonly string[] }>;
}

type Reader = Pick<Tx, "memberCredit" | "booking" | "groupBookingSettlement">;
const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort();

/** The members, bookings and paid groups the credit rows tie to the seed, read to the end: a booking with no credit has no member here. */
export async function readCreditSubject(db: Reader, seed: CreditSeed): Promise<CreditSubject> {
  const members = new Set("memberId" in seed ? [seed.memberId] : []);
  const bookings = new Set("bookingId" in seed ? [seed.bookingId] : []);
  const groups = new Map<string, { organiserBookingId: string; joinerIds: string[] }>();
  const looked = new Set<string>();
  for (;;) {
    for (const bookingId of [...bookings].filter((id) => !looked.has(id))) {
      looked.add(bookingId);
      const joiner = await readJoinerOf(db, bookingId);
      if (!joiner?.isPaid) continue;
      const settlement = await db.groupBookingSettlement.findFirst({ where: { groupBooking: { organiserBookingId: joiner.organiserBookingId } }, select: { id: true } });
      if (!settlement || groups.has(settlement.id) || !(await groupSettlementPopulationIds(db as Tx)).includes(settlement.id)) continue;
      const joinerIds = await readPaidJoinerIds(db, joiner.organiserBookingId);
      groups.set(settlement.id, { organiserBookingId: joiner.organiserBookingId, joinerIds });
      for (const id of joinerIds) bookings.add(id);
    }
    const before = members.size + bookings.size;
    const rows = await db.memberCredit.findMany({
      where: { OR: [{ memberId: { in: [...members] } }, bookingsCreditRowsWhere([...bookings])] },
      select: { memberId: true, type: true, description: true, appliedToBookingId: true, sourceBookingId: true, restoredFromBookingId: true },
    });
    for (const row of rows) {
      members.add(row.memberId);
      for (const id of [row.appliedToBookingId, row.sourceBookingId, row.restoredFromBookingId]) if (id !== null) bookings.add(id);
    }
    if (members.size + bookings.size === before && [...bookings].every((id) => looked.has(id))) break;
  }
  return { memberIds: sorted(members), bookingIds: sorted(bookings), groups: new Map([...groups].sort(([left], [right]) => (left < right ? -1 : 1))) };
}

/** Whether `now` names anything `held` does not. */
const reachesFurther = (now: CreditSubject, held: CreditSubject) =>
  now.memberIds.some((id) => !held.memberIds.includes(id)) || now.bookingIds.some((id) => !held.bookingIds.includes(id)) || [...now.groups.keys()].some((id) => !held.groups.has(id));

// ---------------------------------------------------------------------------
// What one try tells the next
// ---------------------------------------------------------------------------

/** What earlier tries of this subject found cannot be proved. It outlives their rolled-back transactions. */
export interface CreditFindings {
  /** The subject as it was last locked, for a transaction that then fails. */
  subject: CreditSubject | null;
  bookings: Map<string, TrialLeftOut>;
  groups: Map<string, TrialGroupLeftOut>;
  /** The credit rows whose own fault left their booking out. */
  rows: Map<string, WhyLeftOut>;
  /** Each member whose credit came out wrong with every row posted, and how. */
  problems: Map<string, readonly string[]>;
}
export const noFindings = (): CreditFindings => ({ subject: null, bookings: new Map(), groups: new Map(), rows: new Map(), problems: new Map() });

/** `AGAIN`: more was found that cannot be proved, so run it once more without that. `MOVED`: the credit changed before the locks were held. */
export type CreditTry = { kind: "JUDGED"; outcomes: TrialOutcome[] } | { kind: "AGAIN" } | { kind: "MOVED" };

const isTransactionFailure = (error: unknown) => isLockTimeout(error) || isTransactionContention(error) || isTransactionTimeLimit(error);

/** Run one booking's or row's step so that a refusal, whoever made it, undoes that step alone. */
async function inStep<Result>(tx: Tx, step: () => Promise<Result>, refused: (result: Result) => boolean): Promise<Result | { error: unknown }> {
  await tx.$executeRaw`SAVEPOINT member_money_trial_step`;
  let result: Result | { error: unknown };
  try {
    result = await step();
    if (refused(result)) await tx.$executeRaw`ROLLBACK TO SAVEPOINT member_money_trial_step`;
  } catch (error) {
    if (isTransactionFailure(error)) throw error;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT member_money_trial_step`;
    result = { error };
  }
  await tx.$executeRaw`RELEASE SAVEPOINT member_money_trial_step`;
  return result;
}
const isError = (result: unknown): result is { error: unknown } => typeof result === "object" && result !== null && "error" in result;

// ---------------------------------------------------------------------------
// One try
// ---------------------------------------------------------------------------

interface Posting {
  tx: Tx;
  context: TrialContext;
  subject: CreditSubject;
  findings: CreditFindings;
  bookings: HeldBooking[];
  groups: HeldGroup[];
  /** Groups with nothing of their own to post. */
  groupsDone: TrialGroupOutcome[];
}

const groupOf = (subject: CreditSubject, bookingId: string): string | null => [...subject.groups].find(([, { joinerIds }]) => joinerIds.includes(bookingId))?.[0] ?? null;

/** Step 2. A booking or group that cannot be proved is undone and recorded; the rest go on. */
async function holdBookings({ tx, context, subject, findings, bookings, groups, groupsDone }: Posting): Promise<void> {
  for (const bookingId of subject.bookingIds.filter((id) => groupOf(subject, id) === null && !findings.bookings.has(id))) {
    const start = await readBookingStart(tx, bookingId);
    const held = await inStep(tx, async (): Promise<HeldBooking | TrialLeftOut> => {
      const posted = await holdBookingHistory(tx, context, start);
      if (posted.kind === "LEFT_OUT" || await chargeDay(tx, bookingId)) return posted;
      const sale = await readSaleWithoutCharge(tx, bookingId, start.paymentId);
      return sale ? leftOut(bookingId, sale.reason, sale.detail, start.figures) : posted;
    }, (result) => result.kind === "LEFT_OUT");
    if (isError(held)) findings.bookings.set(bookingId, unexpected(start, held.error));
    else if (held.kind === "LEFT_OUT") findings.bookings.set(bookingId, held);
    else bookings.push(held);
  }
  for (const settlementId of [...subject.groups.keys()].filter((id) => !findings.groups.has(id))) {
    const of = await readGroupStart(tx, settlementId);
    const held = await inStep(tx, () => holdGroupHistory(tx, context, of), (result) => result.kind === "GROUP_LEFT_OUT");
    if (isError(held)) findings.groups.set(settlementId, { ...await leaveGroupOut(tx, context, of, { refusal: "" }), reason: "UNEXPECTED_ERROR", detail: plainMessage(held.error, settlementId, ...subject.bookingIds) });
    else if (held.kind === "GROUP_LEFT_OUT") findings.groups.set(settlementId, held);
    else if (held.kind === "HELD") groups.push(held);
    else groupsDone.push(held);
  }
}

const unexpected = ({ bookingId, figures }: BookingStart, error: unknown): TrialLeftOut => leftOut(bookingId, "UNEXPECTED_ERROR", plainMessage(error, bookingId), figures);

/** The day a booking's charge is in the journal from; null where it is not there. */
async function chargeDay(tx: Tx, bookingId: string): Promise<Date | null> {
  return (await tx.memberMoneyEvent.findUnique({ where: { eventKey: memberMoneyEventKeys.bookingCharge(bookingId) }, select: { effectiveAt: true } }))?.effectiveAt ?? null;
}

const SPENT_AND_BACK: readonly CreditRowClass[] = ["application", "give-back", "restore"];
const sum = (rows: readonly HistoryRow[]) => rows.reduce((total, row) => total + row.amountCents, 0);

/** The credit rows with nothing to post, and why: on a booking never sold, all of it back; or on one not paid yet. */
async function readNothingToPost({ tx, bookings }: Posting, rows: readonly HistoryRow[], chargeDays: ReadonlyMap<string, Date>): Promise<{ neverSold: Set<string>; notPaid: Set<string> }> {
  const neverSold = new Set<string>();
  const notPaid = new Set<string>();
  for (const { start: { bookingId } } of bookings.filter(({ start }) => !chargeDays.has(start.bookingId))) {
    const own = rows.filter((row) => bookingOfRow(row) === bookingId);
    if (own.some((row) => !SPENT_AND_BACK.includes(creditRowClass(row)))) continue;
    const { status } = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { status: true } });
    const over = isBookingOver(status);
    for (const memberId of new Set(own.map((row) => row.memberId))) {
      const theirs = own.filter((row) => row.memberId === memberId);
      const into = sum(theirs) === 0 ? neverSold : !over && sum(theirs) < 0 ? notPaid : null;
      for (const row of theirs) into?.add(row.id);
    }
  }
  return { neverSold, notPaid };
}

interface CreditPosted {
  replay: CreditReplay;
  /** Rows the journal lacked before this try. */
  unpostedBefore: ReadonlySet<string>;
  neverSold: ReadonlySet<string>;
  notPaid: ReadonlySet<string>;
}

/** Step 3. Each row the journal lacks, oldest first; one left out never stops the rest. */
async function postCredit(posting: Posting): Promise<CreditPosted> {
  const { tx, context, subject, findings } = posting;
  const rows = await readHistoryRows(tx, subject.memberIds);
  const unpostedBefore = new Set((await listUnjournaledCreditRows(tx, subject.memberIds)).map((finding) => finding.creditId));
  const chargeDays = new Map<string, Date>();
  for (const bookingId of subject.bookingIds) {
    const day = await chargeDay(tx, bookingId);
    if (day) chargeDays.set(bookingId, day);
  }
  const { neverSold, notPaid } = await readNothingToPost(posting, rows, chargeDays);
  const replay = await startCreditReplay(tx, context, rows, chargeDays, neverSold);
  for (const row of rows.filter(({ id }) => unpostedBefore.has(id) && !neverSold.has(id))) {
    if (notPaid.has(row.id)) {
      await holdForRow(replay, row);
      continue;
    }
    const own = findings.rows.get(row.id);
    const bookingId = bookingOfRow(row);
    const without = bookingId === null ? null : bookingWithout(subject, findings, bookingId);
    if (own || without) {
      await leaveRowOut(replay, row, own ?? { reason: "booking left out", detail: without!.detail });
      continue;
    }
    const posted = await inStep(tx, () => postHistoryRow(replay, row), (result) => result !== null);
    if (isError(posted)) {
      if (!isJournalRefusal(posted.error)) throw posted.error;
      await leaveRowOut(replay, row, { reason: "journal refused", detail: plainMessage(posted.error, row.id) });
    } else if (posted !== null) await leaveRowOut(replay, row, posted);
  }
  return { replay, unpostedBefore, neverSold, notPaid };
}

/** The booking or group a row's booking is left out with, and why, in words. Null where it is in the journal. */
function bookingWithout(subject: CreditSubject, { bookings, groups }: CreditFindings, bookingId: string): { id: string; detail: string; creditAlone: boolean } | null {
  const own = bookings.get(bookingId);
  if (own) return { id: bookingId, detail: own.reason === "CREDIT_LEFT_OUT" ? `${bookingId} is left out: ${own.detail}` : `${bookingId} is ${own.reason} (${own.detail})`, creditAlone: own.reason === "CREDIT_LEFT_OUT" };
  const settlementId = groupOf(subject, bookingId);
  const group = settlementId === null ? undefined : groups.get(settlementId);
  return group ? { id: `group ${settlementId}`, detail: `${bookingId}'s group ${settlementId} is ${group.reason} (${group.detail})`, creditAlone: group.joiner?.reason === "CREDIT_LEFT_OUT" } : null;
}

/**
 * Step 3's verdict: every booking or group with a credit row that did not post is left out. Whether there was any.
 *
 * Only as far as the first give-back that failed on a booking with a spend this try posted. That spend is still in this
 * try's journal, so the give-back freed less than it will once the whole booking is left out, and a later row may have
 * failed for want of it alone: $70.00 back on a booking whose $20.00 spend posted frees none of the $20.00. Bookings
 * whose rows failed only after it are judged by the next try.
 */
async function leaveOutForCredit({ tx, context, subject, findings, groups }: Posting, { replay, unpostedBefore }: CreditPosted): Promise<boolean> {
  let found = false;
  const isOut = (id: string | null) => id !== null && bookingWithout(subject, findings, id) !== null;
  const failedRows = replay.rows.filter((row) => replay.leftOut.has(row.id) && bookingOfRow(row) !== null && !isOut(bookingOfRow(row)));
  const postedSpendOn = (bookingId: string | null) => replay.rows.some((row) => bookingOfRow(row) === bookingId && creditRowClass(row) === "application" && unpostedBefore.has(row.id) && !replay.leftOut.has(row.id));
  const firstGiveBack = failedRows.findIndex((row) => creditRowClass(row) === "give-back" && postedSpendOn(bookingOfRow(row)));
  const judged = new Set((firstGiveBack < 0 ? failedRows : failedRows.slice(0, firstGiveBack + 1)).map((row) => bookingOfRow(row)));
  for (const bookingId of subject.bookingIds.filter((id) => judged.has(id))) {
    const failed = failedRows.filter((row) => bookingOfRow(row) === bookingId);
    for (const row of failed) findings.rows.set(row.id, replay.leftOut.get(row.id)!);
    await leaveBookingOut({ tx, context, subject, findings, groups }, bookingId, creditWords(context, failed));
    found = true;
  }
  return found;
}

const creditWords = ({ money }: TrialContext, rows: readonly HistoryRow[]) => {
  const [spent, back] = [rows.filter((row) => row.amountCents < 0), rows.filter((row) => row.amountCents > 0)];
  return `${[...(spent.length > 0 ? [`${money(-sum(spent))} of account credit spent on it`] : []), ...(back.length > 0 ? [`${money(sum(back))} given back from it as account credit`] : [])].join(" and ")} cannot be proved (member ${sorted(rows.map((row) => row.memberId)).join(", ")})`;
};

async function leaveBookingOut({ tx, context, subject, findings, groups }: Pick<Posting, "tx" | "context" | "subject" | "findings" | "groups">, bookingId: string, detail: string): Promise<void> {
  const settlementId = groupOf(subject, bookingId);
  const held: GroupStart | undefined = groups.find(({ of }) => of.settlementId === settlementId)?.of;
  if (settlementId === null) {
    findings.bookings.set(bookingId, leftOut(bookingId, "CREDIT_LEFT_OUT", detail, (await readBookingStart(tx, bookingId)).figures));
  } else {
    const of = held ?? await readGroupStart(tx, settlementId);
    const figures = of.starts.find((start) => start.bookingId === bookingId)?.figures ?? null;
    findings.groups.set(settlementId, await leaveGroupOut(tx, context, of, { joiner: leftOut(bookingId, "CREDIT_LEFT_OUT", detail, figures) }));
  }
}

/** Step 4. Whether any refused. */
async function collectCash({ tx, context, findings, bookings, groups }: Posting): Promise<boolean> {
  let refused = false;
  for (const held of bookings) {
    const out = await inStep(tx, () => collectBookingHistory(tx, context, held), (result) => result !== null);
    if (out === null) continue;
    findings.bookings.set(held.start.bookingId, isError(out) ? unexpected(held.start, out.error) : out);
    refused = true;
  }
  for (const held of groups) {
    const out = await inStep(tx, () => collectGroupHistory(tx, context, held), (result) => result !== null);
    if (out === null) continue;
    if (isError(out)) throw out.error;
    findings.groups.set(held.of.settlementId, out);
    refused = true;
  }
  return refused;
}

/** Step 5, the bookings and groups. Null where one fails, which the next try then goes without. */
async function judgeBookings({ tx, context, findings, bookings, groups, groupsDone }: Posting): Promise<Array<TrialBookingOutcome | TrialGroupOutcome> | null> {
  const outcomes: Array<TrialBookingOutcome | TrialGroupOutcome> = [...groupsDone];
  let failed = false;
  for (const held of bookings) {
    const outcome = await judgeBookingHistory(tx, context, held);
    if (outcome.kind === "LEFT_OUT") findings.bookings.set(held.start.bookingId, outcome);
    failed ||= outcome.kind === "LEFT_OUT";
    outcomes.push(outcome);
  }
  for (const held of groups) {
    const outcome = await judgeGroupHistory(tx, context, held);
    if (outcome.kind === "GROUP_LEFT_OUT") findings.groups.set(held.of.settlementId, outcome);
    failed ||= outcome.kind === "GROUP_LEFT_OUT";
    outcomes.push(outcome);
  }
  return failed ? null : outcomes;
}

const differenceWords = (difference: CreditBalanceDifference, money: (cents: number) => string): string => {
  switch (difference.class) {
    case "MEMBER_BALANCE_UNEXPLAINED": return `the journal's credit is ${money(Math.abs(difference.differenceCents))} away from the rows it holds`;
    case "ROW_CENTS_DIFFER": return `credit row ${difference.creditId} is ${money(difference.rowCents)}, and the journal holds ${money(difference.journalCents)} for it`;
    case "JOURNAL_LOT_WITHOUT_ROW": return `the journal holds ${money(difference.journalCents)} of credit ${difference.creditLotId}, which the app has no row for`;
    case "LOT_ON_ANOTHER_MEMBER": return `the journal holds ${money(difference.journalCents)} of credit ${difference.creditLotId} for member ${difference.memberId}`;
  }
};

/** What each row came to, by what it did to the member's credit. */
function moneyOf(rows: readonly HistoryRow[]): TrialCreditMoney {
  const of = (...classes: CreditRowClass[]) => rows.filter((row) => classes.includes(creditRowClass(row)));
  const [grants, openings] = [of("officer-grant", "age-up"), of("opening")];
  return {
    givenCents: sum(grants) + sum(openings.filter((row) => row.amountCents > 0)),
    spentCents: 0 - sum(of("application")),
    cameBackCents: sum(of("grant", "give-back", "restore")),
    takenOffCents: 0 - sum(of("write-down", "write-down-reversal")) - sum(openings.filter((row) => row.amountCents < 0)),
  };
}

/** Step 5, the members: the journal's credit against the app's own balance, and every row the journal still lacks against why. */
async function judgeMembers({ tx, context, subject, findings }: Posting, { replay, unpostedBefore, neverSold, notPaid }: CreditPosted): Promise<Array<Exclude<TrialCreditOutcome, { kind: "CREDIT_NOT_TRIED" }>>> {
  const unposted = await listUnjournaledCreditRows(tx, subject.memberIds);
  const { differences } = await readCreditBalanceCensus(tx, unposted, subject.memberIds);
  const still = new Map(unposted.map((finding) => [finding.creditId, finding.reason]));
  const outcomes = [];
  for (const memberId of subject.memberIds) {
    const rows = replay.rows.filter((row) => row.memberId === memberId);
    const left = rows.flatMap((row): TrialCreditRow[] => {
      if (!still.has(row.id) || neverSold.has(row.id) || notPaid.has(row.id)) return [];
      const bookingId = bookingOfRow(row);
      const without = bookingId === null ? null : bookingWithout(subject, findings, bookingId);
      const why = replay.leftOut.get(row.id) ?? { reason: still.get(row.id)!, detail: "the journal does not hold it" };
      return [{ creditId: row.id, cents: row.amountCents, bookingId, ...why, waitsFor: without && !without.creditAlone ? without.id : null }];
    });
    const notPaidCents = 0 - sum(rows.filter((row) => notPaid.has(row.id)));
    const ledgerCents = await readJournalCreditCents(tx, { memberId });
    const appCents = await getMemberCreditBalance(memberId, tx);
    const problems = [...findings.problems.get(memberId) ?? []];
    for (const each of differences.filter((of) => of.memberId === memberId || ("rowMemberId" in of && of.rowMemberId === memberId)).map((of) => differenceWords(of, context.money))) if (!problems.includes(each)) problems.push(each);
    // Asked apart from the census, which takes the rows still waiting off both sides: with none, the two are one figure.
    if (left.length === 0 && problems.length === 0 && ledgerCents !== appCents + notPaidCents) problems.push("the journal's credit is not the app's balance");
    const noted = (kind: TrialCreditNote["kind"], cents: number): TrialCreditNote[] => (cents > 0 ? [{ kind, cents }] : []);
    const member = { memberId, ledgerCents, appCents, notes: [
      ...noted("GOODWILL_ASSUMED", rows.reduce((total, row) => total + (replay.goodwillAssumed.get(row.id) ?? 0), 0)),
      ...noted("ON_A_BOOKING_NOT_PAID", notPaidCents),
      ...noted("NEVER_SOLD", 0 - sum(rows.filter((row) => neverSold.has(row.id) && row.amountCents < 0))),
    ] };
    if (left.length > 0 || problems.length > 0) outcomes.push({ kind: "CREDIT_LEFT_OUT" as const, ...member, rows: left, problems });
    else {
      outcomes.push({ kind: rows.some((row) => unpostedBefore.has(row.id) && !still.has(row.id)) ? "CREDIT_READY" as const : "CREDIT_ALREADY_POSTED" as const, ...member,
        money: moneyOf(rows.filter((row) => !still.has(row.id))) });
    }
  }
  return outcomes;
}

/** A member whose credit does not come out with every row posted: no booking it was spent on is right either, nor the credit others spent on those. Whether that leaves out more than is out already. */
async function leaveOutForMembers(posting: Posting, replay: CreditReplay, members: readonly TrialCreditLeftOut[]): Promise<boolean> {
  let found = false;
  for (const { memberId, problems } of members.filter((member) => member.problems.length > 0)) {
    posting.findings.problems.set(memberId, problems);
    for (const bookingId of sorted(replay.rows.flatMap((row) => (row.memberId === memberId ? bookingOfRow(row) ?? [] : [])))) {
      if (bookingWithout(posting.subject, posting.findings, bookingId) !== null) continue;
      await leaveBookingOut(posting, bookingId, `member ${memberId}'s account credit in the journal would not be what the app says`);
      found = true;
    }
  }
  return found;
}

/**
 * Post and judge one subject in the caller's transaction, under its locks. What cannot be proved is added to `findings`,
 * and where that was in the journal already the caller rolls back and tries again. The caller always rolls back. A
 * failure of the transaction itself is thrown.
 */
export async function postCreditSubject(tx: Tx, seed: CreditSeed, findings: CreditFindings, context: TrialContext, onGlobalLock?: () => void): Promise<CreditTry> {
  let held!: CreditSubject;
  await lockBookingsForBackPost(tx, async () => {
    held = await readCreditSubject(tx, seed);
    return [...held.bookingIds, ...[...held.groups.values()].map((group) => group.organiserBookingId)];
  }, onGlobalLock, async () => held.memberIds);
  const subject = await readCreditSubject(tx, seed);
  findings.subject = subject;
  if (reachesFurther(subject, held)) return { kind: "MOVED" };

  const posting: Posting = { tx, context, subject, findings, bookings: [], groups: [], groupsDone: [] };
  await holdBookings(posting);
  const credit = await postCredit(posting);
  if (await leaveOutForCredit(posting, credit)) return { kind: "AGAIN" };
  if (await collectCash(posting)) return { kind: "AGAIN" };
  const refusal = await readFinalSaveRefusal(tx, ...subject.bookingIds, ...subject.groups.keys());
  if (refusal) return { kind: "JUDGED", outcomes: notTried(subject, findings, { reason: "JOURNAL_REFUSED", detail: refusal }) };
  const judged = await judgeBookings(posting);
  if (judged === null) return { kind: "AGAIN" };
  const members = await judgeMembers(posting, credit);
  if (await leaveOutForMembers(posting, credit.replay, members.filter((member) => member.kind === "CREDIT_LEFT_OUT"))) return { kind: "AGAIN" };
  return { kind: "JUDGED", outcomes: inOrder(judged, findings, members) };
}

/** Bookings by id, then groups, then the members whose credit they name. */
function inOrder(proved: ReadonlyArray<TrialBookingOutcome | TrialGroupOutcome>, findings: CreditFindings, members: readonly TrialCreditOutcome[]): TrialOutcome[] {
  const all = [...proved, ...findings.bookings.values(), ...findings.groups.values()];
  const nameOf = (outcome: (typeof all)[number]) => ("bookingId" in outcome ? `0 ${outcome.bookingId}` : `1 ${outcome.settlementId}`);
  return [...all.sort((left, right) => (nameOf(left) < nameOf(right) ? -1 : 1)), ...members];
}

/** Every booking and member of a subject whose transaction failed, or whose final checks did: each still on the list. */
export function notTried(subject: CreditSubject, findings: CreditFindings, { reason, detail }: Pick<TrialLeftOut, "reason" | "detail">): TrialOutcome[] {
  const bookings = subject.bookingIds.filter((id) => groupOf(subject, id) === null && !findings.bookings.has(id)).map((id) => leftOut(id, reason, detail, null));
  const groups = [...subject.groups].filter(([id]) => !findings.groups.has(id)).map(([settlementId, { organiserBookingId, joinerIds }]): TrialGroupLeftOut =>
    ({ kind: "GROUP_LEFT_OUT", settlementId, organiserBookingId, payments: [], reason, detail: joinerIds.length === 0 ? detail : `${detail}. Its joiners: ${joinerIds.join(", ")}`, gaps: [], joiner: null, figures: null }));
  return inOrder([...bookings, ...groups], findings, subject.memberIds.map((memberId) => ({ kind: "CREDIT_NOT_TRIED", memberId, reason, detail })));
}
