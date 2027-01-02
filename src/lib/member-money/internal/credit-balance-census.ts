import type { Prisma } from "@prisma/client";
import { compareOrdinal } from "@/lib/ordinal-order";
import { exactPrefix } from "@/lib/prisma-exact-prefix";
import { signedCredit } from "./credit-caps";
import { creditLotBalances, writeDownReversalLinkWhere, type UnjournaledCreditFinding } from "./credit-posting";
import { CREDIT_EVENT_KEY_PREFIX, eventKeyPrefixOf, memberMoneyEventKeys } from "./keys";

/**
 * THE CREDIT CONSERVATION REPORT (#4517 section 5): each member's `MemberCredit` total against what the
 * member-money journal holds for them as `MEMBER_CREDIT`. Read-only: it takes no lock, writes nothing and never
 * holds the booking-ledger gate; `booking-ledger:census` runs it inside `withReadOnlySnapshot`.
 *
 * A credit row the journal has never recorded (`listUnjournaledCreditRows`) is left for Ledger M9 to back-post, not
 * a difference: its cents are taken out of the member's total and listed as waiting, with why and how new the newest
 * is, since this report cannot tell a door's skip from a writer that failed to post. Whatever is then left is a
 * difference nothing explains.
 *
 * STATED LIMIT: a spend row does not store which lot it drew on, so what `MemberCredit` has left on ONE lot cannot
 * be compared. The member's total, each row's cents, and which lots exist and whose they are, can be.
 */
export type CreditBalanceDifference =
  /** The member's rows, less those waiting for M9, do not add up to the journal's credit for them. */
  | { class: "MEMBER_BALANCE_UNEXPLAINED"; memberId: string | null; rowCents: number; waitingCents: number; journalCents: number; differenceCents: number }
  /** A row's journal events move other cents than the row does. */
  | { class: "ROW_CENTS_DIFFER"; memberId: string; creditId: string; rowCents: number; journalCents: number }
  /** The journal names a lot no `MemberCredit` row has. */
  | { class: "JOURNAL_LOT_WITHOUT_ROW"; memberId: string | null; creditLotId: string; journalCents: number }
  /** The journal holds a lot's credit for a member who is not the one its row names. */
  | { class: "LOT_ON_ANOTHER_MEMBER"; memberId: string | null; creditLotId: string; rowMemberId: string; journalCents: number };

/** One member's unjournaled rows of one class and reason: what M9 has still to post for them. */
export interface CreditWaitingForBackPost extends Pick<UnjournaledCreditFinding, "memberId" | "class" | "reason"> {
  rows: number;
  cents: number;
  /** The newest of them, so a row written since M5's release stands out. */
  newestAt: Date;
}

export interface CreditBalanceCensus {
  members: number;
  rows: number;
  lots: number;
  rowCents: number;
  journalCents: number;
  waitingCents: number;
  waiting: CreditWaitingForBackPost[];
  differences: CreditBalanceDifference[];
}

export interface CreditBalanceFacts {
  rows: readonly { id: string; memberId: string; amountCents: number }[];
  /** What the journal holds on each lot, per member its lines name (`creditLotBalances`). */
  lotBalances: ReadonlyMap<string, ReadonlyMap<string | null, number>>;
  /** What the events recorded for each row moved, credits less debits. A row with no event is absent. */
  journaledCents: ReadonlyMap<string, number>;
  unjournaled: readonly UnjournaledCreditFinding[];
}

/** The comparison itself, with no database: every difference, then what is only waiting for M9. */
export function compareCreditBalances(facts: CreditBalanceFacts): CreditBalanceCensus {
  const differences: CreditBalanceDifference[] = [];
  const add = <K>(map: Map<K, number>, key: K, cents: number) => map.set(key, (map.get(key) ?? 0) + cents);
  const rowTotals = new Map<string | null, number>();
  const journalTotals = new Map<string | null, number>();
  const waitingTotals = new Map<string | null, number>();
  const ownerOfRow = new Map(facts.rows.map((row) => [row.id, row.memberId]));

  for (const row of facts.rows) {
    add(rowTotals, row.memberId, row.amountCents);
    const journalCents = facts.journaledCents.get(row.id);
    if (journalCents !== undefined && journalCents !== row.amountCents) {
      differences.push({ class: "ROW_CENTS_DIFFER", memberId: row.memberId, creditId: row.id, rowCents: row.amountCents, journalCents });
    }
  }
  for (const [creditLotId, byMember] of facts.lotBalances) {
    const rowMemberId = ownerOfRow.get(creditLotId);
    for (const [memberId, journalCents] of byMember) {
      add(journalTotals, memberId, journalCents);
      if (rowMemberId === undefined) differences.push({ class: "JOURNAL_LOT_WITHOUT_ROW", memberId, creditLotId, journalCents });
      // A merged-away member's lines stay; the merge transfer brings what they hold on the lot to zero.
      else if (memberId !== rowMemberId && journalCents !== 0) differences.push({ class: "LOT_ON_ANOTHER_MEMBER", memberId, creditLotId, rowMemberId, journalCents });
    }
  }
  const waiting = new Map<string, CreditWaitingForBackPost>();
  for (const { memberId, class: creditClass, reason, amountCents, createdAt } of facts.unjournaled) {
    add(waitingTotals, memberId, amountCents);
    const key = JSON.stringify([memberId, creditClass, reason]);
    const group = waiting.get(key) ?? { memberId, class: creditClass, reason, rows: 0, cents: 0, newestAt: createdAt };
    waiting.set(key, { ...group, rows: group.rows + 1, cents: group.cents + amountCents, newestAt: createdAt > group.newestAt ? createdAt : group.newestAt });
  }

  const members = new Set([...rowTotals.keys(), ...journalTotals.keys()]);
  for (const memberId of members) {
    const [rowCents, waitingCents, journalCents] = [rowTotals, waitingTotals, journalTotals].map((totals) => totals.get(memberId) ?? 0) as [number, number, number];
    const differenceCents = rowCents - waitingCents - journalCents;
    if (differenceCents !== 0) differences.push({ class: "MEMBER_BALANCE_UNEXPLAINED", memberId, rowCents, waitingCents, journalCents, differenceCents });
  }

  const total = (totals: ReadonlyMap<string | null, number>) => [...totals.values()].reduce((sum, cents) => sum + cents, 0);
  const order = (value: object) => JSON.stringify(value);
  return {
    members: members.size, rows: facts.rows.length, lots: facts.lotBalances.size,
    rowCents: total(rowTotals), journalCents: total(journalTotals), waitingCents: total(waitingTotals),
    // Newest first: a short printed list must show the row most likely to be a missed posting.
    waiting: [...waiting.values()].sort((a, b) => b.newestAt.getTime() - a.newestAt.getTime() || compareOrdinal(order(a), order(b))),
    differences: differences.sort((a, b) => compareOrdinal(order(a), order(b))),
  };
}

const CREDIT_LINES = { where: { account: "MEMBER_CREDIT" }, select: { side: true, amountCents: true } } satisfies Prisma.MemberMoneyJournal$linesArgs;

/**
 * What the journal moved for each credit row: its own `credit:` or `credit-restore:` event, plus any reversal
 * recorded against it (`writeDownReversalLinkWhere`): the marks `listUnjournaledCreditRows` reads. So a row is here
 * or there, save an opening reversal's row whose grant the journal reversed: it is in neither, and only the member's
 * total holds it. An event with no credit line counts as zero, not as absent.
 */
async function readJournaledCents(db: Prisma.TransactionClient, rowIds: readonly string[] | null): Promise<Map<string, number>> {
  const cents = new Map<string, number>();
  const add = (rowId: string, lines: readonly Parameters<typeof signedCredit>[0][]) =>
    cents.set(rowId, lines.reduce((sum, line) => sum + signedCredit(line), cents.get(rowId) ?? 0));
  for (const prefix of [CREDIT_EVENT_KEY_PREFIX, eventKeyPrefixOf(memberMoneyEventKeys.creditRestore)]) {
    const events = await db.memberMoneyEvent.findMany({
      where: { eventKey: rowIds ? { in: rowIds.map((id) => `${prefix}${id}`) } : exactPrefix(prefix) }, select: { eventKey: true, journal: { select: { lines: CREDIT_LINES } } },
    });
    for (const event of events) add(event.eventKey.slice(prefix.length), event.journal?.lines ?? []);
  }
  const reversals = await db.memberMoneySourceLink.findMany({
    where: { ...writeDownReversalLinkWhere, ...(rowIds ? { sourceId: { in: [...rowIds] } } : {}) }, select: { sourceId: true, journal: { select: { lines: CREDIT_LINES } } },
  });
  for (const link of reversals) add(link.sourceId, link.journal.lines);
  return cents;
}

/**
 * Read and compare, given the unjournaled rows of the SAME snapshot (`listUnjournaledCreditRows`). With `memberIds`, those
 * members' rows and journal alone, and whatever the journal holds for anyone else on a lot of theirs.
 */
export async function readCreditBalanceCensus(db: Prisma.TransactionClient, unjournaled: readonly UnjournaledCreditFinding[], memberIds?: readonly string[]): Promise<CreditBalanceCensus> {
  const rows = await db.memberCredit.findMany({ where: memberIds ? { memberId: { in: [...memberIds] } } : {}, select: { id: true, memberId: true, amountCents: true } });
  const rowIds = memberIds ? rows.map((row) => row.id) : null;
  return compareCreditBalances({
    rows,
    lotBalances: await creditLotBalances(db, rowIds ? { OR: [{ memberId: { in: [...memberIds!] } }, { creditLotId: { in: rowIds } }] } : {}),
    journaledCents: await readJournaledCents(db, rowIds),
    unjournaled,
  });
}
