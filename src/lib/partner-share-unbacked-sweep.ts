import type { Prisma } from "@prisma/client";

import type { BedAllocationDb } from "@/lib/bed-allocation-admin-contract";
import { sweepGuestName } from "@/lib/bed-allocation-sweep-name";
import { mayShareDoubleBedWith } from "@/lib/double-bed-sharing";
import { assertLodgeCapacityLockHeld } from "@/lib/lodge-capacity-lock";
import {
  recordPartnerShareSweepAudits,
  sweepBedNightKey,
  SWEEP_ALLOCATION_SELECT,
  type PartnerSharedSweepReason,
  type SweptPartnerSharedAllocation,
} from "@/lib/partner-share-sweep";
import {
  partnerShareGuestRowLodgeIds,
  UnlockedPartnerShareLodgeError,
} from "@/lib/partner-share-sweep-locks";

// ---------------------------------------------------------------------------
// Unbacked shared-double reconciliation (#2595)
//
// The #1756 sweep (`partner-share-sweep.ts`) answers "this NAMED pair (or this one member) stopped
// qualifying — remove their shares". Member merge cannot use it, because merge
// is not a pair-breaking event about one pair: it COLLAPSES two identities, and
// the resulting shares have to be judged one bed-night at a time.
//
// `planPartnerLinkMerge` keeps at most one CONFIRMED partner for the surviving
// master, so merging a duplicate that already had its own confirmed partner
// DROPS that link. `applyMoves` then re-points `BookingGuest.memberId` from the
// duplicate onto the master with a blanket `updateMany` and leaves every bed
// allocation exactly where it was — so the master and the duplicate's
// ex-partner are left sharing a future DOUBLE bed with no partnership behind
// it, which is precisely what `resolveSecondOccupant`/`mayShareDoubleBed`
// refuse to create in the first place. Nothing else supplies the invariant:
// merge takes no lodge tier, no lifecycle sweep covers merge, and there is no
// database trigger.
//
// Passing the pair to the #1756 sweep would be wrong in both directions. With
// `partnerMemberId` it only knows one pair, and merge can invalidate several
// bed-nights against several different counterparts. Without it, the sweep
// removes EVERY future share the member has — including the master's own,
// still-CONFIRMED share with the partner it kept, which the merge did nothing
// to invalidate.
//
// So this reconciliation is validity-driven rather than event-driven: it
// re-derives each candidate bed-night's actual two occupants and re-asks the
// single source of truth (`mayShareDoubleBedWith`, the batched form of
// `mayShareDoubleBed`) whether they may still share. Only the bed-nights that
// FAIL are swept, and only ever the `isSecondOccupant=true` row, so the primary
// keeps their bed and no partner can be orphaned. Being validity-driven it is
// also idempotent and safe to run on an unaffected merge: the candidate set is
// simply empty, or every pair still qualifies and nothing is written.
//
// LOCKS. Take `acquireMemberMergePartnerSharedLodgeLocks(tx, memberIds)` —
// every affected lodge in sorted order, and NOT the global cohort key — BEFORE
// any member-lifecycle key, because the documented order is lodge -> member
// (docs/CONCURRENCY_AND_LOCKING.md). A caller that already holds
// member-lifecycle keys must NOT reach for the lodge tier afterwards. Pass the
// lodge ids that helper returns as `lockedLodgeIds`: without the global key,
// nothing else proves this sweep is not judging a row in an unlocked lodge, so
// it refuses instead of guessing.
// ---------------------------------------------------------------------------

/** The #2595 sweep also needs each candidate's lodge, to prove it is locked. */
const MERGE_SWEEP_ALLOCATION_SELECT = {
  ...SWEEP_ALLOCATION_SELECT,
  room: { select: { lodgeId: true } },
} as const;

type MergeSweepAllocationRow = Prisma.BedAllocationGetPayload<{
  select: typeof MERGE_SWEEP_ALLOCATION_SELECT;
}>;

/**
 * Turn merge's lodge derivation from an argument into a proof (#2672).
 *
 * Call this from inside the merge transaction AFTER merge's sorted
 * `Member … FOR UPDATE` statement (`withMemberMergeParticipantRows`)
 * and while the lodge prefix is still held. It re-runs
 * {@link partnerShareGuestRowLodgeIds} and refuses the whole merge if the set
 * has grown past the lodges the prefix actually locked.
 *
 * Why that placement makes it a proof rather than another visibility check:
 * `BookingGuest.memberId` is a real foreign key to `Member`, so PostgreSQL
 * takes `FOR KEY SHARE` on the referenced member row for every INSERT of a
 * guest row naming it, and for every UPDATE that re-points one onto it.
 * `FOR KEY SHARE` conflicts with `FOR UPDATE`. Once merge holds the master and
 * the loser `FOR UPDATE`, no such write can commit until merge does — the same
 * property `adult-member-hosting-queue-participants.ts` already documents from
 * the other side ("blocks every FK write naming those members, so an uninvolved
 * booking-create or guest-add can wait behind the tail of a merge"). So the set
 * this function reads is FROZEN for the remainder of the transaction, and a
 * subset check against the locked lodges is a statement about the future, not
 * only about the past.
 *
 * Note what is being claimed and what is not. `BookingGuest.memberId` is NOT an
 * immutable column — merge's own `applyMoves` re-points it (`member-merge.ts`,
 * `spec("BookingGuest", "member", "memberId", "move")`) and account-deletion
 * anonymisation NULLs it in bulk
 * (`src/app/api/admin/deletion-requests/[id]/route.ts`). The claim is narrower
 * and survives that: every write that ADDS a guest row naming these members, or
 * RE-POINTS an existing one onto them, needs `FOR KEY SHARE` on the member row
 * and so is fenced by the `FOR UPDATE`; and the one write that REMOVES a
 * reference (`memberId: null`) can only SHRINK the derived set, which is the
 * safe direction for a derivation that deliberately over-locks. Plain deletes
 * and stay-date rewrites are the same shrink-or-no-change case. The set cannot
 * grow behind the lock, and only growth breaks coverage.
 *
 * Combined with the no-date-filter derivation, that closes the loop: every
 * lodge a `BedAllocation` naming these members can exist in, or be created in,
 * before this merge commits is a lodge whose capacity key merge holds — and
 * every writer that could create, move or invalidate such a row takes that key
 * (`docs/CONCURRENCY_AND_LOCKING.md` -> "The counterpart inventory is
 * deliberate"). The escape is fenced, not merely observed.
 *
 * A refusal here means a guest row for one of these members landed at a lodge
 * they had never booked, after the successful attempt re-derived its lodge set
 * (the opening prefix, extended by
 * `lockPartnerShareLodgesAppearedSincePrefix` when a booking committed
 * between attempts) and before or under the `FOR UPDATE`. Nothing is written,
 * the admin is told the booking picture changed, and a retry derives the wider
 * set. Deliberately checked
 * BEFORE any candidate read, and regardless of whether the sweep would find
 * anything to remove: the hazard is a lodge that has no shared double YET.
 */
async function assertPartnerShareLodgeCoverageWithLocksHeld(
  db: BedAllocationDb,
  uniqueMemberIds: string[],
  lockedLodgeIds: ReadonlySet<string>,
): Promise<void> {
  if (uniqueMemberIds.length === 0) return;
  const uncoveredLodgeIds = [
    ...new Set(
      (await partnerShareGuestRowLodgeIds(db, uniqueMemberIds)).filter(
        (lodgeId) => !lockedLodgeIds.has(lodgeId),
      ),
    ),
  ].sort();
  if (uncoveredLodgeIds.length > 0) {
    throw new UnlockedPartnerShareLodgeError(uncoveredLodgeIds);
  }
}

/**
 * Remove every FUTURE shared-double placement involving these members that no
 * longer has a valid partnership behind it, and audit both sides of each
 * removed bed-night.
 *
 * For callers that already hold the complete prefix from
 * `acquireMemberMergePartnerSharedLodgeLocks(tx, memberIds)`; the candidate rows
 * are deliberately re-read after those locks. Returns the removed rows so the
 * caller can alert admins AFTER the enclosing transaction commits (external
 * calls stay outside it), exactly like its #1756 sibling.
 *
 * `memberIds` is a SCOPE, not a pair: a bed-night is a candidate when either of
 * its two occupants is one of these members. Everything else is left alone, so
 * this can never turn into a lodge-wide re-plan.
 *
 * `lockedLodgeIds` is that prefix's own return value. It is checked TWICE, and
 * the two checks answer different questions (#2672):
 *
 *  - {@link assertPartnerShareLodgeCoverageWithLocksHeld} first, before any
 *    candidate is read and whether or not there is anything to sweep: does the
 *    prefix cover every lodge these members can hold a bed in AT ALL? Called
 *    under merge's `Member … FOR UPDATE`, that set can no longer grow, so
 *    passing it is a fence for the rest of the transaction rather than an
 *    observation about this instant.
 *  - the per-candidate room check second: does any row this sweep is about to
 *    JUDGE sit outside the set anyway? That catches a legacy allocation whose
 *    room has drifted out of its booking's own lodge partition, which the
 *    guest-row derivation cannot see.
 *
 * Either one throws {@link UnlockedPartnerShareLodgeError} and writes nothing.
 *
 * `today` is the club's day as the UTC-midnight `@db.Date` encoding
 * (`INV-DATE-026`), resolved by the caller BEFORE this transaction opened and
 * passed in (#3123, `INV-LOCK-004`). Merge reaches here after a
 * `Member ... FOR UPDATE` and while holding every affected lodge capacity key,
 * and the very next call is a coverage PROOF — an extra pooled connection
 * taken here is precisely what that fence exists to stop. Hand it the same
 * value `acquireMemberMergePartnerSharedLodgeLocks` was given.
 */
export async function sweepUnbackedFutureSharedDoublesWithLocksHeld(params: {
  memberIds: readonly string[];
  lockedLodgeIds: readonly string[];
  reason: PartnerSharedSweepReason;
  db: BedAllocationDb;
  today: Date;
}): Promise<SweptPartnerSharedAllocation[]> {
  for (const lodgeId of params.lockedLodgeIds) {
    await assertLodgeCapacityLockHeld(params.db, lodgeId, "sweepUnbackedFutureSharedDoublesWithLocksHeld");
  }

  const db = params.db;
  const scopeIds = [...new Set(params.memberIds.filter(Boolean))];
  if (scopeIds.length === 0) return [];
  const lockedLodgeIds = new Set(params.lockedLodgeIds);
  const today = params.today;

  // #2672 — the coverage proof, before anything else and before the early
  // return on "no candidates". The hazard this closes is a lodge that holds no
  // shared double YET: a merged member's guest row there is all this sweep
  // needs in order to be judging bed inventory in a lodge nothing serialises.
  await assertPartnerShareLodgeCoverageWithLocksHeld(db, scopeIds, lockedLodgeIds);

  // Candidate second-occupant rows, from both sides of the share:
  //  (a) a scoped member IS the second occupant, and
  //  (b) a scoped member holds the PRIMARY side, so the partner sitting with
  //      them is the row to judge.
  // Both are needed for merge: `applyMoves` re-points the duplicate's guest
  // rows onto the master, and the master may end up on either side of the
  // bed-night depending on which booking placed which guest first.
  const candidates = new Map<string, MergeSweepAllocationRow>();
  const secondRows = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: true,
      stayDate: { gte: today },
      bookingGuest: { memberId: { in: scopeIds } },
    },
    select: MERGE_SWEEP_ALLOCATION_SELECT,
  });
  for (const row of secondRows) {
    candidates.set(row.id, row);
  }

  const primaryBedNights = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: false,
      stayDate: { gte: today },
      bookingGuest: { memberId: { in: scopeIds } },
    },
    select: { bedId: true, stayDate: true },
  });
  if (primaryBedNights.length > 0) {
    const partneredRows = await db.bedAllocation.findMany({
      where: {
        isSecondOccupant: true,
        OR: primaryBedNights.map((night) => ({
          bedId: night.bedId,
          stayDate: night.stayDate,
        })),
      },
      select: MERGE_SWEEP_ALLOCATION_SELECT,
    });
    for (const row of partneredRows) {
      candidates.set(row.id, row);
    }
  }
  if (candidates.size === 0) return [];

  // #2595 — the derivation check, enforced rather than trusted. Without the
  // global cohort key the ONLY thing serialising this sweep against the
  // bed-allocation writers is the per-lodge capacity key, so every row it is
  // about to judge must sit in a lodge whose key the caller holds.
  //
  // What this second check adds over the coverage proof above (#2672): the
  // coverage proof reasons from GUEST ROWS to lodges, via "an allocation's lodge
  // is its booking's lodge". That holds for every row any current writer
  // creates, but a legacy `BedAllocation` whose `room` has drifted into another
  // lodge would break it, and this check reads each candidate's OWN
  // `room.lodgeId` rather than deriving it. So it is a narrower net, cast on the
  // rows actually being judged, and it is kept for exactly the case the wider
  // net cannot express.
  const unlockedLodgeIds = [
    ...new Set(
      [...candidates.values()]
        .map((row) => row.room.lodgeId)
        .filter((lodgeId): lodgeId is string => Boolean(lodgeId))
        .filter((lodgeId) => !lockedLodgeIds.has(lodgeId)),
    ),
  ].sort();
  if (unlockedLodgeIds.length > 0) {
    throw new UnlockedPartnerShareLodgeError(unlockedLodgeIds);
  }

  // The primary occupant on each candidate bed-night names the OTHER half of
  // the pair being judged, and the cross-booking side of the audit trail.
  const primaries = await db.bedAllocation.findMany({
    where: {
      isSecondOccupant: false,
      OR: [...candidates.values()].map((row) => ({
        bedId: row.bedId,
        stayDate: row.stayDate,
      })),
    },
    select: SWEEP_ALLOCATION_SELECT,
  });
  const primaryByBedNight = new Map(
    primaries.map((row) => [sweepBedNightKey(row.bedId, row.stayDate), row]),
  );

  // One eligibility question per distinct primary member, batched over all the
  // second occupants it faces (`mayShareDoubleBedWith` answers a whole set in
  // two statements), so the statement count is bounded by the number of
  // distinct primaries rather than by the number of candidate bed-nights.
  const secondsByPrimaryMember = new Map<string, Set<string>>();
  for (const row of candidates.values()) {
    const primary = primaryByBedNight.get(sweepBedNightKey(row.bedId, row.stayDate));
    const primaryMemberId = primary?.bookingGuest.memberId;
    const secondMemberId = row.bookingGuest.memberId;
    if (!primaryMemberId || !secondMemberId) continue;
    const seconds = secondsByPrimaryMember.get(primaryMemberId) ?? new Set<string>();
    seconds.add(secondMemberId);
    secondsByPrimaryMember.set(primaryMemberId, seconds);
  }
  const eligibleByPrimaryMember = new Map<string, Set<string>>();
  for (const [primaryMemberId, seconds] of secondsByPrimaryMember) {
    eligibleByPrimaryMember.set(
      primaryMemberId,
      await mayShareDoubleBedWith(primaryMemberId, [...seconds], db),
    );
  }

  const targets: SweptPartnerSharedAllocation[] = [];
  for (const row of candidates.values()) {
    const primary =
      primaryByBedNight.get(sweepBedNightKey(row.bedId, row.stayDate)) ?? null;
    // No primary on the bed-night: a #1743/#1750 orphan. Judging a PAIR that
    // does not exist would delete a row on the strength of a partnership
    // question nobody asked, so it is skipped — but be precise about what that
    // defers to, because the obvious reading is wrong twice over.
    //
    // There is no standing promotion pass. `promoteOrphanedSecondOccupants`
    // runs only from `deleteAllocationsWithPartnerPromotion`, the reconcile
    // prune, and `promoteVacatedOldBedNight` — i.e. only when some OTHER
    // operation removes or moves a primary on that exact bed-night. A
    // pre-existing orphan therefore stays put, possibly indefinitely. Nor is
    // this "the same choice the #1756 sweep makes": #1756's PAIR scope skips
    // orphans, but its single-member scope sweeps them and records
    // `primaryBookingId: null`.
    //
    // Skipping is still right here. A lone second occupant is not an unbacked
    // SHARE — there is only one person on the bed — and the row makes
    // `resolveSecondOccupant` refuse the bed-night outright ("This double bed
    // already has two occupants") rather than pair a new arrival with it. So
    // the #2595 invariant holds either way, and the failure mode is a blocked
    // bed rather than a bad share.
    if (!primary) continue;
    const primaryMemberId = primary.bookingGuest.memberId;
    const secondMemberId = row.bookingGuest.memberId;
    // A share needs a member on BOTH sides (`resolveSecondOccupant` refuses to
    // create one otherwise), so an unlinked guest on either side is unbacked by
    // construction and needs no eligibility round-trip.
    const stillMayShare =
      Boolean(primaryMemberId) &&
      Boolean(secondMemberId) &&
      (eligibleByPrimaryMember.get(primaryMemberId as string)?.has(
        secondMemberId as string,
      ) ??
        false);
    if (stillMayShare) continue;
    targets.push({
      allocationId: row.id,
      bookingId: row.bookingId,
      bookingGuestId: row.bookingGuestId,
      bedId: row.bedId,
      roomId: row.roomId,
      stayDate: row.stayDate,
      secondOccupantMemberId: secondMemberId,
      secondOccupantName: sweepGuestName(row.bookingGuest),
      primaryBookingId: primary.bookingId,
      primaryMemberId,
      primaryName: sweepGuestName(primary.bookingGuest),
    });
  }
  if (targets.length === 0) return [];

  // Idempotent, race-safe delete: id-scoped AND re-checking isSecondOccupant,
  // so a row concurrently removed (or promoted to primary by an unrelated
  // #1750 repair) is skipped rather than a primary ever being deleted.
  await db.bedAllocation.deleteMany({
    where: {
      id: { in: targets.map((target) => target.allocationId) },
      isSecondOccupant: true,
    },
  });

  await recordPartnerShareSweepAudits(db, targets, params.reason);
  return targets;
}
