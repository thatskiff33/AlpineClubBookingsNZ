import { bindOrganiserExtraRefundToHandBack } from "@/lib/organiser-extra-netting";
import { postHandBackObligation, type BookingJournalContext } from "@/lib/member-money/doors";
import {
  ManualRefundTaskKind,
  type Payment,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";

import {
  getRemainingRefundableCents,
  getRemainingRefundableCentsNetOf,
  type BookingPaymentState,
} from "@/lib/booking-payment-state";
import {
  editRefundHandBackOccurrenceKey,
  OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT,
  OPEN_NON_CANCELLATION_HAND_BACKS_SELECT,
  refundRequestHandBackOccurrenceKey,
} from "@/lib/manual-refund-task-settlement-rules";
import {
  GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_AND_HAND_BACKS_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE,
  REVIEW_REFUND_EXCEEDS_CASH_NOTE_TO_CHECK_MESSAGE,
  REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE,
} from "@/lib/edit-financial-review-refund-refusals";
import { readOpenCardRefundDebt } from "@/lib/card-plan-held-back";
import { cardRefundOwedBesideSupersededHeldBack } from "@/lib/open-card-refund-owed-by-charge";
import { sumInternetBankingMintedCentsForBookings } from "@/lib/internet-banking-late-cash-credit";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import { readSupersededCaptureHeldBack, type SupersededCaptureHeldBackReading } from "@/lib/superseded-capture-hold-back";
import { type HeldTaskCheck, readHeldBankRefund, recordHeldCheckOnTask } from "@/lib/xero-inbound/unproved-note-refund";
import { readUncountedNoteRefundCents } from "@/lib/xero-inbound/uncounted-note-refunds";
import { waitingHeldRefundCents } from "@/lib/xero-inbound/held-refund-answers";
import { reasonWithHeldCheck } from "@/lib/bank-refund-held-note";
import { MANUAL_REFUND_TASK_REASON_MAX } from "@/lib/manual-subscription-payment";
import { bankTransferRefundPayee, type BankTransferRefundPayee } from "@/lib/group-organiser-paid";
import { GroupCancelInProgressError, groupCancelInProgress } from "@/lib/group-cancel-in-progress";
import { disputedEditRefundHandBackReason, editRefundHandBackReason, refundRequestHandBackReason } from "@/lib/manual-refund-task-copy";
import { paymentDisputedCaptureCents, type HoldingDispute } from "@/lib/stripe-dispute-hold";
import { bookingNoCardRefundAtRaiseContext, noCardRefundAtRaiseContext } from "@/lib/hand-back-no-card-refund-at-raise";
import { seedUnevidencedCardCapture } from "@/lib/payment-transactions";

/**
 * #3827 (owner decision D-3813-6, `INV-PAY-117`): AN EDIT'S REFUND THAT THE
 * CLUB SENDS BACK BY HAND.
 *
 * A price reduction on a booking paid by card is refunded through Stripe after
 * the edit commits. One paid by internet banking (or marked paid in cash) has
 * no card to refund, and before this the edit recorded a refund amount, queued
 * the Xero credit note and told the member the refund "has been processed" -
 * while asking nobody to send the money. Now every such reduction, from any
 * edit door or a guest's acceptance, raises ONE officer task in the existing
 * money-to-settle queue, inside the edit's own transaction (no provider call),
 * and the member is told the club will refund them by bank transfer. The Xero
 * credit note stays exactly as it was. Completing the task is the cancellation
 * hand-back's completion: it records the refund on the payment, the booking
 * ledger's bank-refund line and the booking event - and queues no second Xero
 * note, because the edit's own note already corrects the invoice.
 */

/**
 * Does this edit's refund go back by hand? True exactly when the edit returns
 * money (`refundAmountCents`, never the account-credit arm) and that money is
 * not the card's to return (`hasSucceededPayment`, the same test that decides
 * whether a Stripe refund runs): it was not captured through Stripe, or
 * (#5212, `INV-PAY-160`) it was a card payment Stripe holds no intent for
 * (`bookingHasCardToRefund`). Or (#5061 follow-up, `INV-PAY-154`) it is
 * the card's, but a Stripe dispute holds it (`refundHeldForDispute`), so the
 * treasurer settles it. The one spelling for every door.
 */
export function editRefundGoesBackByHand(adjusted: {
  refundAmountCents: number;
  hasSucceededPayment: boolean;
  refundHeldForDispute: boolean;
}): boolean {
  return adjusted.refundAmountCents > 0 && (!adjusted.hasSucceededPayment || adjusted.refundHeldForDispute);
}

/**
 * #3949 (`INV-PAY-137`): WHO that bank transfer goes to, or null when the
 * edit's refund is not sent by hand: the member, or the group organiser who
 * paid for the booking by internet banking (`bankTransferRefundPayee`). The
 * one answer the hand-back's reason and the "Booking Modified" email share.
 * A disputed refund is always the member's own card payment.
 */
export function editRefundBankTransferPayee(
  adjusted: Parameters<typeof editRefundGoesBackByHand>[0],
  booking: Parameters<typeof bankTransferRefundPayee>[0],
): BankTransferRefundPayee | null {
  if (!editRefundGoesBackByHand(adjusted)) return null;
  return adjusted.refundHeldForDispute ? "member" : bankTransferRefundPayee(booking);
}

/**
 * #3949 review round 4 (`INV-PAY-137`): a refund to the group organiser is never RAISED on a child while the
 * organiser's group cancel is between its plan and this child's claim (`groupCancelInProgress`): the plan froze the
 * child's share net of the hand-backs then open and pays it whole at the claim, so a new one would pay the organiser
 * twice. The child's status is read here under the caller's `lock(1)`. Throws, so the edit or the approval rolls back
 * whole and its door answers 409.
 */
async function refuseOrganiserHandBackWhileGroupCancelInProgress(tx: Prisma.TransactionClient, bookingId: string): Promise<void> {
  const child = await tx.booking.findUnique({ where: { id: bookingId }, select: { status: true, parentBookingId: true } });
  if (child && (await groupCancelInProgress(tx, child))) throw new GroupCancelInProgressError();
}

/**
 * #5061 follow-up (`INV-PAY-154`): the disputes holding the payment, for the
 * hand-back's reason - the same read `applyPaymentAdjustments` made, repeated
 * under the same locks so it names the disputes that decided it.
 */
async function editRefundHoldingDisputes(tx: Prisma.TransactionClient, paymentId: string): Promise<HoldingDispute[]> {
  const payment = await tx.payment.findUniqueOrThrow({
    where: { id: paymentId },
    select: { id: true, stripePaymentIntentId: true, additionalPaymentIntentId: true },
  });
  return (await paymentDisputedCaptureCents(tx, payment)).disputes;
}

/**
 * Raise the edit's refund hand-back, when it owes one, and say whether it did.
 * Every edit door and a guest's acceptance raise it here, so this is where a refund to the organiser is refused
 * while the group cancel is part-way through (`refuseOrganiserHandBackWhileGroupCancelInProgress`).
 *
 * IDEMPOTENT PER MODIFICATION: the occurrence key is unique, and the insert is
 * `ON CONFLICT DO NOTHING` (`skipDuplicates`) rather than a create that could
 * raise a unique violation, which in Postgres would abort the edit's whole
 * transaction. Runs under the edit's own locks; takes none of its own.
 *
 * The amount is fixed at creation (`raisedAmountCents` mirrors it), as every
 * hand-back's is: it is the refund the edit already decided, not an officer's
 * estimate.
 */
export async function raiseEditRefundHandBackIfOwed(
  tx: Prisma.TransactionClient,
  params: {
    bookingId: string;
    paymentId: string | null;
    bookingModificationId: string;
    /** `refundCheck` (ALP-1230, `INV-PAY-195`): a credit note this task's payer has to check first. */
    adjusted: Parameters<typeof editRefundGoesBackByHand>[0] & { refundCheck?: HeldTaskCheck | null };
    /** What changed, for the task's reason line (e.g. "date change"). */
    editLabel: string;
    /** #3949: whether the group organiser paid for it, whom the reason names as the payee. */
    booking: Parameters<typeof bankTransferRefundPayee>[0];
    /** #4516 (M4d): the edit's journal context. Present, the hand-back's refund debt posts with the task. */
    journal?: BookingJournalContext | null;
    actorMemberId?: string | null;
  },
): Promise<boolean> {
  const { bookingId, paymentId, bookingModificationId, adjusted, editLabel, booking } = params;
  const payee = editRefundBankTransferPayee(adjusted, booking);
  if (payee === null || paymentId === null) return false;
  if (payee === "organiser") await refuseOrganiserHandBackWhileGroupCancelInProgress(tx, bookingId);
  const check = adjusted.refundCheck ?? null;
  await tx.manualRefundTask.createMany({
    data: [
      {
        bookingId,
        paymentId,
        amountCents: adjusted.refundAmountCents,
        raisedAmountCents: adjusted.refundAmountCents,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: editRefundHandBackOccurrenceKey(bookingModificationId),
        // #5290: raised because no card could carry it, unless a dispute holds a card refund; its close's bank line reads it.
        reviewContext: noCardRefundAtRaiseContext(!adjusted.refundHeldForDispute),
        reason: reasonWithHeldCheck(adjusted.refundHeldForDispute
          ? disputedEditRefundHandBackReason({ bookingId, editLabel, disputes: await editRefundHoldingDisputes(tx, paymentId) })
          : editRefundHandBackReason({ bookingId, editLabel, payee }), check?.held ?? null, MANUAL_REFUND_TASK_REASON_MAX),
      },
    ],
    skipDuplicates: true,
  });
  // The task is read only when something needs its id: the organiser binding, or the journal's R05.
  if (payee !== "organiser" && !params.journal && !check) return true;
  const task = await tx.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: editRefundHandBackOccurrenceKey(bookingModificationId) }, select: { id: true, amountCents: true } });
  if (check) await recordHeldCheckOnTask(tx, check, { id: task.id, cents: task.amountCents ?? 0 });
  if (payee === "organiser") await bindOrganiserExtraRefundToHandBack(tx, { bookingId, handBackTaskId: task.id });
  // Replay posts nothing more: the obligation's key is already live.
  if (params.journal && task.amountCents) {
    await postHandBackObligation(tx, params.journal, { bookingId, taskId: task.id, amountCents: task.amountCents, origin: "APP", actorMemberId: params.actorMemberId ?? null, debtorRead: "booking-row" });
  }
  // #5290 (PR #5650 review): raised because no card could carry it, the card money Stripe has no record of gets its
  // captured row and receipt now, so a card captured before the close is counted beside it, never instead of it.
  if (params.journal && payee === "member" && !adjusted.refundHeldForDispute) await seedUnevidencedCardCapture(tx, params.journal, paymentId);
  return true;
}

/**
 * #3827 (owner decision D-3813-7, `INV-PAY-118`): AN APPROVED REFUND REQUEST'S
 * REFUND THAT THE CLUB SENDS BACK BY HAND.
 *
 * Approving an appeal refunds through Stripe whatever the payment's card
 * ledger can carry. Before this, the rest - all of it, on a booking paid by
 * internet banking - was answered with a Xero credit note and nothing else:
 * `refundedAmountCents` never moved, nobody was asked to send the money, and a
 * second appeal could be approved against the same cash. Now that remainder
 * raises ONE officer task in the money-to-settle queue, inside the approval's
 * own transaction under `lock(1)`, and is netted from refundable cash until the
 * treasurer marks it paid back (which records the refund on the payment and,
 * D-3813-8, queues this request's own Xero refund credit note for the amount
 * paid back - `enqueueXeroRefundRequestCreditNoteOperation`).
 *
 * IDEMPOTENT PER REFUND REQUEST, as the edit's is per modification: the
 * occurrence key is unique and the insert is `ON CONFLICT DO NOTHING`. The
 * amount is fixed at creation. Returns how many rows it inserted (0 or 1).
 */
export async function raiseRefundRequestHandBack(
  tx: Prisma.TransactionClient,
  params: {
    bookingId: string;
    paymentId: string;
    refundRequestId: string;
    /** The approved amount no card refund carries; nothing is raised at 0. */
    amountCents: number;
    /** #3949: whether the group organiser paid for it, whom the reason names as the payee. */
    booking: Parameters<typeof bankTransferRefundPayee>[0];
    /** #4516 (M4d): the approval's journal context. Present, the bank part's refund debt posts with the task. */
    journal?: BookingJournalContext | null;
    actorMemberId?: string | null;
    /** ALP-1230: of a held request, what an edit of the live booking owed: its price cut already credited the member, so it is no concession. */
    owedByEditCents?: number;
  },
): Promise<number> {
  const { bookingId, paymentId, refundRequestId, amountCents, booking } = params;
  if (amountCents <= 0) return 0;
  const payee = bankTransferRefundPayee(booking);
  if (payee === "organiser") await refuseOrganiserHandBackWhileGroupCancelInProgress(tx, bookingId);
  const raised = await tx.manualRefundTask.createMany({
    data: [
      {
        bookingId,
        paymentId,
        amountCents,
        raisedAmountCents: amountCents,
        kind: ManualRefundTaskKind.CANCELLED_BOOKING_HAND_BACK,
        occurrenceKey: refundRequestHandBackOccurrenceKey(refundRequestId),
        // #5290 (PR #5650 review): whether no card could carry it, fixed here, so its close's bank refund line never
        // re-reads a card that appeared since (the same record an edit's and a cancel's hand-back keep).
        reviewContext: await bookingNoCardRefundAtRaiseContext(tx, bookingId),
        reason: refundRequestHandBackReason({ bookingId, payee }).slice(0, MANUAL_REFUND_TASK_REASON_MAX),
      },
    ],
    skipDuplicates: true,
  });
  // The journal's R05 for the bank part; a replay posts nothing more (its key is already live).
  if (params.journal) {
    const task = await tx.manualRefundTask.findUniqueOrThrow({ where: { occurrenceKey: refundRequestHandBackOccurrenceKey(refundRequestId) }, select: { id: true, amountCents: true } });
    if (task.amountCents) {
      // An appeal's give-back is a concession, as the card part's is (refund-requests/[id]/route.ts, design R05).
      await postHandBackObligation(tx, params.journal, { bookingId, taskId: task.id, amountCents: task.amountCents, origin: "OFFICER", actorMemberId: params.actorMemberId ?? null, debtorRead: "booking-row", concessionCents: Math.max(0, task.amountCents - (params.owedByEditCents ?? 0)) });
    }
  }
  return raised.count;
}

/**
 * The one read a refund sizer needs for the money below: a client that can
 * aggregate `ManualRefundTask`. A transaction under the caller's locks, or the
 * pooled client for an advisory quote that holds none.
 */
export type OpenNonCancellationHandBackDb = Pick<PrismaClient, "manualRefundTask">;

/**
 * #3827 (`INV-PAY-117`): MONEY ALREADY PROMISED BACK, NOT YET SENT.
 *
 * An edit refund hand-back is raised when the edit commits, but the payment's
 * `refundedAmountCents` moves only when the treasurer marks it paid back. Until
 * then the payment still reads as if that money were refundable, so a second
 * reduction, a guest's acceptance or a cancellation would size its own refund
 * off cash the club has already promised - $250 of tasks against $200 taken.
 *
 * This is the sum of the OPEN edit refund hand-backs on one payment - and,
 * since D-3813-7, of the OPEN refund-request hand-backs, which an approved
 * appeal on an internet-banking booking raises on the same terms (without them
 * a second appeal could be approved against the cash the first one promised).
 * A completed one has moved `refundedAmountCents` and drops out here as it
 * does; a dismissed one was never sent, so its money is refundable again.
 */
export async function openNonCancellationHandBackCents(
  db: OpenNonCancellationHandBackDb,
  paymentId: string | null | undefined,
  /** #3949: a hand-back sizing its OWN completion leaves itself out. */
  excludeTaskId?: string,
): Promise<number> {
  if (!paymentId) return 0;
  const open = await db.manualRefundTask.aggregate({
    where: { paymentId, ...OPEN_NON_CANCELLATION_HAND_BACKS_SELECT.where, ...(excludeTaskId ? { NOT: { id: excludeTaskId } } : {}) },
    _sum: { amountCents: true },
  });
  return open._sum.amountCents ?? 0;
}

/**
 * #3827 (`INV-PAY-117`): THE REFUNDABLE CASH ON A PAYMENT, NET OF REFUNDS
 * ALREADY PROMISED BACK BY HAND (an edit's, or an approved refund request's).
 * The figure an edit, a guest's acceptance, a cancellation and a refund
 * appeal's approval size their refund from, so what the club promises back
 * never exceeds what it took. The other `INV-PAY-117` figure is
 * `editHandBackCashCeiling` below, which also nets the card refunds still owed,
 * for the two readers that size an edit's hand-back after the fact. Read under
 * the locks the caller already holds
 * (the global cohort key on every edit, acceptance, paid cancel and appeal
 * approval), which every raise of such a task also holds, so no task can
 * appear between this read and the caller's own raise.
 */
export async function refundableCashNetOfOpenHandBacks(
  db: OpenNonCancellationHandBackDb,
  payment: (BookingPaymentState & { id: string }) | null | undefined,
): Promise<number> {
  if (getRemainingRefundableCents(payment) === 0 || !payment) return 0;
  return getRemainingRefundableCentsNetOf(
    payment,
    await openNonCancellationHandBackCents(db, payment.id),
  );
}

/**
 * #3827, ALP-1004 (`INV-PAY-117`): THE MOST AN EDIT'S HAND-BACK MAY PROMISE BACK
 * ON ONE PAYMENT, for the two readers that size it after the fact: the reopen of
 * a dismissed edit hand-back and an edit review refunded by hand. The
 * refundable cash less the open non-cancellation hand-backs and (ALP-1004) the
 * card refunds the payment still owes, the appeal cap's shared card part
 * (`INV-PAY-118`). A card refund in flight or refused by Stripe has not moved
 * `refundedAmountCents`, so without it a reopen after an appeal's card refund
 * reads that cash as free. The late-cash credit stays the appeal's alone, and
 * so does a superseded capture's hold-back here: these two readers do not net it,
 * while an edit's own sizing does (`refundableCashForModification`,
 * `INV-PAY-150`). 0 with no payment or no capture.
 *
 * `withoutCardDebtCents` is the same figure before the card part,
 * `refundableCents` the figure before either part and `cardRefundOwedCents` the
 * card part itself, so a refusal can say which of the card refund still owed
 * and the open hand-backs it is up against. `noteToCheckCents` (ALP-1230,
 * `INV-PAY-195`) is what the bank transfer's notes take off it: a refund held for an officer's check, what a
 * credit note nobody has been asked about may have given back, and what the notes
 * show beyond the stored total. Both
 * callers hold `lock(1)` and then the Payment row (`INV-LOCK-002`): the
 * failed-later card debt is written under the Payment row alone (#4104).
 */
export async function editHandBackCashCeiling(
  db: Prisma.TransactionClient,
  paymentId: string | null | undefined,
  /** ALP-1230: `notOwedCents` as `refundAppealApprovalCeiling`'s. */
  { notOwedCents = 0 }: { notOwedCents?: number } = {},
): Promise<{ ceilingCents: number; withoutCardDebtCents: number; refundableCents: number; cardRefundOwedCents: number; noteToCheckCents: number }> {
  if (!paymentId) return { ceilingCents: 0, withoutCardDebtCents: 0, refundableCents: 0, cardRefundOwedCents: 0, noteToCheckCents: 0 };
  const paidFrom = await db.payment.findUnique({ where: { id: paymentId }, select: { id: true, source: true } });
  const heldCents = (paidFrom && (await readHeldBankRefund(db, paidFrom))?.leftAloneIfSecondCents) || 0;
  const openCents = Math.max(0, (await openNonCancellationHandBackCents(db, paymentId)) - notOwedCents);
  const handBackCents = openCents + heldCents;
  const { payment, cardRefundOwedCents } = await readOpenCardRefundDebt(db, paymentId);
  const ceilingCents = getRemainingRefundableCentsNetOf(payment, handBackCents + cardRefundOwedCents);
  return {
    ceilingCents,
    withoutCardDebtCents: getRemainingRefundableCentsNetOf(payment, handBackCents),
    refundableCents: getRemainingRefundableCents(payment),
    cardRefundOwedCents,
    noteToCheckCents: getRemainingRefundableCentsNetOf(payment, openCents + cardRefundOwedCents) - ceilingCents,
  };
}

/**
 * #3827, ALP-1004 (`INV-PAY-117`): an edit review refunded BY HAND is refused
 * past `editHandBackCashCeiling` - before its claim, under the caller's
 * lock(1) and the Payment row, so the task stays OPEN. The ledger cap inside
 * `applyLocalRefundAllocation` counts only what was already refunded, so on
 * its own it would let the review promise an open hand-back's cash, or a card
 * refund's still owed, again. The refusal names the card refund whenever one
 * is still owed on the payment (owner decision, 20 Dec 2026: name the card
 * refund), judged by the debt's own amount rather than by how far it lowers the
 * cap, so a payment the hand-backs already over-promise still names it; and the
 * hand-backs as well when they lower the cap too: dismissing them alone would
 * still refuse the amount. Otherwise it keeps the hand-backs' wording.
 */
export async function assertByHandReviewRefundWithinUnpromisedCash(
  db: Prisma.TransactionClient,
  paymentId: string,
  amountCents: number,
): Promise<void> {
  const { ceilingCents, withoutCardDebtCents, refundableCents, cardRefundOwedCents, noteToCheckCents } = await editHandBackCashCeiling(db, paymentId);
  if (amountCents <= ceilingCents) return;
  const cardRefundOwed = cardRefundOwedCents > 0;
  const handBacksLower = withoutCardDebtCents < refundableCents;
  throw new ManualBookingPaymentError(
    // Without the note there would be enough, so the note is what the officer has to settle.
    amountCents <= ceilingCents + noteToCheckCents ? REVIEW_REFUND_EXCEEDS_CASH_NOTE_TO_CHECK_MESSAGE
      : !cardRefundOwed ? REVIEW_REFUND_EXCEEDS_UNPROMISED_CASH_MESSAGE
      : handBacksLower ? REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_AND_HAND_BACKS_MESSAGE
      : REVIEW_REFUND_EXCEEDS_CASH_CARD_REFUND_OWED_MESSAGE,
    400,
  );
}

/**
 * #3949 (`INV-PAY-137`): a hand-back on a joiner's booking the organiser paid
 * for by internet banking (an edit's, an approved appeal's, a refund-direction
 * review's, or the joiner's own cancellation's) completes onto the child's
 * mirror (`group-settlement-mirror-hand-back.ts`), which no
 * `PaymentTransaction` backs, so the ledger cap inside
 * `applyLocalRefundAllocation` cannot guard it. This is its cap, before the
 * claim and under the completion's `lock(1)` and the Payment row: what the
 * child's payment still holds, less every OTHER open edit or appeal hand-back
 * on it (this task's own amount is the one being settled). A cancellation's own
 * open task is not netted here: it was netted when each refund was sized
 * (`INV-PAY-117` for the cancel after an edit, `INV-PAY-118` for an appeal).
 */
export async function assertGroupMirrorHandBackWithinUnpromisedCash(
  db: OpenNonCancellationHandBackDb & Pick<PrismaClient, "payment">,
  { paymentId, taskId, amountCents }: { paymentId: string; taskId: string; amountCents: number },
): Promise<void> {
  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    select: { status: true, amountCents: true, refundedAmountCents: true },
  });
  const promisedCents = await openNonCancellationHandBackCents(db, paymentId, taskId);
  if (amountCents > getRemainingRefundableCentsNetOf(payment, promisedCents)) {
    throw new ManualBookingPaymentError(GROUP_MIRROR_HAND_BACK_EXCEEDS_CASH_MESSAGE, 400);
  }
}

/** What a refund appeal's cap reads: hand-back tasks, member credit and (#4124) the payment's card refunds. */
export type RefundAppealCapDb = Pick<PrismaClient, "manualRefundTask" | "memberCredit" | "payment">;

/**
 * #3827 (`INV-PAY-118`): the sum of EVERY open hand-back on one payment - any
 * kind, the cancellation's own included. Only a refund appeal's cap reads
 * this; an edit or a cancel reads `openNonCancellationHandBackCents`, which
 * leaves the cancellation's task out by design.
 */
export async function openHandBackCentsForRefundAppeal(
  db: Pick<PrismaClient, "manualRefundTask">,
  paymentId: string,
): Promise<number> {
  const open = await db.manualRefundTask.aggregate({
    where: { paymentId, ...OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT.where },
    _sum: { amountCents: true },
  });
  return open._sum.amountCents ?? 0;
}

/**
 * #3827 (`INV-PAY-118`): what a refund appeal must treat as ALREADY handed
 * back, beyond `refundedAmountCents`, in its three parts: every hand-back
 * still open on the payment, the member credit already minted from its late
 * cash (`OPEN_HAND_BACKS_FOR_REFUND_APPEAL_SELECT` says why each is missing from the mirror), and
 * (#4124) the card refunds the payment still owes.
 *
 * The parts are kept apart because the organiser-card cap (`INV-PAY-123`)
 * already nets this child's card refund debts in its own headroom
 * (`organiserCardAppealCap`), so it takes only the first two; every other cap
 * takes all three (`totalRefundAppealHandedBackCents`, through
 * `refundAppealApprovalCeiling`).
 *
 * LOCKED READERS - the approval, and the reopen of a dismissed appeal task
 * or (ALP-907) of a cancellation's own on a captured payment - take
 * `lock(1)` and then the Payment row (`lockPaymentForRefundedTotal`)
 * BEFORE this, then read the payment after it. No writer holding either lock
 * can then land between these reads and the payment's: every refunded-total
 * writer and a cancellation hand-back's completion hold the Payment row, a
 * card refund Stripe failed later is kept owed under it (#4104), and every
 * other hand-back writer and the late-cash mint hold `lock(1)`. The member's
 * request and the screens read it unlocked, as advice.
 */
export type RefundAppealHandedBack = {
  /** Every hand-back still open on the payment, the cancellation's own included. */
  handBackCents: number;
  /** Member credit already minted from the booking's late cash. */
  lateCashCreditCents: number;
  /**
   * #4124: the card refunds the payment still owes (`openCardRefundOwedCents`), less (ALP-1036) what open superseded
   * refund rows, and rows owing a superseded refund again (`owedAgainByTransaction`), owe of the superseded hold-back
   * passed in (`cardRefundOwedBesideSupersededHeldBack`).
   */
  cardRefundOwedCents: number;
};

/**
 * The three parts of what a refund appeal treats as already handed back (`RefundAppealHandedBack`).
 * `supersededHeldBack` (ALP-1036): the superseded-capture hold-back the cap also nets, so the card part leaves out
 * the cash it already holds; none for a caller that nets no hold-back (the organiser-card cap reads no card part).
 */
export async function refundAppealHandedBackParts(
  db: RefundAppealCapDb,
  payment: { id: string; bookingId: string },
  supersededHeldBack: SupersededCaptureHeldBackReading = { byTransaction: new Map(), totalCents: 0 },
): Promise<RefundAppealHandedBack> {
  return {
    handBackCents: await openHandBackCentsForRefundAppeal(db, payment.id),
    lateCashCreditCents: await sumInternetBankingMintedCentsForBookings(db, [payment.bookingId]),
    cardRefundOwedCents: await openCardRefundDebtCents(db, payment.id, supersededHeldBack),
  };
}

/** Every part a refund appeal's cap nets: hand-backs, late-cash credit and owed card refunds. */
export function totalRefundAppealHandedBackCents(parts: RefundAppealHandedBack): number {
  return parts.handBackCents + parts.lateCashCreditCents + parts.cardRefundOwedCents;
}

/**
 * #4124 (`INV-PAY-118`): the card refunds the payment still owes, through their one read (`readOpenCardRefundDebt`,
 * `card-plan-held-back.ts`), less (ALP-1036) what of them the superseded hold-back already holds.
 */
async function openCardRefundDebtCents(
  db: Pick<PrismaClient, "payment">,
  paymentId: string,
  supersededHeldBack: SupersededCaptureHeldBackReading,
): Promise<number> {
  const { payment } = await readOpenCardRefundDebt(db, paymentId);
  return payment ? cardRefundOwedBesideSupersededHeldBack(payment, supersededHeldBack) : 0;
}

/**
 * #3827 (`INV-PAY-118`), #4872 (`INV-PAY-150`): THE MOST A REFUND APPEAL MAY
 * PROMISE BACK: the refundable cash less `totalRefundAppealHandedBackCents`
 * and a live superseded capture's hold-back. The hold-back and the parts are
 * read before the payment. ONE figure for the approval (outside an organiser's
 * card, `INV-PAY-123`, which takes `handedBack` and the payment read here), the
 * reopen of a dismissed appeal hand-back or of a cancellation's own (ALP-907),
 * and the member's appeal. The locked callers hold `lock(1)` and the Payment
 * row first (`RefundAppealHandedBack` says why both). The member's request
 * reads it unlocked, as advice. The admin list's screen figure is
 * `refundAppealCeilingParts`, its pure mirror over rows already loaded.
 * The approval plans its card refund around `readCardPlanHeldBack`
 * (ALP-1024), which this figure does not net again: it already nets the owed
 * card refunds (`cardRefundOwedCents`).
 *
 * ALP-1036: each cent once. `Payment.amountCents` counts a superseded capture
 * once, and an open superseded refund row, or a row owing its refund again
 * after Stripe failed it later, is in both the hold-back and the owed card
 * refunds, so the card part leaves out what the hold-back holds of them
 * (`cardRefundOwedBesideSupersededHeldBack`).
 */
export async function refundAppealApprovalCeiling(
  db: Prisma.TransactionClient,
  payment: { id: string; bookingId: string },
  /**
   * ALP-1230 (`INV-PAY-195`): `answeringRequestId` is the held request being answered, which leaves itself out of what
   * is promised. `countingNotes`: the caller is about to add the notes' own cents to the total, so they are still free.
   * `notOwedCents`: what of the open hand-backs the answer being recorded says nobody is owed (`count-second-refund.ts`).
   */
  { answeringRequestId, countingNotes = false, notOwedCents = 0 }: { answeringRequestId?: string; countingNotes?: boolean; notOwedCents?: number } = {},
): Promise<{
  ceilingCents: number;
  handedBack: RefundAppealHandedBack;
  payment: Pick<Payment, "id" | "source" | "status" | "amountCents" | "refundedAmountCents"> | null;
  /** What the credit notes took off, for a refusal to say so. */
  uncountedNoteCents: number;
}> {
  const heldBack = await readSupersededCaptureHeldBack(db, payment.id);
  const handedBack = await refundAppealHandedBackParts(db, payment, heldBack);
  // ALP-1230: a refund on hold is promised, and what the notes show beyond the stored total has gone back already.
  const uncountedNoteCents = countingNotes ? 0 : await readUncountedNoteRefundCents(db, payment.id);
  const heldCents = (await waitingHeldRefundCents(db, payment.id, answeringRequestId)) + uncountedNoteCents;
  const fresh = await db.payment.findUnique({
    where: { id: payment.id },
    select: { id: true, source: true, status: true, amountCents: true, refundedAmountCents: true },
  });
  return {
    ceilingCents: getRemainingRefundableCentsNetOf(fresh, Math.max(0, totalRefundAppealHandedBackCents(handedBack) - notOwedCents) + heldBack.totalCents + heldCents),
    handedBack,
    payment: fresh,
    uncountedNoteCents,
  };
}
