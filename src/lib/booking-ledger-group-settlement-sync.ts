import "server-only";

/**
 * POST A GROUP ORGANISER'S SETTLEMENT TO ITS CHILDREN'S LEDGERS (#3854,
 * programme #3527 Stage 4; design `docs/design/booking-ledger.md` §5.1–§5.2).
 *
 * The store-facing half of `booking-ledger-group-settlement-posting.ts`. Three
 * writers call it, each inside the transaction and under the locks that already
 * move the money it records:
 *
 *  - the group settle (`settleConfirmedChildrenAndNotify`, card capture and the
 *    Internet Banking invoice's inbound reconcile alike), under `lock(1)` and the
 *    children's lodge keys, in the transaction that flips them CONFIRMED -> PAID;
 *  - the organiser cancel's per-child claim (`group-cancel.ts`,
 *    `postGroupCancelChildLedgerLines`), under its `lock(1)`, for the refund its
 *    frozen `refundPlan` hands back and the figure the cancellation keeps;
 *  - that plan's recovery replay (`executeGroupSettlementRefundPlan`), in the
 *    transaction that writes the refund's mirror.
 *
 * A GROUP CHILD IS CONFIRMED ON THE LEDGER HERE. The settle body that posts every
 * other booking's confirmation lines (`INV-PAY-038`) never sees a group child:
 * the group settle flips it PAID itself. So the settle posts the child's charge
 * lines through the same planner and the same per-booking fence
 * (`bookingHasConfirmationLines`, §4.1a), then its share — without the charges,
 * a share would read as money the club owes back.
 *
 * WHAT IS SWALLOWED AND WHAT IS NOT is `booking-ledger-settlement-sync.ts`'s
 * rule: planning and building are pure, so a throw there is caught and logged
 * and the money movement stands (C4's census reports the gap); the reads and the
 * write are statements and are not wrapped. A replayed settle or cancel posts
 * nothing more: every key is deterministic (`INV-MONEY-033`), and the write
 * skips a key already posted.
 */
import { BookingStatus, type PaymentSource, type Prisma } from "@prisma/client";

import { hasCapturedPayment } from "@/lib/booking-payment-state";
import { planConfirmationChargeLines } from "@/lib/booking-ledger-confirmation-posting";
import {
  planGroupSettlementRefundLine,
  planGroupSettlementShareLines,
  type GroupSettlementForPosting,
  type GroupSettlementRefundSource,
} from "@/lib/booking-ledger-group-settlement-posting";
import { postCancellationLedgerLines } from "@/lib/booking-ledger-cancellation-sync";
import { groupSettledChildKeptFrom } from "@/lib/booking-ledger-group-child-plan";
import { bookingHasConfirmationLines } from "@/lib/booking-ledger-read";
import { openNonCancellationHandBackCents } from "@/lib/edit-refund-hand-back";
import { groupSettlementShareKey } from "@/lib/booking-ledger-posting-keys";
import {
  buildBookingLedgerRows,
  writeBookingLedgerRows,
  type BookingLedgerPosting,
} from "@/lib/booking-ledger-write";
import logger from "@/lib/logger";
import type { CalendarDate } from "@/lib/club-time";
import {
  lockUnjournaledCreditApplicationMembers,
  postBookingLedgerJournal,
  postGroupSettlementReceipt,
  postUnjournaledBookingCreditApplications,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { organiserChildCommittedRefundCents } from "@/lib/organiser-child-refund";
import {
  groupSettlementChildWorthCents,
  type GroupSettlementChildWorth,
} from "@/lib/group-settlement-invoice-binding";

/**
 * The settle's half: each paid child's confirmation lines (once per booking)
 * and its share of the settlement. `children` are exactly the children this
 * settle flipped to PAID, with the worth (price plus a fee recorded on its
 * payment, #3750) the settlement's total was checked against under the same lock.
 */
export async function postGroupSettlementLedgerLines({
  store,
  journal,
  settlement,
  children,
  receiptDate,
}: {
  store: Prisma.TransactionClient;
  /** #4627: the group settle's journal context, resolved before its transaction. */
  journal: BookingJournalContext;
  settlement: GroupSettlementForPosting;
  children: ReadonlyArray<{ id: string; lodgeId: string } & GroupSettlementChildWorth>;
  /** Xero's payment day, decoded at the provider boundary before the transaction. */
  receiptDate?: CalendarDate | null;
}): Promise<number> {
  if (children.length === 0) return 0;
  const bookings = await store.booking.findMany({
    where: { id: { in: children.map((child) => child.id) } },
    select: {
      id: true,
      lodgeId: true,
      totalPriceCents: true,
      promoAdjustmentCents: true,
      guests: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          ageTier: true,
          rateMembershipTypeId: true,
          nights: { select: { stayDate: true, priceCents: true } },
        },
      },
    },
  });
  // The fence, asked per child under the settle's `lock(1)` (§4.1a).
  const unconfirmed = new Set<string>();
  for (const booking of bookings) {
    if (!(await bookingHasConfirmationLines(store, booking.id))) unconfirmed.add(booking.id);
  }

  // The shares are planned for the whole settlement at once (sum or nothing).
  let shares: BookingLedgerPosting[] = [];
  try {
    const plan = planGroupSettlementShareLines({
      settlement,
      // #3750: a child's share is its worth — what its payment records and
      // what the settlement's total counted — so a recorded fee is in it.
      children: children.map((child) => ({ bookingId: child.id, lodgeId: child.lodgeId, shareCents: groupSettlementChildWorthCents(child) })),
    });
    if (!plan.reconciles) {
      logger.error(
        { settlementId: settlement.id, settlementCents: settlement.amountCents, totalShareCents: plan.totalShareCents },
        "Booking ledger: a group settlement's children do not add up to what it collected; no share was posted (#3854)",
      );
    }
    shares = plan.postings;
  } catch (error) {
    logger.error(
      { err: error, settlementId: settlement.id },
      "Booking ledger: could not plan a group settlement's shares; the settle stands and the gap is the census's to report (#3854)",
    );
  }

  // Then each child is built on its own, so one child that cannot be built
  // (an unpriced or malformed strand) never drops the others' lines.
  const rows: ReturnType<typeof buildBookingLedgerRows> = [];
  const failedBookingIds: string[] = [];
  // #4627 (R01): each newly confirmed child, with its confirmation keys, posted
  // into the journal after the write: R01 even for a child whose lines are $0
  // or could not be built, so its later money posts.
  const confirmations = new Map<string, { bookingId: string; lodgeId: string; postingKeys: string[] }>(
    bookings.filter((booking) => unconfirmed.has(booking.id))
      .map((booking) => [booking.id, { bookingId: booking.id, lodgeId: booking.lodgeId, postingKeys: [] }]),
  );
  for (const booking of bookings) {
    try {
      const postings: BookingLedgerPosting[] = [];
      let confirmationKeys: string[] = [];
      if (unconfirmed.has(booking.id)) {
        const plan = planConfirmationChargeLines(booking);
        if (!plan.reconciles) {
          logger.warn(
            { bookingId: booking.id, settlementId: settlement.id, unpricedStrandIds: plan.unpricedStrandIds },
            "Booking ledger: a group-settled child's charge lines do not add up to its final price (#3854)",
          );
        }
        postings.push(...plan.postings);
        confirmationKeys = plan.postings.map((posting) => posting.postingKey);
      }
      postings.push(...shares.filter((share) => share.bookingId === booking.id));
      rows.push(...buildBookingLedgerRows(postings));
      confirmations.get(booking.id)?.postingKeys.push(...confirmationKeys);
    } catch (error) {
      logger.error({ err: error, settlementId: settlement.id, bookingId: booking.id }, "Booking ledger: could not build a group-settled child's lines (#3854)");
      failedBookingIds.push(booking.id);
    }
  }
  if (failedBookingIds.length > 0) {
    logger.error(
      { settlementId: settlement.id, failedBookingIds },
      "Booking ledger: a group settlement posted no lines for these children; the settle stands and the gap is the census's to report (#3854)",
    );
  }
  const written = await writeBookingLedgerRows(store, rows);
  // Every child's credit members, sorted once across the children, before the first R01 (INV-LOCK-002):
  // each child's hook then re-enters keys already held instead of taking them per child.
  await lockUnjournaledCreditApplicationMembers(store, journal, [...confirmations.values()].map((confirmation) => confirmation.bookingId));
  for (const confirmation of confirmations.values()) {
    await postBookingLedgerJournal(store, journal, { ...confirmation, event: { kind: "confirmation" } });
    await postUnjournaledBookingCreditApplications(store, journal, confirmation.bookingId);
  }
  await postGroupSettlementReceipt(store, journal, settlement, shares, receiptDate);
  return written;
}

/** The refund a frozen organiser-cancel plan hands back on one child, once its share is on the ledger. */
export async function postGroupSettlementRefundLedgerLine({
  store,
  settlement,
  bookingId,
  lodgeId,
  refundCents,
}: {
  store: Pick<Prisma.TransactionClient, "bookingLedgerLine">;
  settlement: GroupSettlementRefundSource;
  bookingId: string;
  lodgeId: string;
  refundCents: number;
}): Promise<number> {
  // Only beside the share this settlement posted on the child, as the
  // cancellation lines post only for a child confirmed on the ledger: a child
  // settled before #3854 holds neither, and the back-post (#3583) posts its
  // share, refund and kept figure together.
  const share = await store.bookingLedgerLine.findFirst({
    where: { bookingId, postingKey: groupSettlementShareKey(settlement.id, bookingId) },
    select: { id: true },
  });
  if (!share) return 0;
  let rows: ReturnType<typeof buildBookingLedgerRows> = [];
  try {
    const posting = planGroupSettlementRefundLine({ settlement, bookingId, lodgeId, refundCents });
    rows = buildBookingLedgerRows(posting ? [posting] : []);
  } catch (error) {
    logger.error(
      { err: error, settlementId: settlement.id, bookingId },
      "Booking ledger: could not build a group settlement refund line; the refund stands and the gap is the census's to report (#3854)",
    );
    return 0;
  }
  return writeBookingLedgerRows(store, rows);
}

/**
 * What the organiser's cancellation keeps of one child (§5.1's kept figure for
 * this path): what the settlement paid for it, less every refund made or still
 * owed on it — this cancel's own included — so `owed(b)` is zero once they post.
 * Nothing for a child the settlement never paid.
 *
 * Two plans, two readings of "owed". A card settlement since #3653 refunds each
 * child by its own debt, and `organiserChildCommittedRefundCents` counts the
 * refund rows and every debt still owed. A plan frozen before #3653, or an
 * Internet Banking settlement's, is the `{childId: cents}` mirror plan: the
 * child's mirror before this cancel plus its planned share, whether or not the
 * card refund has gone through yet (a failed one is replayed from the plan).
 */
async function groupSettledChildCancellationKeptCents(
  db: Prisma.TransactionClient,
  child: {
    status: BookingStatus;
    payment: { id: string; status: string; amountCents: number; refundedAmountCents: number } | null;
  },
  plan: GroupCancelRefundPlan,
): Promise<number> {
  const payment = child.payment;
  if (child.status !== BookingStatus.PAID || !payment || !hasCapturedPayment(payment)) return 0;
  return groupSettledChildKeptCents(db, payment, plan);
}

type GroupCancelRefundPlan = { kind: "per-child"; paymentIntentId: string } | { kind: "mirror"; plannedRefundCents: number };

/**
 * The kept figure for a child the settlement paid, `payment` as it stood when
 * the organiser cancelled it: the per-child plan's committed refunds and the
 * payment's open edit / refund-request hand-backs (#3827, `INV-PAY-117` — the
 * same read the cancel's refund was sized net of) read from the database under
 * the claim's `lock(1)`, then the one formula the back-post and the census plan
 * with (`groupSettledChildKeptFrom`, #3854 F1), so history keeps what the live
 * cancel would have kept.
 */
async function groupSettledChildKeptCents(
  db: Prisma.TransactionClient,
  payment: { id: string; amountCents: number; refundedAmountCents: number },
  plan: GroupCancelRefundPlan,
): Promise<number> {
  return groupSettledChildKeptFrom(
    { ...payment, openNonCancellationHandBackCents: await openNonCancellationHandBackCents(db, payment.id) },
    plan.kind === "per-child"
      ? { kind: "per-child", committedRefundCents: await organiserChildCommittedRefundCents(db, payment, plan.paymentIntentId) }
      : plan,
  );
}

/**
 * The organiser cancel's per-child half, in its claim transaction after its
 * `lock(1)`: the refund a mirror plan hands back on the child (posted beside the
 * mirror that records it; a #3653 per-child debt posts from its own refund row
 * instead), then the child's cancellation lines with what the club keeps.
 * `plannedRefundCents` is the mirror plan's share as frozen, which a failed card
 * refund does not clear, so the kept figure is the same whether the refund went
 * through now or is replayed from the plan later.
 */
export async function postGroupCancelChildLedgerLines(
  tx: Prisma.TransactionClient,
  input: {
    child: {
      id: string;
      lodgeId: string;
      status: BookingStatus;
      payment: { id: string; status: string; amountCents: number; refundedAmountCents: number } | null;
    };
    settlement: { id: string; source: PaymentSource; stripePaymentIntentId: string | null } | null;
    mirrorPlan: boolean;
    refundForChild: number;
    plannedRefundCents: number;
    /** #4627: the organiser cancel's journal context, resolved before its transaction. */
    journal: BookingJournalContext;
  },
): Promise<void> {
  const { child, settlement } = input;
  if (settlement && input.mirrorPlan && child.payment) {
    await postGroupSettlementRefundLedgerLine({
      store: tx,
      // The cancel writes the plan; no Stuck States close can have paid it by bank yet (#4851).
      settlement: { ...settlement, refundPaidByBank: false },
      bookingId: child.id,
      lodgeId: child.lodgeId,
      refundCents: input.refundForChild,
    });
  }
  const keptCents = settlement
    ? await groupSettledChildCancellationKeptCents(
        tx,
        child,
        input.mirrorPlan || !settlement.stripePaymentIntentId
          ? { kind: "mirror", plannedRefundCents: input.plannedRefundCents }
          : { kind: "per-child", paymentIntentId: settlement.stripePaymentIntentId },
      )
    : 0;
  await postCancellationLedgerLines({
    store: tx,
    journal: input.journal,
    bookingId: child.id,
    lodgeId: child.lodgeId,
    keptCents,
    site: "group-cancel:organiser-settled-child",
  });
}
