import type { MemberMoneyAccount, Prisma } from "@prisma/client";
import { formatCentsPlain } from "../../utils";
import { bookingsCreditRowsWhere } from "../../member-credit-booking-rows";
import { readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyConservationProblems } from "./application-state";
import { chargeLegsOf, eventPosted, readBookingLiveChargeCents } from "./booking-journal-read";
import { rowsJournaledByReversal } from "./credit-posting";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { memberMoneyChainTip } from "./refund-family";

/**
 * WHAT THE JOURNAL HOLDS OF ONE BOOKING, FOR M9'S JUDGEMENT (#4521, Ledger M9). Reads only, inside the transaction
 * that has just posted the booking's history (`member-money-back-post.ts`), so what is judged is what was posted.
 */

type Db = Prisma.TransactionClient;

export interface BookingJournalPosition {
  /** Whether the booking's R01 is in the journal: without it no door posts its money. */
  inJournal: boolean;
  /** Journals naming the booking on any line: compared before and after, whether history had anything left to post. */
  journals: number;
  chargeCents: number;
  /** Net Stripe clearing: card captures less card refunds. */
  cardCents: number;
  /** Net bank and cash together: a hand-back of a cash payment can go by bank. */
  bankAndCashCents: number;
  /** What the booking's receivable stands at: above 0 the member owes, below 0 the club holds more than it charged. */
  receivableCents: number;
  /** Refunds the club still owes. */
  refundPayableCents: number;
  /** Money handed back by bank or in cash that answers no debt. (A card refund that answers none is the refund census's.) */
  unappliedHandBackCents: number;
  /** The caps the refund and receipt applications must keep (C1, C3, C4), each as `<cap>: <what broke it>`, naming no fresh row id. */
  capProblems: string[];
}

export async function readBookingJournalPosition(tx: Db, bookingId: string): Promise<BookingJournalPosition> {
  const lines = await tx.memberMoneyLine.findMany({ where: { bookingId }, select: { account: true, side: true, amountCents: true, journalId: true,
    journal: { select: { reversedBy: { select: { id: true } }, event: { select: { kind: true } } } } } });
  const debit = (...accounts: MemberMoneyAccount[]) => lines.filter((line) => accounts.includes(line.account))
    .reduce((sum, line) => sum + (line.side === "DEBIT" ? line.amountCents : -line.amountCents), 0);
  const byHand = new Set(lines.filter((line) => line.side === "CREDIT" && (line.account === "BANK" || line.account === "CASH") && line.journal.event.kind === "REFUND" && !line.journal.reversedBy).map((line) => line.journalId));
  const state = await readMemberMoneyApplicationState(tx, bookingId);
  return {
    inJournal: await eventPosted(tx, memberMoneyEventKeys.bookingCharge(bookingId)),
    journals: new Set(lines.map((line) => line.journalId)).size,
    chargeCents: await readBookingLiveChargeCents(tx, bookingId),
    cardCents: debit("STRIPE_CLEARING"),
    bankAndCashCents: debit("BANK", "CASH"),
    receivableCents: debit("MEMBER_RECEIVABLE"),
    refundPayableCents: 0 - debit("REFUND_PAYABLE"),
    unappliedHandBackCents: lines.filter((line) => byHand.has(line.journalId) && line.account === "MEMBER_RECEIVABLE" && line.side === "DEBIT").reduce((sum, line) => sum + line.amountCents, 0),
    capProblems: memberMoneyConservationProblems(state).map(({ identity, problem }) => {
      // C1 names a line by its id, which a rolled-back run mints afresh each time; its account and amount do not move.
      const line = state.sources.find((source) => source.id === identity);
      return `${problem}: ${line ? `a ${line.account} line of ${formatCentsPlain(line.amountCents)}` : identity}`;
    }),
  };
}

/**
 * The booking's account credit rows the journal does not hold yet, summed as each would move the receivable once it
 * posts: credit spent on the booking takes it down (`usedCents`), credit given back or issued takes it up
 * (`givenBackCents`). They are part 3's to post (ALP-1420).
 */
export async function readBookingUnpostedCredit(tx: Db, bookingId: string): Promise<{ rows: number; usedCents: number; givenBackCents: number }> {
  const rows = await tx.memberCredit.findMany({ where: bookingsCreditRowsWhere([bookingId]), select: { id: true, amountCents: true } });
  if (rows.length === 0) return { rows: 0, usedCents: 0, givenBackCents: 0 };
  const keysOf = (id: string) => [memberMoneyEventKeys.credit(id), memberMoneyEventKeys.creditRestore(id)];
  const events = await tx.memberMoneyEvent.findMany({ where: { eventKey: { in: rows.flatMap((row) => keysOf(row.id)) } }, select: { eventKey: true } });
  const posted = new Set<string>(events.map((event) => event.eventKey));
  const reversing = await rowsJournaledByReversal(tx, rows.map((row) => row.id));
  const unposted = rows.filter((row) => !keysOf(row.id).some((key) => posted.has(key)) && !reversing.has(row.id));
  return {
    rows: unposted.length,
    usedCents: unposted.reduce((sum, row) => sum + Math.max(0, -row.amountCents), 0),
    givenBackCents: unposted.reduce((sum, row) => sum + Math.max(0, row.amountCents), 0),
  };
}

/**
 * How much of a charge collected above its amount its own cuts explain: a collection never takes more than the charge
 * then stood at, so an excess is right only as far as the charge came down after the last one. $200.00 collected,
 * then cancelled keeping $100.00: $100.00. The live journal holds such a booking until its refund goes out
 * (`docs/MAINTENANCE.md`, `OVER_COLLECTED`).
 */
export async function readChargeCutSinceCollectedCents(tx: Db, bookingId: string): Promise<number> {
  const at = { journal: { select: { event: { select: { recordedAt: true } } } } } as const;
  const collected = await tx.memberMoneyApplication.findMany({ where: { reversesApplicationId: null, obligation: { is: { kind: "CHARGE" } }, sourceLine: { is: { bookingId } } }, select: at });
  if (collected.length === 0) return 0;
  const last = Math.max(...collected.map(({ journal }) => journal.event.recordedAt.getTime()));
  const legs = await tx.memberMoneyLine.findMany({ where: chargeLegsOf([bookingId]), select: { journalId: true, side: true, amountCents: true, grossCents: true, ...at } });
  const centsOf = (leg: (typeof legs)[number]) => (leg.side === "CREDIT" ? 1 : -1) * (leg.grossCents ?? leg.amountCents);
  const movedAfter = legs.filter(({ journal }) => journal.event.recordedAt.getTime() > last).reduce((sum, leg) => sum + centsOf(leg), 0);
  // Recorded in the same instant, which came first is not known: only a journal that cut the charge can be the later one.
  const sameInstant = new Map<string, number>();
  for (const leg of legs.filter(({ journal }) => journal.event.recordedAt.getTime() === last)) sameInstant.set(leg.journalId, (sameInstant.get(leg.journalId) ?? 0) + centsOf(leg));
  return Math.max(0, -(movedAfter + [...sameInstant.values()].reduce((sum, cents) => sum + Math.min(0, cents), 0)));
}

/** Which of these old ledger lines a journal batch already holds. */
export async function readBridgedLineIds(tx: Db, lineIds: readonly string[]): Promise<Set<string>> {
  const links = await tx.memberMoneySourceLink.findMany({ where: { bookingLedgerLineId: { in: [...lineIds] } }, select: { bookingLedgerLineId: true } });
  return new Set(links.flatMap((link) => link.bookingLedgerLineId ?? []));
}

/** Whether an event that can be taken back and given again stands now: its latest posting is not reversed. */
export async function journalEventStands(tx: Db, base: MemberMoneyEventKey): Promise<boolean> {
  return eventPosted(tx, await memberMoneyChainTip(tx, base));
}

/**
 * RUN THE JOURNAL'S DEFERRED CHECKS NOW. PostgreSQL runs them at commit (balanced batches, whole journals, the caps),
 * so a transaction that is rolled back never meets them, and a broken batch would read as fine. Every one runs here,
 * once, after the last posting; a refusal throws.
 */
export async function runDeferredJournalChecks(tx: Db): Promise<void> {
  await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
}
