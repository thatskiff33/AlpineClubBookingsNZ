import "server-only";

/**
 * THE MEMBER-MONEY TRIAL RUN: WHAT THE JOURNAL WOULD HOLD OF EVERY OLD BOOKING
 * (#4521, Ledger M9 part 2a; design `docs/design/member-money-ledger.md`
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
 * GROUPS WAIT (ALP-1441). A place its organiser paid for is judged with its
 * whole group, so it is not run here: each paid group is listed once.
 *
 * CONCURRENCY (`INV-LOCK-001` to `003`). The locks are the booking-ledger
 * back-post's, taken only through `lockBookingForBackPost`; no new key, no new
 * order, no provider call. It holds the club-wide key about once a booking, so
 * it is for a restored copy, never the live site (`docs/MAINTENANCE.md`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { isLockTimeout } from "@/lib/booking-ledger-back-post-outcome";
import type { BookingLedgerAcknowledgement } from "@/lib/booking-ledger-projection-census-report";
import { getClubFormat } from "@/lib/club-format-settings";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { groupSettlementPopulationIds } from "@/lib/member-money";
import { isBookingJournalInactive, resolveBookingMoneyPostingContext } from "@/lib/member-money/doors";
import { formatCents } from "@/lib/utils";
import { isTransactionTimeLimit } from "@/lib/prisma-errors";
import { leftOut, plainMessage, postBookingHistory, type TrialContext } from "@/lib/member-money-back-post-booking";
import type { MemberMoneyTrial, TrialLock, TrialOutcome } from "@/lib/member-money-back-post-report";

type Tx = Prisma.TransactionClient;

/** Between two bookings, so whatever waits on the club-wide key gets a turn. */
export const TRIAL_PAUSE_MS = 250;

/** Ends a booking's transaction with its outcome. Thrown for every booking, ready or not: this is the rollback. */
class TrialRollback extends Error {
  constructor(readonly outcome: TrialOutcome) {
    super("member-money trial: rolled back");
    this.name = "TrialRollback";
  }
}

/** What a transaction that failed says of its booking; a refusal of the journal's own is caught where the booking's dollars are known. */
function outcomeOfFailure(bookingId: string, error: unknown): TrialOutcome {
  const message = plainMessage(error, bookingId);
  if (isLockTimeout(error)) return leftOut(bookingId, "LOCK_TIMEOUT", `another writer held this booking's records too long (${message})`, null);
  if (isTransactionTimeLimit(error)) return leftOut(bookingId, "TOOK_TOO_LONG", `it did not finish within ${LOCK1_HOLDER_TRANSACTION_BUDGET.timeout / 1000} seconds`, null);
  return leftOut(bookingId, "UNEXPECTED_ERROR", message, null);
}

/** One booking, in a transaction that always throws its rollback. The only place this command opens one. */
async function tryBooking(client: Pick<PrismaClient, "$transaction">, bookingId: string, context: TrialContext): Promise<{ outcome: TrialOutcome; lock: TrialLock | null }> {
  let lockedAt: number | null = null;
  const lock = (): TrialLock | null => (lockedAt === null ? null : { bookingId, heldMs: Math.round(performance.now() - lockedAt) });
  try {
    await client.$transaction(async (tx) => {
      throw new TrialRollback(await postBookingHistory(tx, bookingId, context, () => { lockedAt ??= performance.now(); }));
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    throw new Error("a trial transaction was saved instead of rolled back");
  } catch (error) {
    return { outcome: error instanceof TrialRollback ? error.outcome : outcomeOfFailure(bookingId, error), lock: lock() };
  }
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

type RunClient = Pick<PrismaClient, "$transaction" | "booking" | "groupBookingSettlement">;
type GroupWaiting = Extract<TrialOutcome, { kind: "GROUP_WAITS" }>;

/** Each paid group by its organiser's booking: what its places wait on. */
async function readPaidGroups(client: RunClient): Promise<Map<string, GroupWaiting>> {
  const settlements = await client.groupBookingSettlement.findMany({
    where: { id: { in: await groupSettlementPopulationIds(client as unknown as Tx) } }, orderBy: { id: "asc" },
    select: { id: true, amountCents: true, groupBooking: { select: { organiserBookingId: true } } },
  });
  const groups = new Map<string, GroupWaiting>();
  for (const { id, amountCents, groupBooking: { organiserBookingId } } of settlements) {
    const places = await client.booking.count({ where: { parentBookingId: organiserBookingId, organiserSettled: true } });
    groups.set(organiserBookingId, { kind: "GROUP_WAITS", settlementId: id, organiserBookingId, paidCents: amountCents, places });
  }
  return groups;
}

type RunBooking = { id: string; organiserSettled: boolean; parentBookingId: string | null };
const RUN_BOOKING_SELECT = { id: true, organiserSettled: true, parentBookingId: true } as const satisfies Prisma.BookingSelect;

export async function runMemberMoneyTrial(args: {
  client: RunClient;
  /** These bookings only, in this order; otherwise every booking by id. */
  bookingIds?: readonly string[] | null;
  /** The first so many bookings; a group's places do not count. */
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
  const listed = new Set<string>();
  const report = (outcome: TrialOutcome) => {
    outcomes.push(outcome);
    args.onOutcome?.(outcome);
  };
  const listGroup = (group: GroupWaiting) => {
    if (listed.has(group.settlementId)) return;
    listed.add(group.settlementId);
    report(group);
  };
  const named = args.bookingIds && args.bookingIds.length > 0 ? [...new Set(args.bookingIds)] : null;
  const limit = named ? null : args.limit ?? null;
  const seen = new Set<string>();
  let tried = 0;
  const one = async (booking: RunBooking) => {
    seen.add(booking.id);
    const group = booking.organiserSettled && booking.parentBookingId ? groups.get(booking.parentBookingId) : undefined;
    if (group) return listGroup(group);
    if (tried > 0) await new Promise((resolve) => setTimeout(resolve, args.pauseMs ?? TRIAL_PAUSE_MS));
    tried += 1;
    const { outcome, lock } = await tryBooking(args.client, booking.id, context);
    if (lock) locks.push(lock);
    report(outcome);
  };

  if (named) {
    const found = await args.client.booking.findMany({ where: { id: { in: named } }, orderBy: { id: "asc" }, select: RUN_BOOKING_SELECT });
    const missing = named.filter((id) => !found.some((booking) => booking.id === id));
    if (missing.length > 0) throw new Error(`No booking ${missing.join(", ")} in this database.`);
    for (const id of named) await one(found.find((booking) => booking.id === id)!);
  } else {
    let after: string | null = null;
    while (limit === null || tried < limit) {
      const page: RunBooking[] = await args.client.booking.findMany({ where: after === null ? {} : { id: { gt: after } }, orderBy: { id: "asc" }, take: 500, select: RUN_BOOKING_SELECT });
      if (page.length === 0) break;
      for (const booking of page) {
        if (limit !== null && tried >= limit) break;
        await one(booking);
      }
      after = page[page.length - 1]!.id;
    }
  }
  const whole = named === null && limit === null;
  // A group whose places have all gone still took the money, and is still owed its turn.
  if (whole) for (const group of groups.values()) listGroup(group);
  return { outcomes, locks, acknowledgementsNotFound: whole ? acknowledgements.filter((entry) => !seen.has(entry.bookingId)) : [] };
}
