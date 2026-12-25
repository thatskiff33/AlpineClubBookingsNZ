/**
 * Giving back the beds a group settlement claimed and nobody is paying for
 * (ALP-1126, `INV-PAY-032`).
 *
 * A settle confirms its joiners, which holds their beds, before any payment
 * exists. The clean-up cron (`cron-group-settlement-reaper.ts`) gives them back
 * at the settlement's deadline; a card settle whose payment never got started
 * gives back its own claim straight away. Both revert a joiner here, in one way.
 */
import { BookingStatus, GroupBookingStatus, type Prisma } from "@prisma/client";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { bookingOwner } from "@/lib/booking-owner";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import {
  onThePaymentRead,
  type CardSettlement,
} from "@/lib/group-settlement-card-payment";
import { CHILD_FEE_SELECT } from "@/lib/group-settlement-children";
import { groupSettlementChildWorthCents } from "@/lib/group-settlement-invoice-binding";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { processWaitlistForDates } from "@/lib/waitlist";

export type ReleasedChild = {
  id: string;
  checkIn: Date;
  checkOut: Date;
  // The child's own lodge: the freed beds are at this lodge, so its waitlist
  // queue (not the default lodge's) is the one to re-process (multi-lodge).
  lodgeId: string;
  /** What the organiser would have paid for this place, its change fee included. */
  worthCents: number;
  /**
   * The released child's OWNER. A group settlement is a member's, and a joiner
   * books under their own membership, so this is never null in practice —
   * `bookingOwner().member.id` is `undefined` only for an organisation, which
   * cannot join a group booking (#3369).
   */
  memberId: string | undefined;
  memberEmail: string;
  memberFirstName: string;
};

export const RELEASED_CHILD_SELECT = {
  id: true,
  checkIn: true,
  checkOut: true,
  lodgeId: true,
  finalPriceCents: true,
  payment: CHILD_FEE_SELECT,
  member: { select: { id: true, email: true, firstName: true } },
  // #3369: the owner may be an Organisation; bookingOwner() reads both.
  organisation: { select: { name: true, email: true } },
} as const satisfies Prisma.BookingSelect;

export function toReleasedChild(
  child: Prisma.BookingGetPayload<{ select: typeof RELEASED_CHILD_SELECT }>
): ReleasedChild {
  const owner = bookingOwner(child).member;
  return {
    id: child.id,
    checkIn: child.checkIn,
    checkOut: child.checkOut,
    lodgeId: child.lodgeId,
    worthCents: groupSettlementChildWorthCents(child),
    memberId: owner.id,
    memberEmail: owner.email,
    memberFirstName: owner.firstName,
  };
}

/**
 * Revert the group's CONFIRMED, organiser-settled joiners to PAYMENT_PENDING,
 * narrowed by `only`. The caller holds `lock(1)` and has decided, under it, that
 * nobody is paying for them; this takes their lodges' capacity locks after it.
 */
export async function releaseConfirmedChildrenInTx(
  tx: Prisma.TransactionClient,
  organiserBookingId: string,
  only: Prisma.BookingWhereInput = {}
): Promise<ReleasedChild[]> {
  const where = {
    AND: [only],
    parentBookingId: organiserBookingId,
    organiserSettled: true,
    deletedAt: null,
    status: BookingStatus.CONFIRMED,
  } satisfies Prisma.BookingWhereInput;
  const candidateChildren = await tx.booking.findMany({ where, select: { lodgeId: true } });
  const lockedLodgeIds = new Set(candidateChildren.map((child) => child.lodgeId));
  for (const lodgeId of [...lockedLodgeIds].sort()) {
    await acquireLodgeCapacityLock(tx, lodgeId);
  }
  const children = await tx.booking.findMany({ where, select: RELEASED_CHILD_SELECT });
  if (children.some((child) => !lockedLodgeIds.has(child.lodgeId))) {
    throw new Error(
      "Group settlement child lodge changed during release lock acquisition; retry",
    );
  }

  const released: ReleasedChild[] = [];
  // #3039: ONE Group Trip fan-out for the whole loop, not one per child. Every
  // child of this settlement is in the same trip, and each child's fan-out would
  // otherwise enumerate every other child — a bounded read per child, but O(n^2)
  // work and n-1 duplicate queue rows per sibling, all inside one transaction
  // holding the global and per-lodge keys. Shared and mutated by the seam; see
  // `GroupTripFanOutOptions`. NOT `bestEffort`: this revert TAKES cover away, so a
  // contended trip must roll the pass back rather than skip the escalation.
  const settledTripIds = new Set<string>();
  for (const child of children) {
    // Status-guarded revert (#1881): CONFIRMED -> PAYMENT_PENDING only. Under
    // the shared lock(1) a concurrent settle (which now also takes lock(1))
    // cannot interleave; the guard makes the no-clobber guarantee structural.
    const reverted = await tx.booking.updateMany({
      where: { id: child.id, status: BookingStatus.CONFIRMED },
      data: { status: BookingStatus.PAYMENT_PENDING },
    });
    if (reverted.count === 0) continue;
    released.push(toReleasedChild(child));
    // PAYMENT_PENDING does not hold capacity: drop the bed allocations.
    await reconcileBedAllocationsForBookingWithLodgeLockHeld({
      bookingId: child.id,
      db: tx,
      previousRange: { checkIn: child.checkIn, checkOut: child.checkOut },
    });

    // #2576 §8. THIS REVERT DE-CONFIRMS A COVERAGE SOURCE, and it was the
    // asymmetric half of the settlement pair: `group-settlement.ts` records the
    // re-evaluation when a settlement CREATES cover, and nothing recorded it when
    // an automated failure TAKES cover away. CONFIRMED is a
    // `HOSTING_COVERAGE_SOURCE_BOOKING_STATUSES` member and PAYMENT_PENDING is
    // not, so a joiner attending as the qualifying adult on this child stops
    // counting for every other booking on their account the moment this runs —
    // silently, with no incident, no owner email and no officer-queue entry, on a
    // booking whose own review snapshot still read "compliant".
    //
    // §8 names both classes this falls under, "payment or booking lifecycle
    // failure" and "automated status transitions", and requires exactly this:
    // allow the authoritative change and record the re-evaluation durably in the
    // same transaction. The cron drains it; nothing here can be refused.
    await enqueueOwnHostingCoverageReevaluation(
      child.id,
      tx,
      { cause: "SYSTEM_CHANGE" },
      undefined,
      { settledTripIds },
    );
  }
  return released;
}

/** Offer each freed bed to its own lodge's waitlist. Best-effort, after the commit. */
export function offerReleasedBeds(released: ReleasedChild[], format: ClubFormat): void {
  for (const child of released) {
    processWaitlistForDates({
      checkIn: child.checkIn,
      checkOut: child.checkOut,
      // Re-process the freed lodge's own queue, not the default lodge's.
      lodgeId: child.lodgeId,
    }, format).catch((err) =>
      logger.error(
        { err, bookingId: child.id },
        "Failed to process waitlist after a group settlement release"
      )
    );
  }
}

/**
 * A card settle claimed these joiners' beds and then could not start a payment
 * (Stripe failed, or the attach refused it), so it gives back the ones it
 * claimed itself. Left claimed they would hold beds on no bill, and beside a
 * payment another tab still holds they would raise the total past it, so paying
 * it would settle nobody.
 *
 * In its own `lock(1)` transaction, and only while nobody else has started a
 * payment for them: the settlement must still be the one this attempt read, and
 * not paid. A cancelled group is the cancellation's to clean up. Never throws:
 * the settle's own failure is the answer the organiser is given, and the
 * clean-up cron releases whatever this could not.
 */
export async function releaseFailedCardClaim({
  groupBookingId,
  claimedIds,
  settlementRead,
  format,
}: {
  groupBookingId: string;
  claimedIds: string[];
  settlementRead: CardSettlement | null;
  format: ClubFormat;
}): Promise<void> {
  if (claimedIds.length === 0) return;
  try {
    const released = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
      const group = await tx.groupBooking.findUnique({
        where: { id: groupBookingId },
        select: {
          status: true,
          organiserBookingId: true,
          settlement: { select: { status: true, stripePaymentIntentId: true, updatedAt: true } },
        },
      });
      if (!group || group.status === GroupBookingStatus.CANCELLED) return [];
      if (
        group.settlement &&
        (organiserHasPaidSettlement(group.settlement) ||
          !onThePaymentRead(group.settlement, settlementRead))
      ) {
        return [];
      }
      return releaseConfirmedChildrenInTx(tx, group.organiserBookingId, {
        id: { in: claimedIds },
      });
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    if (released.length === 0) return;
    await settleHostingCoverageAfterCommit({ limit: Math.max(released.length, 5) });
    offerReleasedBeds(released, format);
  } catch (err) {
    logger.error(
      { err, groupBookingId, claimedIds },
      "Failed to give back the beds of a group card payment that never started; the clean-up cron releases them at the payment deadline"
    );
  }
}
