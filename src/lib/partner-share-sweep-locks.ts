import type { Prisma } from "@prisma/client";

import { acquireLodgeCapacityLock } from "@/lib/capacity";
import { tryAcquireLodgeCapacityLock } from "@/lib/lodge-capacity-lock";
import type { prisma } from "@/lib/prisma";

// ---------------------------------------------------------------------------
// Partner-share sweep locks (#1756, #2595)
//
// Which lodges a partner-share sweep may judge or delete in, and the helpers
// that take their capacity keys. Merge's coverage proof re-runs
// `partnerShareGuestRowLodgeIds` from `partner-share-unbacked-sweep.ts`.
// The sweeps themselves are `partner-share-sweep.ts` (#1756, a named pair or
// one member) and `partner-share-unbacked-sweep.ts` (#2595, member merge).
// This module imports neither, so the direction stays locks <- sweeps.
// ---------------------------------------------------------------------------

/** The client a partner-share sweep reads and writes through: a transaction, or the pool in a test. */
export type PartnerShareSweepDb = Prisma.TransactionClient | typeof prisma;

/**
 * Thrown when the sweep would be operating in a lodge the caller does not hold
 * the capacity key for (#2595, #2672). Two things raise it, and the `lodgeIds`
 * it carries mean slightly different things in each case:
 *
 *  - the COVERAGE proof: one of these members holds a guest row at a lodge
 *    outside the locked prefix, so a bed could be placed for them there without
 *    ever contending on a key this transaction holds — even if no shared double
 *    exists there yet; or
 *  - the per-candidate check: a row the sweep is about to judge sits in a room
 *    belonging to a lodge outside the prefix.
 *
 * Both are only reachable if a lodge appeared for one of these members AFTER
 * the prefix derived its set — a booking guest row added in a new lodge by a
 * concurrent writer, or a legacy allocation whose room has drifted out of its
 * booking's lodge. Acting anyway would mutate bed inventory in a lodge this
 * transaction never serialised against, so the caller must roll back and let
 * the operator retry; the retry derives the new lodge and covers it.
 */
export class UnlockedPartnerShareLodgeError extends Error {
  constructor(public readonly lodgeIds: string[]) {
    super(
      `Future shared-double reconciliation found candidate rows in unlocked lodge(s): ${lodgeIds.join(", ")}`,
    );
    this.name = "UnlockedPartnerShareLodgeError";
  }
}

/**
 * The lodges of every FUTURE bed allocation these members already hold — the
 * rows a partner-share sweep may judge or delete in this transaction.
 *
 * A conservative over-lock: it also names a lodge where the member merely has
 * an unshared future placement. It cannot MISS the lodge of a shared bed-night
 * whose counterpart belongs to another booking, because both occupants sit on
 * the same bed, hence in the same room and the same lodge.
 *
 * `today` is the club's day as the UTC-midnight `@db.Date` encoding
 * (`INV-DATE-026`), handed down from the caller that resolved it OUTSIDE its
 * transaction (#3123, `INV-LOCK-004`). This runs on a transaction client with
 * the global cohort key already held, so it resolves nothing itself.
 */
export async function futurePartnerShareAllocationLodgeIds(
  tx: Prisma.TransactionClient,
  uniqueMemberIds: string[],
  today: Date,
): Promise<string[]> {
  const allocationLodges = await tx.bedAllocation.findMany({
    where: {
      stayDate: { gte: today },
      bookingGuest: { memberId: { in: uniqueMemberIds } },
    },
    select: { room: { select: { lodgeId: true } } },
  });
  return allocationLodges
    .map((allocation) => allocation.room.lodgeId)
    .filter((lodgeId): lodgeId is string => Boolean(lodgeId));
}

/**
 * The lodges of EVERY booking these members hold a guest row on — past, present
 * and future alike — i.e. the lodges a placement for them could land in while
 * this transaction runs, whether or not a bed allocation exists there yet and
 * whether or not the guest's stay is in the future today (#2595, #2672).
 *
 * This is the derivation that lets a caller drop the global cohort key, so its
 * completeness argument is the whole safety case and is spelled out here:
 *
 *  - A `BedAllocation` row exists only for a `BookingGuest` (`bookingGuestId`
 *    is NOT NULL and FK-constrained), so no placement can name a member who has
 *    no guest row.
 *  - Every allocating writer picks its rooms from the guest's OWN booking's
 *    lodge (`roomsForBooking`/`roomsAtLodge` in `bed-allocation.ts`, and the
 *    lodge-scoped room reads in `bed-allocation-rooms.ts`), and both
 *    `Booking.lodgeId` and `LodgeRoom.lodgeId` are NOT NULL, so the allocation's
 *    lodge is the booking's lodge.
 *  - `Booking.lodgeId` is never written after create (no writer updates it), so
 *    a guest row's lodge is fixed for the life of the row. That third bullet is
 *    the ONLY one of the three that nothing in the schema enforces — the column
 *    is NOT NULL but perfectly updatable — so it is pinned by a census instead:
 *    `bed-allocation-lock-topology-contract.test.ts` -> "no writer moves a
 *    Booking between lodges" fails the build on any `booking.update`/
 *    `updateMany`/`upsert` data block or raw `UPDATE "Booking" … SET "lodgeId"`
 *    that would break it. Breaking it would reopen this hole in its SILENT
 *    form: merge would derive lodge {A}, the booking would move to B under no
 *    key merge holds (a `Booking` update takes no lock on `Member`, so the
 *    `FOR UPDATE` below does not fence it), and the sweep would judge bed
 *    inventory at B with no refusal at all — strictly worse than #2672's own
 *    class, which at least 409s. Moving a booking between lodges therefore
 *    needs the guest-date writers to take a `member-lifecycle:` tier first
 *    (issue #2672 Option 2), not a quiet `lodgeId` write.
 *
 * WHY THERE IS NO DATE FILTER HERE, and why there used to be (#2672). This
 * query used to ask for FUTURE guest-nights only —
 * `BookingGuest.stayEnd >= today OR any BookingGuestNight.stayDate >= today` —
 * and the three bullets above were offered as its completeness argument. They
 * do not support it. Every one of them is about an IMMUTABLE or FK-constrained
 * column; every column the old filter tested is MUTABLE, and three production
 * writers move them while holding `pg_advisory_xact_lock(1)` plus their own
 * booking's lodge key and NO `member-lifecycle:` or `member-partner-link:` key
 * — the only keys merge still holds once it has dropped the global one:
 *
 *  - `modifyBookingDates` and `adminShiftBookingDates`
 *    (`booking-date-modification-service.ts`) under `adminOverride`, whose
 *    documented purpose includes moving a fully-past booking's dates; and
 *  - `modifyBookingBatch` via `buildInProgressGuestRangePlan`
 *    (`booking-edit-guest-ranges.ts`), which needs NO override and no admin
 *    role: extending an in-progress booking's check-out widens EVERY remaining
 *    guest's `stayEnd` to the new check-out, including a partial-stay guest
 *    whose own nights had already finished.
 *
 * Each is followed in its own transaction by
 * `reconcileBedAllocationsForBookingWithLodgeLockHeld`, so it also creates the
 * new `BedAllocation` rows on the newly-future nights. A booking at lodge Y
 * whose guest-nights were ALL in the past when the old query ran was therefore
 * invisible to it, and could acquire future nights mid-merge in a lodge merge
 * held no key for. `Booking.lodgeId` being immutable never helped: the lodge
 * does not move, the NIGHTS do.
 *
 * Dropping the filter removes that class of escape outright, because the
 * property this query now reads — "these members have a guest row on a booking
 * at lodge L" — cannot be falsified by any date write. It is the same choice,
 * for the same reason, as the deliberate absence of a `Booking.status` filter
 * below: over-locking on state a racing writer can change is the safe
 * direction, and this query's job is coverage, not precision.
 *
 * What it costs, stated at the size it actually is rather than as a bound. A
 * member who has ever held a guest row at every lodge makes merge take EVERY
 * lodge's capacity key. "Bounded by the club's lodge count rather than by the
 * member's booking history" is true and, on its own, misleading:
 * `docs/multi-lodge/README.md` records that the club operates TWO lodges with a
 * plausible future third, so for any long-standing member that bound IS the
 * whole club. Read plainly: for the merge's whole 120s budget, every booking
 * create, confirm, capture, cancel-with-reconcile, board place/move/remove and
 * admin date shift at either lodge queues on a key merge holds, on its own 5s
 * Prisma budget, and is REJECTED with `P2028` having written nothing — not
 * merely delayed. What dropping `lock(1)` still buys is real but narrower than
 * it sounds: only the writers that take the global key and NO lodge key (the
 * settlement/cancel claim transactions) are served, because #2593 already made
 * the allocation-participating confirmed-create and cancellation paths compose
 * global -> lodge. The shape is the convoy documented at
 * `docs/CONCURRENCY_AND_LOCKING.md` -> "Merge joins the bed-allocation cohort",
 * measured there at ~114s waits. The alternative considered and rejected was
 * giving the three guest-date writers a `member-lifecycle:` tier of their own —
 * see that section for why a member-family key on a money path was the worse
 * trade.
 *
 * Deliberately NOT filtered by `Booking.status`. Status transitions serialise on
 * the global cohort key, which merge no longer holds, so a booking that is not
 * allocatable when the set is derived could become allocatable while the merge
 * runs. Reading the immutable member ids and over-locking on a mutable status is
 * the safe direction; narrowing on status would reintroduce exactly the hole
 * this query closes.
 *
 * The one thing this read alone still cannot promise is that the SET does not
 * grow: a guest row naming one of these members could be inserted at a lodge
 * they have never booked, after this runs. That is closed separately and
 * positively by `assertPartnerShareLodgeCoverageWithLocksHeld`
 * (`partner-share-unbacked-sweep.ts`), which
 * re-runs this query under merge's `Member … FOR UPDATE` — the point after
 * which no such insert can commit — and refuses the merge if the set grew.
 */
export async function partnerShareGuestRowLodgeIds(
  db: PartnerShareSweepDb,
  uniqueMemberIds: string[],
): Promise<string[]> {
  const guestRows = await db.bookingGuest.findMany({
    where: { memberId: { in: uniqueMemberIds } },
    select: { booking: { select: { lodgeId: true } } },
  });
  // A guest whose booking relation is absent names no lodge. Reading
  // `lodgeId` off that missing booking threw before the residual-reference
  // refusal could run.
  return guestRows
    .map((guest) => guest.booking?.lodgeId)
    .filter((lodgeId): lodgeId is string => Boolean(lodgeId));
}

/**
 * Acquire the complete lock prefix for a transaction that will invalidate
 * future partner-shared placements. Call this before any member/link mutation:
 * the sweep may touch allocations in several lodges, so the canonical order is
 * global cohort, then every affected lodge in sorted order, then any member
 * lifecycle locks owned by the caller.
 *
 * Used by the #1756 pair/member sweep callers (link dissolve, deactivation,
 * age-tier correction, seasonal reassignment, bulk update, account-deletion
 * approval). Member merge takes the narrower
 * {@link acquireMemberMergePartnerSharedLodgeLocks} instead — see that helper
 * for why, and `docs/CONCURRENCY_AND_LOCKING.md` for the composed orders.
 * Neither may take the lodge tier after a member-lifecycle key: these helpers
 * are what keep every caller on the documented global -> lodge -> member order.
 *
 * `today` bounds the "future allocations" read that derives the lodge set. It
 * is the club's day, resolved by the caller BEFORE it opened this transaction
 * and passed in as a value (#3123, `INV-LOCK-004`): the global cohort key is
 * taken on the first line below, so resolving the club's persisted timezone
 * from here would take a second pooled connection under
 * `pg_advisory_xact_lock(1)`. Pass the SAME value to the sweep that follows,
 * or the lock prefix and the sweep can be derived from two different days
 * across club midnight.
 */
export async function acquireFuturePartnerSharedAllocationLocks(
  tx: Prisma.TransactionClient,
  memberIds: readonly string[],
  today: Date,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
  const uniqueMemberIds = [...new Set(memberIds.filter(Boolean))];
  if (uniqueMemberIds.length === 0) return;

  const lodgeIds = [
    ...new Set(
      await futurePartnerShareAllocationLodgeIds(tx, uniqueMemberIds, today),
    ),
  ].sort();
  for (const lodgeId of lodgeIds) {
    await acquireLodgeCapacityLock(tx, lodgeId);
  }
}

/**
 * Lodges a member-merge partner-share sweep must cover: future allocations
 * plus every guest-row booking, sorted and de-duplicated.
 *
 * The opening prefix and each attempt's re-lock both use this list. A second
 * copy would let a retry cover a different set from the one a fresh merge
 * locks at the top. The two reads stay sequential because they share one
 * interactive transaction client. An empty member set reads nothing.
 */
async function partnerShareAffectedLodgeIds(
  tx: Prisma.TransactionClient,
  memberIds: readonly string[],
  today: Date,
): Promise<string[]> {
  const uniqueMemberIds = [...new Set(memberIds.filter(Boolean))];
  if (uniqueMemberIds.length === 0) return [];
  const allocationLodgeIds = await futurePartnerShareAllocationLodgeIds(
    tx,
    uniqueMemberIds,
    today,
  );
  const guestNightLodgeIds = await partnerShareGuestRowLodgeIds(
    tx,
    uniqueMemberIds,
  );
  return [...new Set([...allocationLodgeIds, ...guestNightLodgeIds])].sort();
}

/**
 * Member merge's partner-share prefix (#2595): every affected lodge capacity
 * key in sorted order and NOTHING ELSE — no global cohort `lock(1)`.
 *
 * Merge is the one partner-share caller that cannot afford the global key. An
 * advisory xact lock is released only at COMMIT and merge runs with a 120s
 * budget because it makes hundreds of sequential round-trips, so holding
 * `lock(1)` for a whole merge excludes every cancel/capture/settle/refund and
 * every bed-allocation writer in the club for that entire window — writers whose
 * own transactions run on Prisma's default 5s budget and are rejected with
 * `P2028` rather than served. The #1756 callers are all short transactions, so
 * they keep the global key.
 *
 * Dropping it is only sound because the lodge set is derived from BOTH sources
 * (see {@link partnerShareGuestRowLodgeIds}): the lodges the members already
 * hold future allocations in, and the lodges of every booking they hold a guest
 * row on at all — the second read carries NO date filter, because the columns a
 * date filter would test are the ones a concurrent writer can move (#2672).
 * Every writer that could create, move or invalidate a future shared double in
 * a lodge takes that lodge's capacity key
 * (`docs/CONCURRENCY_AND_LOCKING.md` -> "The counterpart inventory is
 * deliberate"), so covering every lodge a placement could land in is equivalent
 * to covering the cohort for the rows this sweep judges — without serialising
 * the club.
 *
 * Immutable pre-lock keys: `memberIds` come from the request, and `today` is
 * the club's day resolved by the caller BEFORE this transaction opened (#3123,
 * `INV-LOCK-004`) — merge runs on a 120s budget holding every affected lodge
 * key, so resolving the club's persisted timezone from in here is exactly the
 * second-connection hazard the locking guide forbids. Everything else the set
 * is derived FROM is re-read under the locks by the sweep itself.
 *
 * Call it BEFORE any member-lifecycle key, exactly like its sibling; the
 * documented order is lodge -> member and merge's own hosting policy-set key
 * comes before both.
 *
 * Returns the sorted lodge ids it locked, so the caller can hand them to
 * `sweepUnbackedFutureSharedDoublesWithLocksHeld` and have the sweep
 * REFUSE rather than touch a row in a lodge this prefix does not cover. The
 * derivation argument above is thereby enforced at run time instead of trusted:
 * the sweep re-derives the same set under merge's `Member … FOR UPDATE` (see
 * `assertPartnerShareLodgeCoverageWithLocksHeld`) and refuses if a lodge
 * appeared in between, and separately refuses on any candidate row whose own
 * room sits outside the set.
 */
export async function acquireMemberMergePartnerSharedLodgeLocks(
  tx: Prisma.TransactionClient,
  memberIds: readonly string[],
  today: Date,
): Promise<string[]> {
  const lodgeIds = await partnerShareAffectedLodgeIds(tx, memberIds, today);
  for (const lodgeId of lodgeIds) {
    await acquireLodgeCapacityLock(tx, lodgeId);
  }
  return lodgeIds;
}

/**
 * Lock lodges these members gained after the opening prefix, without waiting.
 *
 * A participant attempt that cannot take every Member row rolls its savepoint
 * back, releasing every row it wrote, and only then waits (#4876). A booking
 * writer can commit in that gap — an approval that links one of these members
 * as a guest at a lodge the prefix never saw. The next attempt re-runs the
 * same two reads and try-locks each new lodge before it moves anything. The
 * try-lock is inside the attempt's savepoint: a rolled-back attempt releases
 * it, and a successful one keeps it until the merge commits.
 *
 * It does not wait. This transaction already holds member-lifecycle keys, and
 * waiting for a lodge key after those would invert lodge → member. A miss
 * throws {@link UnlockedPartnerShareLodgeError} for every lodge this call
 * still needed; the merge refuses, and the operator's retry takes the wider
 * set at the top of a new transaction, in order.
 *
 * `alreadyLockedLodgeIds` is the prefix this transaction already holds. Those
 * keys are not requested again: a second acquisition inside this savepoint
 * would be released with the attempt and could drop the prefix hold. The
 * return value is the union, which is the set the coverage proof must be
 * handed: a lodge that appears after this call is still drift.
 */
export async function lockPartnerShareLodgesAppearedSincePrefix(
  tx: Prisma.TransactionClient,
  memberIds: readonly string[],
  today: Date,
  alreadyLockedLodgeIds: readonly string[],
): Promise<string[]> {
  const held = new Set(alreadyLockedLodgeIds);
  const missing = (await partnerShareAffectedLodgeIds(tx, memberIds, today)).filter(
    (lodgeId) => !held.has(lodgeId),
  );
  for (const lodgeId of missing) {
    if (!(await tryAcquireLodgeCapacityLock(tx, lodgeId))) {
      throw new UnlockedPartnerShareLodgeError(missing);
    }
    held.add(lodgeId);
  }
  return [...held].sort();
}
