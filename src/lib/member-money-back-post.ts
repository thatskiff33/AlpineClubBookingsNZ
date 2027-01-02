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
 * says (`-dates.ts`), never the day of the run. Where account credit is not in
 * the journal yet, the cash is posted and not collected, so the credit can go
 * first when part 3 posts it.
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
import { isBookingJournalInactive, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { formatCents } from "@/lib/utils";
import { isTransactionTimeLimit } from "@/lib/prisma-errors";
import { leftOut, plainMessage, postBookingHistory, type TrialContext } from "@/lib/member-money-back-post-booking";
import { currentPaymentOf, postGroupHistory, readJoinerOf } from "@/lib/member-money-back-post-group";
import { isGroupOutcome, joinerIdsOf, type TrialGroupOutcome, type TrialGroupPayment } from "@/lib/member-money-back-post-group-report";
import type { MemberMoneyTrial, TrialLock, TrialOutcome, TrialRefusal } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** Between two bookings or groups, so whatever waits on the club-wide key gets a turn. */
export const TRIAL_PAUSE_MS = 250;

/** What one transaction posts: a booking, with the joiner's organiser where one has still to pay for it, or a paid group. */
type Subject = { kind: "booking"; bookingId: string; awaitingOrganiser: string | null } | { kind: "group"; settlementId: string };
/** What it came to. An organiser can pay for a joiner between the run's read of it and these locks: then the whole group is what to try. */
type Posted = TrialOutcome | { kind: "PAID_FOR_SINCE"; organiserBookingId: string };

async function postSubject(tx: Tx, subject: Subject, context: TrialContext, onGlobalLock: () => void): Promise<Posted> {
  if (subject.kind === "group") return postGroupHistory(tx, subject.settlementId, context, onGlobalLock);
  const { bookingId, awaitingOrganiser } = subject;
  if (awaitingOrganiser !== null && await lockBookingForBackPost(tx, bookingId, onGlobalLock) && (await readJoinerOf(tx, bookingId))?.isPaid) {
    return { kind: "PAID_FOR_SINCE", organiserBookingId: awaitingOrganiser };
  }
  return postBookingHistory(tx, bookingId, context, onGlobalLock);
}

/** Ends a booking's or group's transaction with its outcome. Thrown for every one, ready or not: this is the rollback. */
class TrialRollback extends Error {
  constructor(readonly outcome: Posted) {
    super("member-money trial: rolled back");
    this.name = "TrialRollback";
  }
}

/** What a transaction that failed says of its booking or group; a refusal of the journal's own is caught where the dollars are known. */
function failureWords(error: unknown, id: string): { reason: TrialRefusal; detail: string } {
  const message = plainMessage(error, id);
  if (isLockTimeout(error)) return { reason: "LOCK_TIMEOUT", detail: `another writer held these records too long (${message})` };
  if (isTransactionTimeLimit(error)) return { reason: "TOOK_TOO_LONG", detail: `it did not finish within ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds` };
  return { reason: "UNEXPECTED_ERROR", detail: message };
}

/** One booking or group, in a transaction that always throws its rollback. The only place this command opens one. */
async function tryOne(client: Pick<PrismaClient, "$transaction">, subject: Subject, context: TrialContext): Promise<{ outcome: Posted | { kind: "FAILED"; error: unknown }; lock: TrialLock | null }> {
  let lockedAt: number | null = null;
  const of = subject.kind === "group" ? subject.settlementId : subject.bookingId;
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

type RunClient = Pick<PrismaClient, "$transaction" | "booking" | "groupBookingSettlement">;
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

export async function runMemberMoneyTrial(args: {
  client: RunClient;
  /** These bookings only, in this order; otherwise every booking by id. */
  bookingIds?: readonly string[] | null;
  /** The first so many bookings, a whole group counting as one. */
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
  const report = (outcome: TrialOutcome, lock: TrialLock | null) => {
    if (lock) locks.push(lock);
    outcomes.push(outcome);
    args.onOutcome?.(outcome);
  };
  const named = args.bookingIds && args.bookingIds.length > 0 ? [...new Set(args.bookingIds)] : null;
  const limit = named ? null : args.limit ?? null;
  const seen = new Set<string>();
  /** Each group tried, with the joiners its outcome speaks for; null where its transaction failed before they were read. */
  const groupsDone = new Map<string, readonly string[] | null>();
  let tried = 0;
  const next = async () => {
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, args.pauseMs ?? TRIAL_PAUSE_MS));
    tried += 1;
  };
  /** The organiser paid for this joiner after the run had tried their group: never dropped, and never posted without the rest. */
  const paidDuringTheRun = (bookingId: string) => report(leftOut(bookingId, "PAID_DURING_THE_RUN", "the organiser paid for this booking after the run had tried the rest of the group", null), null);
  const oneGroup = async ({ settlementId, organiserBookingId, payment }: PaidGroup, joinerId: string | null) => {
    const spokenFor = groupsDone.get(settlementId);
    if (spokenFor !== undefined) {
      if (joinerId !== null && spokenFor !== null && !spokenFor.includes(joinerId)) paidDuringTheRun(joinerId);
      return;
    }
    await next();
    const { outcome, lock } = await tryOne(args.client, { kind: "group", settlementId }, context);
    if (outcome.kind === "PAID_FOR_SINCE") throw new Error("a group is never another group's joiner");
    const said: TrialGroupOutcome | Exclude<typeof outcome, { kind: "FAILED" }> = outcome.kind === "FAILED" ? { kind: "GROUP_LEFT_OUT", settlementId, organiserBookingId, payments: [payment], ...failureWords(outcome.error, settlementId), joiner: null, gaps: [], figures: null } : outcome;
    groupsDone.set(settlementId, isGroupOutcome(said) ? joinerIdsOf(said) : null);
    report(said, lock);
  };
  const one = async (bookingId: string) => {
    seen.add(bookingId);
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
    if (outcome.kind !== "FAILED") return report(outcome, lock);
    const { reason, detail } = failureWords(outcome.error, bookingId);
    report(leftOut(bookingId, reason, detail, null), lock);
  };

  if (named) {
    const found = await args.client.booking.findMany({ where: { id: { in: named } }, orderBy: { id: "asc" }, select: { id: true } });
    const missing = named.filter((id) => !found.some((booking) => booking.id === id));
    if (missing.length > 0) throw new Error(`No booking ${missing.join(", ")} in this database.`);
    for (const id of named) await one(id);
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
  }
  const whole = named === null && limit === null;
  // A group whose joiners have all gone still took the money, and is still owed its turn; so is one first paid for after
  // the run had passed its joiners, which the list read at the start does not have.
  if (whole) for (const group of (await readPaidGroups(args.client)).values()) await oneGroup(group, null);
  return { outcomes, locks, acknowledgementsNotFound: whole ? acknowledgements.filter((entry) => !seen.has(entry.bookingId)) : [] };
}
