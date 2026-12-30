/**
 * What the group settlement clean-up (`cron-group-settlement-reaper.ts`) works
 * on, and when: the deadlines, the settlements and claims it may release, and the
 * joiners it may then cancel (`INV-PAY-032`). Split from the cron (ALP-1144) so
 * Stuck States counts what the clean-up would act on by the clean-up's own rules
 * (`stuck-state-group-settlements.ts`).
 *
 * Pure: no database read here. The cron asks each of these again under `lock(1)`.
 */
import { GroupBookingPaymentMode, GroupBookingStatus, PaymentStatus, type Prisma } from "@prisma/client";
import { bookingCheckInDayHasPassed } from "@/lib/booking-edit-policy";
import { reviewAwaitsOfficer } from "@/lib/booking-request-queue-where";
import { HELD_CHILD_WHERE } from "@/lib/xero-group-settlement-invoice-children";

const GROUP_SETTLEMENT_REAP_HOURS =
  Number(process.env.GROUP_SETTLEMENT_REAP_HOURS) || 48;

/** Floor so an arrival-day settlement is not reaped while mid-payment. */
const MIN_GRACE_MS = 2 * 60 * 60 * 1000;

/** The reap deadline for one settlement, or for one joiner's own time. */
export function groupSettlementReapDeadline(
  updatedAt: Date,
  checkIn: Date,
  reapHours: number = GROUP_SETTLEMENT_REAP_HOURS
): Date {
  const windowMs = reapHours * 60 * 60 * 1000;
  return new Date(
    Math.max(
      updatedAt.getTime() + MIN_GRACE_MS,
      Math.min(updatedAt.getTime() + windowMs, checkIn.getTime())
    )
  );
}

/**
 * ALP-1144: when the clean-up may release a settlement's beds. The reap deadline,
 * unless a press was given the settlement's card payment near it: then two hours
 * from that press, so the beds are not released and the payment cancelled while
 * the organiser types their card. Never later than two hours past the reap
 * deadline, however often they press, or pressing would hold the beds for ever.
 *
 * Anything that really changes the settlement moves `updatedAt`, and its deadline
 * is then past a press before it, so an old press never has to be cleared.
 */
export function groupSettlementReleaseDeadline(
  settlement: { updatedAt: Date; cardPaymentReusedAt: Date | null },
  checkIn: Date
): Date {
  const deadline = groupSettlementReapDeadline(settlement.updatedAt, checkIn);
  if (!settlement.cardPaymentReusedAt) return deadline;
  const typingUntil = Math.min(settlement.cardPaymentReusedAt.getTime(), deadline.getTime()) + MIN_GRACE_MS;
  return new Date(Math.max(deadline.getTime(), typingUntil));
}

/** Unpaid: never paid, or (ALP-1126) paid and handed back in full. */
export const REAPABLE_SETTLEMENT_STATUSES = [
  PaymentStatus.PENDING,
  PaymentStatus.FAILED,
  PaymentStatus.REFUNDED,
] as const;

/** A live group whose stay is not over yet: past it there is no bed to free. */
export function liveGroupWhere(now: Date) {
  return {
    status: { not: GroupBookingStatus.CANCELLED },
    organiserBooking: { checkOut: { gt: now } },
  } satisfies Prisma.GroupBookingWhereInput;
}

/**
 * A child holding a bed the organiser owes for. A $0.00 one is confirmed for
 * good without a payment, so the clean-up never takes its bed.
 */
export const OWING_CHILD_WHERE = {
  ...HELD_CHILD_WHERE,
  OR: [{ finalPriceCents: { gt: 0 } }, { payment: { is: { changeFeeCents: { gt: 0 } } } }],
} satisfies Prisma.BookingWhereInput;

/**
 * The settlements the clean-up may release once their release deadline has
 * passed. One that was refunded counts while a joiner still holds a bed on it
 * (ALP-1126); its row stays REFUNDED for good, so without that condition every
 * refunded group would be scanned for ever.
 */
export function reapableSettlementWhere(now: Date): Prisma.GroupBookingSettlementWhereInput {
  const live = liveGroupWhere(now);
  return {
    OR: [
      { status: { in: REAPABLE_SETTLEMENT_STATUSES.filter((status) => status !== PaymentStatus.REFUNDED) } },
      {
        status: PaymentStatus.REFUNDED,
        groupBooking: {
          ...live,
          organiserBooking: { ...live.organiserBooking, linkedBookings: { some: OWING_CHILD_WHERE } },
        },
      },
    ],
  };
}

/** ALP-1126: live groups holding beds a settle claimed and then recorded no settlement for. */
export function claimsWithNoSettlementWhere(now: Date) {
  const live = liveGroupWhere(now);
  return {
    ...live,
    paymentMode: GroupBookingPaymentMode.ORGANISER_PAYS,
    settlement: { is: null },
    organiserBooking: {
      ...live.organiserBooking,
      linkedBookings: { some: OWING_CHILD_WHERE },
    },
  } satisfies Prisma.GroupBookingWhereInput;
}

/** What `groupPlaceSince` reads. */
export const GROUP_PLACE_SELECT = { groupPlaceSince: true, updatedAt: true } as const satisfies Prisma.BookingSelect;

type GroupPlace = { groupPlaceSince: Date | null; updatedAt: Date };

/** What `joinerHasHadTheirTime` reads, for the clean-up and Stuck States alike. */
export const JOINER_TIME_SELECT = {
  ...GROUP_PLACE_SELECT,
  createdAt: true,
  checkIn: true,
  status: true,
  deletedAt: true,
  adminReviewStatus: true,
} as const satisfies Prisma.BookingSelect;

type WaitingJoiner = Prisma.BookingGetPayload<{ select: typeof JOINER_TIME_SELECT }>;

/**
 * ALP-1164: when a joiner came to stand where they do in the group: joined, bed
 * claimed or given back, approved or given a capacity hold by an officer, open review
 * closed by an edit, or first charged for a free place (the trigger's own comments say
 * when). Never `updatedAt` once that is known: any save moves it, so a new arrival time
 * would restart the wait.
 * A database trigger keeps the column; a joiner not saved since it was added has
 * none, and `updatedAt` is then the best there is.
 */
function groupPlaceSince(joiner: GroupPlace): Date {
  return joiner.groupPlaceSince ?? joiner.updatedAt;
}

/**
 * ALP-1190: still standing where they stood when this copy of them was read. The
 * clean-up's cancel writes on this condition, because an officer's capacity hold
 * waits for none of its locks and one saved after the read has moved the joiner on.
 *
 * The second branch is a joiner with no stamp, whom nothing has saved since. The
 * first also covers such a joiner given a save that moves nobody on: the trigger
 * stamps them with the `updatedAt` read here, so a new arrival time saves nobody.
 *
 * ALP-1350: and with the review they had then. Opening one moves no time, so it is
 * matched by itself: a review opened after the read keeps the joiner, and one that
 * was open and had run out does not.
 *
 * Equality is exact: both columns keep milliseconds, as a JavaScript date does.
 */
export function groupPlaceUnchangedWhere(joiner: GroupPlace & Pick<WaitingJoiner, "adminReviewStatus">) {
  const since = groupPlaceSince(joiner);
  return {
    adminReviewStatus: joiner.adminReviewStatus,
    OR: [{ groupPlaceSince: since }, { groupPlaceSince: null, updatedAt: since }],
  } satisfies Prisma.BookingWhereInput;
}

/** When the last of these beds was claimed, or null when there are none. Hand it `OWING_CHILD_WHERE` joiners only. */
export function latestClaim(holdingBeds: GroupPlace[]): Date | null {
  return holdingBeds.map(groupPlaceSince).reduce<Date | null>(
    (latest, claimedAt) => (latest && latest >= claimedAt ? latest : claimedAt),
    null
  );
}

/** A press claims the beds before it writes to the settlement, which is still on its old clock. */
export function claimedMomentsAgo(claimedAt: Date | null, now: Date): boolean {
  return claimedAt !== null && now.getTime() < claimedAt.getTime() + MIN_GRACE_MS;
}

/**
 * Whether a PAYMENT_PENDING joiner of an expired FAILED or REFUNDED settlement
 * has had their own time: a full window since `groupPlaceSince`. The row keeps its
 * old clock while people go on joining the group (ALP-1126, and ALP-1144 for a FAILED one), so on the
 * settlement's deadline alone someone who joined an hour ago would be cancelled at
 * the next run.
 *
 * A REFUNDED row also needs them to have joined before its clock last started:
 * it stays REFUNDED for good, so joining after that is joining a group whose
 * organiser has yet to be asked for them.
 *
 * ALP-1350: nobody has had their time while the club owes them an answer. A joiner
 * whose review waits for an officer keeps their place until their own check-in day
 * is over, so that a review nobody answers does not keep it for ever. An approval
 * then starts a full window; a rejection cancels them there and then.
 *
 * In a REFUNDED group that wait ends with the group's own check-in day if that is
 * sooner. The clean-up stops looking at one at its check-out, so a joiner whose
 * nights start later would otherwise be kept with the treasurer never told
 * (`INV-PAY-016`). A FAILED one is looked at for good.
 */
export function joinerHasHadTheirTime(
  joiner: WaitingJoiner,
  settlement: { status: PaymentStatus; updatedAt: Date },
  { checkIn, now, clubToday }: { checkIn: Date; now: Date; clubToday: Date }
): boolean {
  const refunded = settlement.status === PaymentStatus.REFUNDED;
  const reviewHasRunOut =
    bookingCheckInDayHasPassed(joiner.checkIn, clubToday) ||
    (refunded && bookingCheckInDayHasPassed(checkIn, clubToday));
  if (reviewAwaitsOfficer(joiner) && !reviewHasRunOut) return false;
  if (refunded && joiner.createdAt >= settlement.updatedAt) return false;
  return now >= groupSettlementReapDeadline(groupPlaceSince(joiner), checkIn);
}
