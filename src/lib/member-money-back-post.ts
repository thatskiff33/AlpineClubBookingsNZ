import "server-only";

/**
 * THE MEMBER-MONEY TRIAL RUN: WHAT THE JOURNAL WOULD HOLD OF EVERY OLD BOOKING
 * (#4521, Ledger M9 part 2; design `docs/design/member-money-ledger.md`
 * section 8 and R26). One booking per transaction, posted whole through the live
 * doors, judged, and ALWAYS ROLLED BACK: there is no way to ask it to save.
 *
 *   1. charges    `backPostBooking` with its whole-history option: the old
 *                 ledger's lines, then R01, an R26 for each edit and review, R04
 *   2. receipts   `postBookingReceipts`, one row at a time, oldest first
 *   3. money back `postMoneyBackHistory` (`-refunds.ts`), then each receipt
 *                 collects what the charge still owes, oldest first
 *   4. a voided bank refund note nobody has answered: the booking is left out
 *                 (owner decision D2)
 *   5. the journal's deferred checks, run now: they wait for a commit that never
 *                 comes, so without this a broken entry would read as ready
 *   6. judged by the censuses the live ledger answers to
 *
 * EXAMPLE. $300.00 paid by card in March, cut by $60.00 in April and refunded:
 * charge $240.00, received $300.00, refunded $60.00, left owing $0.00. It is
 * printed, and nothing is saved.
 *
 * NEVER GUESSED. A booking that cannot be proved is left out whole and listed
 * with its reason and both figures. Every event takes the day its own record
 * says (`-dates.ts`), never the day of the run.
 *
 * ACCOUNT CREDIT (`-credit.ts`, part 3). A booking any credit was spent on, or
 * came from, is posted and judged with that member's whole credit and every
 * other booking it touched, in one transaction. A member whose credit touched
 * no booking is tried after the bookings.
 *
 * GROUPS (`-group.ts`). A joiner whose organiser paid for them is posted and
 * judged with the whole group, in one transaction, where the first of its
 * joiners falls in the run. One no organiser has paid for yet is a booking.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`). The locks are the booking-ledger
 * back-post's, taken only through `lockBookingsForBackPost`; no new key, no new
 * order, no provider call. It holds the club-wide key about once a booking, so
 * it is for a restored copy, never the live site (`docs/MAINTENANCE.md`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { lockBookingForBackPost } from "@/lib/booking-ledger-back-post";
import { isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import { getClubFormat } from "@/lib/club-format-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { groupSettlementPopulationIds } from "@/lib/member-money";
import { bookingsCreditRowsWhere } from "@/lib/member-credit-booking-rows";
import { isBookingJournalInactive, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { formatCents } from "@/lib/utils";
import { isTransactionTimeLimit } from "@/lib/prisma-errors";
import { leftOut, plainMessage, postBookingHistory, type TrialContext } from "@/lib/member-money-back-post-booking";
import { noFindings, notTried, postCreditSubject, readCreditSubject, type CreditFindings, type CreditSeed, type CreditSubject, type CreditTry } from "@/lib/member-money-back-post-credit";
import { isCreditOutcome, type TrialCreditOutcome } from "@/lib/member-money-back-post-credit-report";
import { currentPaymentOf, lockGroupForHistory, postGroupHistory, readJoinerOf } from "@/lib/member-money-back-post-group";
import { isGroupOutcome, joinerIdsOf, type TrialGroupOutcome, type TrialGroupPayment } from "@/lib/member-money-back-post-group-report";
import type { MemberMoneyTrial, TrialLock, TrialOutcome, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** Between two bookings or groups, so whatever waits on the club-wide key gets a turn. */
export const TRIAL_PAUSE_MS = 250;

/** What one transaction posts: a booking, with the joiner's organiser where one has still to pay for it; a paid group; or a member's credit with every booking it touched. */
type Subject = { kind: "booking"; bookingId: string; awaitingOrganiser: string | null } | { kind: "group"; settlementId: string } | { kind: "credit"; seed: CreditSeed; findings: CreditFindings };
/** What it came to. An organiser can pay for a joiner, or credit be spent, between the run's read of it and these locks: then the whole group, or the credit's whole subject, is what to try. */
type Posted = Exclude<TrialOutcome, TrialCreditOutcome> | CreditTry | { kind: "PAID_FOR_SINCE"; organiserBookingId: string } | { kind: "CREDIT_SINCE"; bookingId: string };

/** One of these bookings with account credit on it: read under the locks, because the run chose how to try them before. */
const bookingWithCredit = async (tx: Tx, bookingIds: readonly string[]): Promise<string | null> => {
  const row = await tx.memberCredit.findFirst({ where: bookingsCreditRowsWhere(bookingIds), select: { appliedToBookingId: true, sourceBookingId: true } });
  return bookingIds.find((id) => id === row?.appliedToBookingId || id === row?.sourceBookingId) ?? null;
};

async function postSubject(tx: Tx, subject: Subject, context: TrialContext, onGlobalLock: () => void): Promise<Posted> {
  if (subject.kind === "credit") return postCreditSubject(tx, subject.seed, subject.findings, context, onGlobalLock);
  if (subject.kind === "group") {
    const onCredit = await bookingWithCredit(tx, await lockGroupForHistory(tx, subject.settlementId, onGlobalLock));
    return onCredit ? { kind: "CREDIT_SINCE", bookingId: onCredit } : postGroupHistory(tx, subject.settlementId, context);
  }
  const { bookingId, awaitingOrganiser } = subject;
  const isThere = await lockBookingForBackPost(tx, bookingId, onGlobalLock);
  if (isThere && await bookingWithCredit(tx, [bookingId])) return { kind: "CREDIT_SINCE", bookingId };
  if (isThere && awaitingOrganiser !== null && (await readJoinerOf(tx, bookingId))?.isPaid) return { kind: "PAID_FOR_SINCE", organiserBookingId: awaitingOrganiser };
  return postBookingHistory(tx, bookingId, context);
}

/** Ends a booking's or group's transaction with its outcome. Thrown for every one, ready or not: this is the rollback. */
class TrialRollback extends Error {
  constructor(readonly outcome: Posted) {
    super("member-money trial: rolled back");
    this.name = "TrialRollback";
  }
}

/** What a transaction that failed says of its booking or group; a refusal of the journal's own is caught where the dollars are known. */
function failureWords(error: unknown, ...ids: string[]): { reason: TrialRefusal; detail: string } {
  const message = plainMessage(error, ...ids);
  if (isLockTimeout(error)) return { reason: "LOCK_TIMEOUT", detail: `another writer held these records too long (${message})` };
  if (isTransactionTimeLimit(error)) return { reason: "TOOK_TOO_LONG", detail: `it did not finish within ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds` };
  return { reason: "UNEXPECTED_ERROR", detail: message };
}

/** One booking or group, in a transaction that always throws its rollback. The only place this command opens one. */
async function tryOne(client: Pick<PrismaClient, "$transaction">, subject: Subject, context: TrialContext): Promise<{ outcome: Posted | { kind: "FAILED"; error: unknown }; lock: TrialLock | null }> {
  let lockedAt: number | null = null;
  const of = subject.kind === "group" ? subject.settlementId : subject.kind === "booking" ? subject.bookingId : "memberId" in subject.seed ? subject.seed.memberId : subject.seed.bookingId;
  const lock = (): TrialLock | null => (lockedAt === null ? null : { of, heldMs: Math.round(performance.now() - lockedAt) });
  try {
    await client.$transaction(async (tx) => {
      throw new TrialRollback(await postSubject(tx, subject, context, () => { lockedAt ??= performance.now(); }));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    throw new Error("a trial transaction was saved instead of rolled back");
  } catch (error) {
    return { outcome: error instanceof TrialRollback ? error.outcome : { kind: "FAILED", error }, lock: lock() };
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type RunClient = Pick<PrismaClient, "$transaction" | "booking" | "groupBookingSettlement" | "memberCredit">;
/** A paid group, and every joiner the organiser has paid for. */
type PaidGroup = { settlementId: string; organiserBookingId: string; payment: TrialGroupPayment };

/** Each group the organiser has paid for, now or before, by its organiser's booking. */
async function readPaidGroups(client: Pick<PrismaClient, "groupBookingSettlement">): Promise<Map<string, PaidGroup>> {
  const settlements = await client.groupBookingSettlement.findMany({
    where: { id: { in: await groupSettlementPopulationIds(client as unknown as Tx) } }, orderBy: { id: "asc" },
    select: { id: true, amountCents: true, source: true, status: true, groupBooking: { select: { organiserBookingId: true } } },
  });
  return new Map(settlements.map((settlement) => [settlement.groupBooking.organiserBookingId,
    { settlementId: settlement.id, organiserBookingId: settlement.groupBooking.organiserBookingId, payment: currentPaymentOf(settlement) }]));
}

/** The members with any account credit, or those of `among` who have some, by id. */
async function readMembersWithCredit(client: Pick<PrismaClient, "memberCredit">, among: readonly string[] | null): Promise<string[]> {
  return (await client.memberCredit.findMany({ where: among ? { memberId: { in: [...among] } } : {}, distinct: ["memberId"], orderBy: { memberId: "asc" }, select: { memberId: true } })).map((row) => row.memberId);
}

/** Which of the members named have account credit to try; the rest may still have bills or a joining fee. A name this database does not know is refused before anything runs. */
export async function chooseMembersWithCredit(client: Pick<PrismaClient, "member" | "memberCredit">, memberIds: readonly string[]): Promise<string[]> {
  if (memberIds.length === 0) return [];
  const known = (await client.member.findMany({ where: { id: { in: [...memberIds] } }, select: { id: true } })).map((member) => member.id);
  const unknown = memberIds.filter((id) => !known.includes(id));
  if (unknown.length > 0) throw new Error(`No member ${unknown.join(", ")} in this database.`);
  return readMembersWithCredit(client, memberIds);
}

export async function runMemberMoneyTrial(args: {
  client: RunClient;
  /** These bookings only, in this order, each with whatever its account credit or group ties it to; otherwise every booking by id. */
  bookingIds?: readonly string[] | null;
  /** These members' account credit, with every booking it touched, after any bookings named. */
  memberIds?: readonly string[] | null;
  /** The first so many bookings, a whole group, or a member's credit with its bookings, counting as one. */
  limit?: number | null;
  /** The owner's acknowledgement file, as the booking-ledger census reads it. */
  acknowledgements?: readonly BookingLedgerAcknowledgement[];
  /** Called as each booking finishes, so a long run shows progress. */
  onOutcome?: (outcome: TrialOutcome) => void;
  pauseMs?: number;
}): Promise<MemberMoneyTrial> {
  const acknowledgements = args.acknowledgements ?? [];
  const journal = await resolveBookingMoneyPostingContext();
  if (isBookingJournalInactive(journal)) throw new Error(`The trial has nothing to try: ${journal.detail}`);
  const format = await getClubFormat();
  const context: TrialContext = { journal, currency: format.currencyCode, acknowledgements, wholeHistory: true, money: (cents) => formatCents(cents, format) };
  const groups = await readPaidGroups(args.client);
  const outcomes: TrialOutcome[] = [];
  const locks: TrialLock[] = [];
  /** Every booking, group and member an outcome has spoken for, by its own id. */
  const told = new Set<string>();
  const report = (outcome: TrialOutcome, lock: TrialLock | null) => {
    if (lock) locks.push(lock);
    for (const id of isCreditOutcome(outcome) ? [outcome.memberId] : isGroupOutcome(outcome) ? [outcome.settlementId, ...joinerIdsOf(outcome) ?? []] : [outcome.bookingId]) told.add(id);
    outcomes.push(outcome);
    args.onOutcome?.(outcome);
  };
  const named = args.bookingIds?.length || args.memberIds?.length ? { bookingIds: [...new Set(args.bookingIds ?? [])], memberIds: [...new Set(args.memberIds ?? [])] } : null;
  const limit = named ? null : args.limit ?? null;
  const seen = new Set<string>();
  /** Each group tried, with the joiners its outcome speaks for; null where its transaction failed before they were read. */
  const groupsDone = new Map<string, readonly string[] | null>();
  let tried = 0;
  const pause = () => new Promise((resolve) => setTimeout(resolve, args.pauseMs ?? TRIAL_PAUSE_MS));
  const next = async () => {
    if (tried > 0) await pause();
    tried += 1;
  };
  /** A member's credit with every booking it touched: tried until nothing more of it fails, then every one of them said once. */
  const oneCredit = async (seed: CreditSeed, before: CreditSubject) => {
    const everyId = (subject: CreditSubject) => [...subject.memberIds, ...subject.bookingIds, ...subject.groups.keys()];
    await next();
    const findings = noFindings();
    let said: readonly TrialOutcome[] | null = everyId(before).some((id) => told.has(id)) ? [] : null;
    for (let moved = false; said === null;) {
      const known = findings.bookings.size + findings.groups.size;
      const { outcome, lock } = await tryOne(args.client, { kind: "credit", seed, findings }, context);
      if (lock) locks.push(lock);
      const subject = findings.subject ?? before;
      if (outcome.kind === "JUDGED") said = outcome.outcomes;
      else if (outcome.kind === "FAILED") said = notTried(subject, findings, failureWords(outcome.error, ...everyId(subject)));
      else if (outcome.kind === "MOVED" && moved) said = notTried(subject, findings, { reason: "LOCK_TIMEOUT", detail: "its account credit kept changing while the run waited for its locks" });
      else if (outcome.kind === "MOVED") moved = true;
      else if (outcome.kind !== "AGAIN" || findings.bookings.size + findings.groups.size === known) throw new Error(`a member's credit was tried and nothing was learned (${outcome.kind})`);
      if (said === null) await pause();
    }
    const subject = findings.subject ?? before;
    // Credit tied to what the run has already said of another booking or member: never said twice, nor dropped.
    // A group tried before this joiner's place was paid for does not speak for them.
    const since = [...subject.groups].flatMap(([id, { joinerIds }]) => (told.has(id) ? joinerIds.filter((joinerId) => !told.has(joinerId)) : []));
    if (everyId(subject).some((id) => told.has(id))) said = notTried(subject, noFindings(), { reason: "CREDIT_DURING_THE_RUN", detail: "account credit tied it to a booking or member the run had already tried" });
    for (const outcome of said.filter((each) => !told.has(isCreditOutcome(each) ? each.memberId : isGroupOutcome(each) ? each.settlementId : each.bookingId))) report(outcome, null);
    for (const joinerId of since) paidDuringTheRun(joinerId);
    for (const [settlementId, { joinerIds }] of subject.groups) groupsDone.set(settlementId, joinerIds);
    for (const id of everyId(subject)) told.add(id);
  };
  /** The organiser paid for this joiner after the run had tried their group: never dropped, and never posted without the rest. */
  const paidDuringTheRun = (bookingId: string) => report(leftOut(bookingId, "PAID_DURING_THE_RUN", "the organiser paid for this booking after the run had tried the rest of the group", null), null);
  /** Account credit reached a booking after the run chose to try it without any. */
  const creditSince = async (bookingId: string, lock: TrialLock | null) => {
    if (lock) locks.push(lock);
    return oneCredit({ bookingId }, await readCreditSubject(args.client, { bookingId }));
  };
  const oneGroup = async ({ settlementId, organiserBookingId, payment }: PaidGroup, joinerId: string | null) => {
    const spokenFor = groupsDone.get(settlementId);
    if (spokenFor !== undefined) {
      if (joinerId !== null && spokenFor !== null && !spokenFor.includes(joinerId)) paidDuringTheRun(joinerId);
      return;
    }
    await next();
    const { outcome, lock } = await tryOne(args.client, { kind: "group", settlementId }, context);
    if (outcome.kind === "CREDIT_SINCE") return creditSince(outcome.bookingId, lock);
    if (outcome.kind !== "FAILED" && !isGroupOutcome(outcome)) throw new Error(`a group came to ${outcome.kind}`);
    const said: TrialGroupOutcome = outcome.kind === "FAILED" ? { kind: "GROUP_LEFT_OUT", settlementId, organiserBookingId, payments: [payment], ...failureWords(outcome.error, settlementId), joiner: null, gaps: [], figures: null } : outcome;
    groupsDone.set(settlementId, joinerIdsOf(said));
    report(said, lock);
  };
  const one = async (bookingId: string) => {
    seen.add(bookingId);
    if (told.has(bookingId)) return;
    const subject = await readCreditSubject(args.client, { bookingId });
    if (subject.memberIds.length > 0) return oneCredit({ bookingId }, subject);
    const joiner = await readJoinerOf(args.client, bookingId);
    // A group first paid since the run began is not in the list it began with.
    const group = joiner?.isPaid ? groups.get(joiner.organiserBookingId) ?? (await readPaidGroups(args.client)).get(joiner.organiserBookingId) : undefined;
    if (group) return oneGroup(group, bookingId);
    await next();
    const { outcome, lock } = await tryOne(args.client, { kind: "booking", bookingId, awaitingOrganiser: joiner && !joiner.isPaid ? joiner.organiserBookingId : null }, context);
    if (outcome.kind === "PAID_FOR_SINCE") {
      if (lock) locks.push(lock);
      const since = (await readPaidGroups(args.client)).get(outcome.organiserBookingId);
      return since ? oneGroup(since, bookingId) : paidDuringTheRun(bookingId);
    }
    if (outcome.kind === "CREDIT_SINCE") return creditSince(bookingId, lock);
    if (outcome.kind === "AGAIN" || outcome.kind === "MOVED" || outcome.kind === "JUDGED") throw new Error(`a booking came to ${outcome.kind}`);
    if (outcome.kind !== "FAILED") return report(outcome, lock);
    const { reason, detail } = failureWords(outcome.error, bookingId);
    report(leftOut(bookingId, reason, detail, null), lock);
  };
  const oneMember = async (memberId: string) => {
    if (!told.has(memberId)) await oneCredit({ memberId }, await readCreditSubject(args.client, { memberId }));
  };

  if (named) {
    const found = await args.client.booking.findMany({ where: { id: { in: named.bookingIds } }, orderBy: { id: "asc" }, select: { id: true } });
    const missing = named.bookingIds.filter((id) => !found.some((booking) => booking.id === id));
    if (missing.length > 0) throw new Error(`No booking ${missing.join(", ")} in this database.`);
    const withCredit = await readMembersWithCredit(args.client, named.memberIds);
    const without = named.memberIds.filter((id) => !withCredit.includes(id));
    if (without.length > 0) throw new Error(`No account credit for member ${without.join(", ")} in this database.`);
    for (const id of named.bookingIds) await one(id);
    for (const id of named.memberIds) await oneMember(id);
  } else {
    let after: string | null = null;
    while (limit === null || tried < limit) {
      const page: Array<{ id: string }> = await args.client.booking.findMany({ where: after === null ? {} : { id: { gt: after } }, orderBy: { id: "asc" }, take: 500, select: { id: true } });
      if (page.length === 0) break;
      for (const booking of page) {
        if (limit !== null && tried >= limit) break;
        await one(booking.id);
      }
      after = page[page.length - 1]!.id;
    }
    // Credit that was never spent on a booking, nor came from one, is reached from no booking.
    for (const id of await readMembersWithCredit(args.client, null)) {
      if (limit !== null && tried >= limit) break;
      await oneMember(id);
    }
  }
  const whole = named === null && limit === null;
  // A group whose joiners have all gone still took the money, and is still owed its turn; so is one first paid for after
  // the run had passed its joiners, which the list read at the start does not have.
  if (whole) for (const group of (await readPaidGroups(args.client)).values()) await oneGroup(group, null);
  return { outcomes, locks, acknowledgementsNotFound: whole ? acknowledgements.filter((entry) => !seen.has(entry.bookingId)) : [] };
}
