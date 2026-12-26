/**
 * Giving back the beds a group settlement claimed and nobody is paying for
 * (ALP-1126, `INV-PAY-032`).
 *
 * A settle confirms its joiners, which holds their beds, before any payment
 * exists. The clean-up cron (`cron-group-settlement-reaper.ts`) gives them back
 * at the settlement's deadline; a settle whose payment never got started gives
 * back its own claim straight away. Both revert a joiner here, in one way.
 */
import { BookingStatus, GroupBookingStatus, PaymentStatus, type Prisma } from "@prisma/client";
import { settleHostingCoverageAfterCommit } from "@/lib/adult-member-hosting-coverage-drain";
import { enqueueOwnHostingCoverageReevaluation } from "@/lib/adult-member-hosting-review";
import { reconcileBedAllocationsForBookingWithLodgeLockHeld } from "@/lib/bed-allocation-lifecycle";
import { bookingOwner } from "@/lib/booking-owner";
import { acquireLodgeCapacityLock } from "@/lib/capacity";
import type { ClubFormat } from "@/lib/club-format";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import { onThePaymentRead, type CardSettlement } from "@/lib/group-settlement-card-payment";
import { CHILD_FEE_SELECT, loadConfirmedChildren } from "@/lib/group-settlement-children";
import {
  groupSettlementChildWorthCents,
  groupSettlementTotalCents,
  isGroupSettlementBoundToInvoice,
} from "@/lib/group-settlement-invoice-binding";
import logger from "@/lib/logger";
import { prisma } from "@/lib/prisma";
import { processWaitlistForDates } from "@/lib/waitlist";
import { committedGroupChildrenWhere } from "@/lib/xero-group-settlement-invoice-children";
import { childBookingIdsOnGroupInvoice } from "@/lib/xero-group-settlement-invoice-outbox";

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
    ...committedGroupChildrenWhere(organiserBookingId),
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

/**
 * Offer each freed bed to its own lodge's waitlist. Best-effort, after the commit
 * and detached from it: a settle's caller is a waiting organiser. One after
 * another, because each is a transaction of its own and a large group would
 * otherwise ask for more connections than the pool holds. Once per joiner, even
 * for the same nights: each pass makes at most one offer.
 */
export function offerReleasedBeds(released: ReleasedChild[], format: ClubFormat): void {
  const offerInTurn = async () => {
    for (const child of released) {
      try {
        await processWaitlistForDates({
          checkIn: child.checkIn,
          checkOut: child.checkOut,
          // Re-process the freed lodge's own queue, not the default lodge's.
          lodgeId: child.lodgeId,
        }, format);
      } catch (err) {
        logger.error(
          { err, bookingId: child.id },
          "Failed to process waitlist after a group settlement release"
        );
      }
    }
  };
  void offerInTurn();
}

/**
 * A settle claimed these joiners' beds and then could not start a payment
 * (Stripe failed, or the write that records it refused), so it gives back the
 * ones it claimed itself. Left claimed they would hold beds on no bill, and beside a
 * payment another tab still holds they would raise the total past it, so paying
 * it would settle nobody.
 *
 * In its own `lock(1)` transaction, and only while nobody else has started a
 * payment for them: the settlement must not be paid, and must still be the one
 * the claim saw under `lock(1)`, unless it is closed with no card payment on it,
 * when there is nothing on it to pay. Nor while its outstanding payment, or an
 * invoice nobody has started on, is for exactly the joiners now confirmed: another
 * press may have been handed that payment, and such an invoice bills whoever is
 * confirmed when the worker gets to it.
 *
 * An invoice that names its joiners settles it whatever the total now is, and
 * whether or not it has reached Xero (ALP-1144): this keeps the ones it names and
 * gives back the rest. Left claimed, the bank transfer it asks for would settle
 * nobody. A cancelled group is the cancellation's to clean up. Never throws: the
 * settle's own failure is the answer the organiser is given, and the clean-up cron
 * releases whatever this could not.
 *
 * A FAILED or REFUNDED settlement is written back as it is, to restart the clock
 * its joiners expire by: the organiser has just tried to pay, so the clean-up
 * does not cancel them on the old deadline.
 */
export async function releaseFailedSettleClaim({
  groupBookingId,
  claimedIds,
  settlementAtClaim,
  format,
}: {
  groupBookingId: string;
  claimedIds: string[];
  settlementAtClaim: CardSettlement | null;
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
          settlement: {
            select: {
              id: true,
              status: true,
              source: true,
              amountCents: true,
              stripePaymentIntentId: true,
              xeroInvoiceId: true,
              updatedAt: true,
            },
          },
        },
      });
      if (!group || group.status === GroupBookingStatus.CANCELLED) return [];
      const { settlement } = group;
      let unpaidIds = claimedIds;
      if (settlement) {
        if (organiserHasPaidSettlement(settlement)) return [];
        // Another failed press may have restarted its clock, which is not a payment.
        const nothingToPay =
          settlement.status !== PaymentStatus.PENDING && !settlement.stripePaymentIntentId;
        const billedIds = isGroupSettlementBoundToInvoice(settlement)
          ? await childBookingIdsOnGroupInvoice(tx, settlement)
          : null;
        // Naming nobody says only that the total was another as the worker started. A bill
        // this press never read may still be another window's, so it takes nothing from it.
        if (billedIds?.length === 0 && !onThePaymentRead(settlement, settlementAtClaim)) return [];
        if (billedIds) {
          unpaidIds = claimedIds.filter((id) => !billedIds.includes(id));
          if (unpaidIds.length === 0) return [];
        } else {
          if (!nothingToPay && !onThePaymentRead(settlement, settlementAtClaim)) return [];
          const confirmed = await loadConfirmedChildren(tx, group.organiserBookingId);
          // A card declined since the claim is still open in the window that holds it.
          const outstanding =
            (settlement.status === PaymentStatus.PENDING && !settlement.xeroInvoiceId) ||
            (settlement.status === PaymentStatus.FAILED &&
              settlement.stripePaymentIntentId !== null &&
              settlementAtClaim?.status === PaymentStatus.PENDING);
          if (outstanding && settlement.amountCents === groupSettlementTotalCents(confirmed)) return [];
        }
      }
      const children = await releaseConfirmedChildrenInTx(tx, group.organiserBookingId, {
        id: { in: unpaidIds },
      });
      if (settlement && settlement.status !== PaymentStatus.PENDING && children.length > 0) {
        await tx.groupBookingSettlement.updateMany({
          where: { id: settlement.id, status: settlement.status },
          data: { status: settlement.status },
        });
      }
      return children;
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    if (released.length === 0) return;
    await settleHostingCoverageAfterCommit({ limit: Math.max(released.length, 5) });
    offerReleasedBeds(released, format);
  } catch (err) {
    logger.error(
      { err, groupBookingId, claimedIds },
      "Failed to give back the beds of a group payment that never started; the clean-up cron releases them at the payment deadline"
    );
  }
}
