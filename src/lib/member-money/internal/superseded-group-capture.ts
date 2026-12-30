import type { Prisma } from "@prisma/client";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import { assertGlobalLockHeld } from "../../global-lock-held";
import logger from "../../logger";
import { isStripeKeyOfSenderPrefix } from "../../payment-recovery-keys";
import { isRecordedRefundStatus } from "../../payment-transaction-status";
import { lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { eventPosted } from "./booking-journal-read";
import { moveMergedDebtorResidue, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys } from "./keys";
import type { MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, releaseMemberMoneyRefundReservation, reverseMemberMoneyJournal } from "./post";
import { answeringReservation, journalOf, postRefundCash, reverseFailedRefund, type RefundRow } from "./refund-cash";
import { OPEN_RESERVATION_WHERE, refundFamily, refundObligationChain, stripeKeyOfReservation } from "./refund-family";
import { lockedRefundBooking, reverseRefundObligation } from "./refund-obligations";

/**
 * A GROUP CARD PAYMENT THAT SETTLED NOTHING (#4518, Ledger M6b; design R05/R06/R12 for a superseded intent). Stripe
 * took the organiser's money for a group that no longer wanted it, and the webhook refunds it in full. No
 * `PaymentTransaction` or `PaymentRefund` row holds either, so the journal keeps them on the organiser's own booking:
 *
 * - **R06** `capture:<intent>`: the cash Stripe holds, owed to nobody yet, sourced on the intent itself.
 * - **R05** `capture-return` and the reservation: posted by the one reservation step (`reserveCardRefundSlice`), which
 *   finds this receipt by its intent, under Stripe's own key for the refund.
 * - **R12** `refund:<refund>` once Stripe answers, and **R13** when Stripe fails it later.
 *
 * A booking with no R01, or no payment, posts nothing, and its refund is sent as before M6b.
 */

type Db = Prisma.TransactionClient;

export interface SupersededGroupCapture {
  /** The organiser's own booking, which holds the money until it goes back. */
  bookingId: string;
  groupBookingId: string;
  paymentIntentId: string;
  amountCents: number;
  capturedAt?: Date;
}

/**
 * R06 for the payment, once. The caller holds `lock(1)`, under which it has re-read that the payment settles no group,
 * then the organiser's booking row and Payment row are taken here, in the doors' order (`INV-LOCK-002`).
 */
export async function postSupersededGroupCapture(tx: Db, context: BookingJournalContext, capture: SupersededGroupCapture): Promise<void> {
  if (isBookingJournalInactive(context)) return;
  await assertGlobalLockHeld(tx, "Post superseded group capture");
  if (!(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(capture.bookingId)))) return;
  const { bookingId, lodgeId, owner } = await lockedRefundBooking(tx, capture.bookingId);
  await lockMemberMoneyPayment(tx, bookingId);
  const eventKey = memberMoneyEventKeys.capture(capture.paymentIntentId);
  if (await eventPosted(tx, eventKey)) return;
  const booking = { bookingId, lodgeId };
  // Both legs name the intent: the capture cap reads it off whichever line a refund is funded from.
  const evidence = { stripePaymentIntentId: capture.paymentIntentId, groupBookingId: capture.groupBookingId, settledNothing: true };
  const leg = { type: "amount" as const, amountCents: capture.amountCents, booking, evidence };
  await postMemberMoneyEvent(tx, capture.capturedAt ? receiptFactContext(context, capture.capturedAt) : context, {
    kind: "RECEIPT", eventKey, origin: CAPTURE_KIND_RECEIPTS.CARD_CAPTURE.origin,
    source: { kind: "PROVIDER_FACT", id: capture.paymentIntentId, version: eventKey }, reason: "Group card payment that settled nothing",
    legs: [{ ...leg, account: CAPTURE_KIND_RECEIPTS.CARD_CAPTURE.cash, side: "DEBIT" }, { ...leg, account: "MEMBER_RECEIVABLE", side: "CREDIT", debtor: owner }] });
}

/** The open reservation of a superseded payment's refund: asked of Stripe, and no answer recorded yet. */
export async function openSupersededGroupRefund(db: Pick<Db, "memberMoneyRefundReservation">, input: { paymentIntentId: string; senderKeyPrefix: string }): Promise<{ stripeKey: string } | null> {
  const open = await db.memberMoneyRefundReservation.findMany({ where: { stripePaymentIntentId: input.paymentIntentId, ...OPEN_RESERVATION_WHERE },
    select: { attemptKey: true }, orderBy: { attemptKey: "asc" } });
  const stripeKey = open.map((row) => stripeKeyOfReservation(row.attemptKey)).find((key) => isStripeKeyOfSenderPrefix(key, input.senderKeyPrefix));
  return stripeKey ? { stripeKey } : null;
}

export interface SupersededGroupRefundFact {
  stripeRefundId: string;
  paymentIntentId: string;
  amountCents: number;
  status: string;
  /** When Stripe made it, or failed it. */
  at: Date;
}

const refundRow = (fact: SupersededGroupRefundFact): RefundRow => ({ stripeRefundId: fact.stripeRefundId, stripePaymentIntentId: fact.paymentIntentId,
  amountCents: fact.amountCents, status: fact.status, stripeCreatedAt: fact.at, createdAt: fact.at, updatedAt: fact.at });

/**
 * Stripe's answer to the refund: R12 once for one that counts, and for one refused outright its reservation released,
 * so the next delivery's own key reserves the debt afresh. Only a payment whose R06 is in the journal. Payment row only.
 */
export async function postSupersededGroupRefund(tx: Db, context: BookingJournalContext, input: { bookingId: string; refund: SupersededGroupRefundFact; attemptKey: string }): Promise<void> {
  if (isBookingJournalInactive(context)) return;
  if (!(await eventPosted(tx, memberMoneyEventKeys.capture(input.refund.paymentIntentId)))) return;
  await lockMemberMoneyPayment(tx, input.bookingId);
  const row = refundRow(input.refund);
  const at = receiptFactContext(context, input.refund.at);
  if (isRecordedRefundStatus(row.status)) {
    if (await journalOf(tx, memberMoneyEventKeys.refund(row.stripeRefundId))) return;
    const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: input.bookingId }, select: { lodgeId: true } });
    await postRefundCash(tx, at, { bookingId: input.bookingId, lodgeId }, row, input.attemptKey);
    return;
  }
  const reservation = await answeringReservation(tx, input.bookingId, row, input.attemptKey);
  if (!reservation) return;
  await releaseMemberMoneyRefundReservation(tx, at, { bookingId: input.bookingId, reservationId: reservation.id, reason: "REFUSED",
    source: { kind: "REFUND", id: row.stripeRefundId, version: `refused:${reservation.attemptKey}` } });
}

/** R13: Stripe failed a superseded payment's refund it had made. Answers whether the journal held its R12. */
export async function reverseSupersededGroupRefund(tx: Db, context: BookingJournalContext, input: { stripeRefundId: string; failedAt: Date }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const line = await tx.memberMoneyLine.findFirst({ where: { account: "STRIPE_CLEARING", journal: { event: { eventKey: memberMoneyEventKeys.refund(input.stripeRefundId) } } },
    select: { bookingId: true } });
  if (!line?.bookingId) return false;
  await lockMemberMoneyPayment(tx, line.bookingId);
  const r12 = (await journalOf(tx, memberMoneyEventKeys.refund(input.stripeRefundId)))!;
  await reverseFailedRefund(tx, receiptFactContext(context, input.failedAt), input.stripeRefundId, r12);
  return true;
}

/**
 * THE PAYMENT SETTLED ITS GROUP AFTER ALL. A delivery recorded it as owed back and stopped before Stripe refunded it,
 * and the group's own receipt is about to count the same money, so what that delivery posted comes off first: its open
 * reservation, its R05 and its R06. A refund that has answered it did go back, so nothing is taken off and the group
 * census names the payment (`GROUP_CAPTURE_SETTLED_AND_REFUNDED`). Inside the settle's transaction, holding `lock(1)`.
 */
export async function unwindSupersededGroupCapture(tx: Db, context: MemberMoneyPostingContext, input: { bookingId: string; paymentIntentId: string }): Promise<void> {
  const eventKey = memberMoneyEventKeys.capture(input.paymentIntentId);
  const posted = await journalOf(tx, eventKey);
  if (!posted || posted.reversedBy) return;
  const booking = await lockedRefundBooking(tx, input.bookingId);
  await lockMemberMoneyPayment(tx, input.bookingId);
  const { live } = await refundObligationChain(tx, "capture-return", input.paymentIntentId);
  const reason = "The group card payment settled its group: nothing is owed back";
  if (live) {
    const state = await readMemberMoneyApplicationState(tx, input.bookingId);
    if ((memberMoneyApplicationTotals(state).families.get(live)?.paid ?? 0) !== 0) {
      logger.error({ bookingId: input.bookingId, paymentIntentId: input.paymentIntentId },
        "A group card payment settled its group after its refund was recorded; both stand in the journal and the group census names it (#4518)");
      return;
    }
    const owed = new Set(refundFamily(state, live).members.map((o) => o.id));
    for (const reservation of state.reservations.filter((r) => owed.has(r.obligationId))) {
      await releaseMemberMoneyRefundReservation(tx, context, { bookingId: input.bookingId, reservationId: reservation.id, reason: "SUPERSEDED_KEY",
        source: { kind: "PROVIDER_FACT", id: input.paymentIntentId, version: `settled:${reservation.attemptKey}` } });
    }
    await reverseRefundObligation(tx, context, { booking, live, origin: "APP", actorMemberId: null, reason });
  }
  // The receipt's own credit first, then its mirror's, each carried to a merged owner as any reversed receipt's is.
  await moveMergedDebtorResidue(tx, context, booking, booking.owner, eventKey);
  const reversal = memberMoneyEventKeys.reversal(posted.id);
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: posted.id, origin: "APP",
    source: { kind: "PROVIDER_FACT", id: input.paymentIntentId, version: reversal }, reason });
  await moveMergedDebtorResidue(tx, context, booking, booking.owner, reversal);
}
