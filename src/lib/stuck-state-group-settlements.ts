/**
 * The groups Stuck States counts as overdue (ALP-1144): the ones the group
 * settlement clean-up (`cron-group-settlement-reaper.ts`) still has something to
 * do for, and no others, by its own rules (`group-settlement-clean-up.ts`). The
 * clean-up runs through the day, so a count that stays up says it has stopped, or
 * is keeping a group for a person to sort out.
 *
 * A read for a tile, under no lock: the clean-up asks everything again.
 */
import { BookingStatus, GroupBookingStatus, PaymentStatus, type Prisma } from "@prisma/client";
import { bookingCheckInDayHasPassed } from "@/lib/booking-edit-policy";
import { CHILD_FEE_SELECT, SETTLEABLE_CHILD_STATUSES } from "@/lib/group-settlement-children";
import {
  claimedMomentsAgo,
  claimsWithNoSettlementWhere,
  groupSettlementReapDeadline,
  groupSettlementReleaseDeadline,
  joinerHasHadTheirTime,
  liveGroupWhere,
} from "@/lib/group-settlement-clean-up";
import { groupSettlementTotalCents } from "@/lib/group-settlement-invoice-binding";
import { compareOrdinal } from "@/lib/ordinal-order";

/** A joiner the organiser has yet to pay for, holding a bed or waiting for one. */
const UNPAID_JOINER_WHERE = {
  organiserSettled: true,
  deletedAt: null,
  status: { in: [...SETTLEABLE_CHILD_STATUSES] },
} satisfies Prisma.BookingWhereInput;

const JOINER_SELECT = {
  status: true,
  createdAt: true,
  updatedAt: true,
  finalPriceCents: true,
  payment: CHILD_FEE_SELECT,
} satisfies Prisma.BookingSelect;

type Joiner = Prisma.BookingGetPayload<{ select: typeof JOINER_SELECT }>;
type Organiser = { checkIn: Date; linkedBookings: Joiner[] };
type Reads = { findMany(args: unknown): Promise<unknown[]> };

/** One group the clean-up has work for, under its settlement's id, or its own when none was recorded. */
export interface OverdueGroup<Owner> {
  id: string;
  hasSettlement: boolean;
  amountCents: number;
  deadline: Date;
  organiserBooking: Owner;
}

/**
 * Settlements worth asking about. A PENDING one always is. A FAILED or REFUNDED
 * row stays for good, so only while a joiner is left on it, or (FAILED) an invoice
 * released before #3642 that the clean-up has still to retire.
 */
function unsettledWhere(now: Date): Prisma.GroupBookingSettlementWhereInput {
  const live = liveGroupWhere(now);
  const joinerLeft = { linkedBookings: { some: UNPAID_JOINER_WHERE } };
  return {
    OR: [
      { status: PaymentStatus.PENDING },
      { status: PaymentStatus.FAILED, groupBooking: { organiserBooking: joinerLeft } },
      {
        status: PaymentStatus.FAILED,
        xeroInvoiceId: { not: null },
        groupBooking: { status: { not: GroupBookingStatus.CANCELLED } },
      },
      {
        status: PaymentStatus.REFUNDED,
        groupBooking: { ...live, organiserBooking: { ...live.organiserBooking, ...joinerLeft } },
      },
    ],
  };
}

/** The joiners holding a bed the organiser owes for: `OWING_CHILD_WHERE`, on rows already read. */
function owingJoiners(joiners: Joiner[]): Joiner[] {
  return joiners.filter(
    (joiner) => joiner.status === BookingStatus.CONFIRMED && groupSettlementTotalCents([joiner]) > 0
  );
}

function latestClaim(owing: Joiner[]): Date | null {
  return owing.reduce<Date | null>(
    (latest, { updatedAt }) => (latest && latest >= updatedAt ? latest : updatedAt),
    null
  );
}

/** Whether the clean-up would release this settlement, or cancel a joiner of it, at its next run. */
function settlementOverdueSince(
  settlement: Pick<
    Prisma.GroupBookingSettlementGetPayload<object>,
    "status" | "updatedAt" | "cardPaymentReusedAt" | "xeroInvoiceId"
  > & { groupBooking: { status: GroupBookingStatus } },
  { checkIn, linkedBookings: joiners }: Organiser,
  { now, clubToday }: { now: Date; clubToday: Date }
): Date | null {
  const owing = owingJoiners(joiners);
  const releaseDeadline = groupSettlementReleaseDeadline(settlement, checkIn);
  const somethingToRelease =
    settlement.status === PaymentStatus.PENDING ||
    owing.length > 0 ||
    (settlement.status === PaymentStatus.FAILED &&
      settlement.xeroInvoiceId !== null &&
      settlement.groupBooking.status !== GroupBookingStatus.CANCELLED);
  // A refunded group kept past its check-in day counts while a joiner holds a bed.
  if (somethingToRelease && now >= releaseDeadline && !claimedMomentsAgo(latestClaim(owing), now)) {
    return releaseDeadline;
  }

  if (settlement.status === PaymentStatus.PENDING) return null;
  if (settlement.status === PaymentStatus.REFUNDED && bookingCheckInDayHasPassed(checkIn, clubToday)) return null;
  const deadline = groupSettlementReapDeadline(settlement.updatedAt, checkIn);
  const someoneToCancel = joiners.some(
    (joiner) =>
      joiner.status === BookingStatus.PAYMENT_PENDING &&
      joinerHasHadTheirTime(joiner, settlement, { checkIn, now })
  );
  return now >= deadline && someoneToCancel ? deadline : null;
}

/**
 * Every group the clean-up has something to do for, longest overdue first. What
 * `ownerSelect` reads of the organiser's booking is handed back with each.
 */
export async function loadOverdueGroups<Owner>(
  deps: {
    db: { groupBookingSettlement: Reads; groupBooking: Reads };
    loadClubToday: (now: Date) => Promise<Date>;
  },
  now: Date,
  ownerSelect: Prisma.BookingSelect
): Promise<OverdueGroup<Owner>[]> {
  const organiserBooking = {
    select: {
      checkIn: true,
      linkedBookings: { where: UNPAID_JOINER_WHERE, select: JOINER_SELECT },
      ...ownerSelect,
    },
  };
  const [clubToday, settlements, claims] = await Promise.all([
    deps.loadClubToday(now),
    deps.db.groupBookingSettlement.findMany({
      where: unsettledWhere(now),
      select: {
        id: true,
        status: true,
        amountCents: true,
        updatedAt: true,
        cardPaymentReusedAt: true,
        xeroInvoiceId: true,
        groupBooking: { select: { status: true, organiserBooking } },
      },
    }) as Promise<
      Array<
        Pick<
          Prisma.GroupBookingSettlementGetPayload<object>,
          "id" | "status" | "amountCents" | "updatedAt" | "cardPaymentReusedAt" | "xeroInvoiceId"
        > & { groupBooking: { status: GroupBookingStatus; organiserBooking: Organiser & Owner } }
      >
    >,
    deps.db.groupBooking.findMany({
      where: claimsWithNoSettlementWhere(now),
      select: { id: true, organiserBooking },
    }) as Promise<Array<{ id: string; organiserBooking: Organiser & Owner }>>,
  ]);

  const overdue: OverdueGroup<Owner>[] = [];
  for (const settlement of settlements) {
    const { organiserBooking: organiser } = settlement.groupBooking;
    const deadline = settlementOverdueSince(settlement, organiser, { now, clubToday });
    if (deadline) {
      const { id, amountCents } = settlement;
      overdue.push({ id, hasSettlement: true, amountCents, deadline, organiserBooking: organiser });
    }
  }
  for (const { id, organiserBooking: organiser } of claims) {
    const owing = owingJoiners(organiser.linkedBookings);
    const claimedAt = latestClaim(owing);
    const deadline = claimedAt && groupSettlementReapDeadline(claimedAt, organiser.checkIn);
    if (deadline && now >= deadline) {
      const amountCents = groupSettlementTotalCents(owing);
      overdue.push({ id, hasSettlement: false, amountCents, deadline, organiserBooking: organiser });
    }
  }
  return overdue.sort(
    (a, b) => a.deadline.getTime() - b.deadline.getTime() || compareOrdinal(a.id, b.id)
  );
}
