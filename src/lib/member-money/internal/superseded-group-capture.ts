import type { Prisma } from "@prisma/client";
import { CAPTURE_KIND_RECEIPTS } from "../../booking-ledger-capture-kinds";
import { assertGlobalLockHeld } from "../../global-lock-held";
import logger from "../../logger";
import { isStripeKeyOfSenderPrefix } from "../../payment-recovery-keys";
import { isRecordedRefundStatus } from "../../payment-transaction-status";
import { CAPTURE_EVIDENCE_KEYS, lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { memberMoneyApplicationTotals } from "./application-state";
import { eventPosted } from "./booking-journal-read";
import { moveMergedDebtorResidue, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyEventKeys } from "./keys";
import type { MemberMoneyPostingContext } from "./plan";
import { postMemberMoneyEvent, releaseMemberMoneyRefundReservation, reverseMemberMoneyJournal } from "./post";
import { answeringReservation, journalOf, postRefundCash, REFUSED_RELEASE_VERSION_PREFIX, refusedReleaseVersion, reverseFailedRefund, type RefundRow } from "./refund-cash";
import { refundFamily, refundObligationChain, stripeKeyOfReservation } from "./refund-family";
import { lockedRefundBooking, reverseRefundObligation } from "./refund-obligations";
import { claimCardRefundSlice, type CardRefundSliceReservation } from "./refund-reservations";
import { readSettlementGroupReceipts } from "./stripe-clearing-read";

/**
 * A GROUP CARD PAYMENT THAT SETTLED NOTHING (#4518, Ledger M6b; design R05/R06/R12 for a superseded intent). Stripe
 * took the organiser's money for a group that no longer wanted it, and the webhook refunds it in full. No
 * `PaymentTransaction` or `PaymentRefund` row holds either, so the journal keeps them on the organiser's own booking:
 *
 * - **R06** `capture:<intent>`: the cash Stripe holds, owed to nobody yet, sourced on the intent itself.
 * - **R05** `capture-return` and the reservation: posted by the one reservation step (`reserveCardRefundSlice`), which
 *   finds this receipt by its intent, under Stripe's own key for the refund.
 * - **R12** `refund:<refund>` once Stripe answers, or for a refund staff made by hand in Stripe, and **R13** when Stripe
 *   fails it later.
 *
 * A booking with no R01, or no payment, posts nothing, and its refund is sent as before M6b.
 */

type Db = Prisma.TransactionClient;

interface SupersededGroupCapture {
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
  const evidence = { [CAPTURE_EVIDENCE_KEYS.receipt]: capture.paymentIntentId, groupBookingId: capture.groupBookingId, settledNothing: true };
  const leg = { type: "amount" as const, amountCents: capture.amountCents, booking, evidence };
  await postMemberMoneyEvent(tx, capture.capturedAt ? receiptFactContext(context, capture.capturedAt) : context, {
    kind: "RECEIPT", eventKey, origin: CAPTURE_KIND_RECEIPTS.CARD_CAPTURE.origin,
    source: { kind: "PROVIDER_FACT", id: capture.paymentIntentId, version: eventKey }, reason: "Group card payment that settled nothing",
    legs: [{ ...leg, account: CAPTURE_KIND_RECEIPTS.CARD_CAPTURE.cash, side: "DEBIT" }, { ...leg, account: "MEMBER_RECEIVABLE", side: "CREDIT", debtor: owner }] });
}

/** Whether the journal still holds this payment as one that settled nothing: its R06 is posted and not reversed. */
export async function supersededGroupCaptureStands(tx: Pick<Db, "memberMoneyEvent">, paymentIntentId: string): Promise<boolean> {
  const posted = await journalOf(tx, memberMoneyEventKeys.capture(paymentIntentId));
  return posted !== null && !posted.reversedBy;
}

/** What the card payment took, off this settlement's receipt whose own cash leg names it; null when none does. */
export async function groupCardReceiptCents(tx: Pick<Db, "memberMoneyEvent">, settlementId: string, paymentIntentId: string): Promise<number | null> {
  const receipts = await readSettlementGroupReceipts(tx, settlementId);
  return receipts.find(({ payment }) => payment.kind === "CARD" && payment.intent === paymentIntentId)?.cashCents ?? null;
}

/**
 * Whether one of this group's posted receipts names the payment as one that paid it. It did even when the settlement has
 * moved on since: one refunded in full can be paid again by another card payment, each with its own receipt (ALP-1367),
 * and what went back out of a payment is recorded against that receipt, so nothing of it is owed back here.
 */
export async function groupReceiptNamesPayment(tx: Pick<Db, "groupBookingSettlement" | "memberMoneyEvent">, groupBookingId: string, paymentIntentId: string): Promise<boolean> {
  const settlement = await tx.groupBookingSettlement.findUnique({ where: { groupBookingId }, select: { id: true } });
  if (!settlement) return false;
  return (await groupCardReceiptCents(tx, settlement.id, paymentIntentId)) !== null;
}

/**
 * The key of a superseded payment's refund Stripe was asked for and the journal holds no standing answer to: `open`
 * while its reservation is, and otherwise released, as a settle in between releases it. Null when none was asked for, or
 * the refund that answered it stands.
 */
export async function unansweredSupersededGroupRefund(db: Pick<Db, "memberMoneyRefundReservation">, input: { paymentIntentId: string; senderKeyPrefix: string }): Promise<{ stripeKey: string; open: boolean } | null> {
  const asked = (await db.memberMoneyRefundReservation.findMany({ where: { stripePaymentIntentId: input.paymentIntentId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { attemptKey: true, release: { select: { reason: true, application: { select: { journal: { select: { reversedBy: { select: { id: true } } } } } } } } } }))
    .filter((row) => isStripeKeyOfSenderPrefix(stripeKeyOfReservation(row.attemptKey), input.senderKeyPrefix));
  if (asked.some(({ release }) => release?.reason === "ANSWERED" && !release.application?.journal.reversedBy)) return null;
  const last = asked.find((row) => !row.release) ?? asked[0];
  return last ? { stripeKey: stripeKeyOfReservation(last.attemptKey), open: !last.release } : null;
}

/** Whether the journal already recorded this refund as refused outright: it released the reservation, so there is no R12 to take back. */
export async function supersededGroupRefundRecordedRefused(db: Pick<Db, "memberMoneySourceLink">, stripeRefundId: string): Promise<boolean> {
  return (await db.memberMoneySourceLink.findFirst({ where: { sourceKind: "REFUND", sourceId: stripeRefundId, sourceVersion: { startsWith: REFUSED_RELEASE_VERSION_PREFIX } }, select: { id: true } })) !== null;
}

interface SupersededGroupRefundFact {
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
 * Answers whether the journal holds the refund's R12.
 */
export async function postSupersededGroupRefund(tx: Db, context: BookingJournalContext, input: { refund: SupersededGroupRefundFact; attemptKey: string }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  const bookingId = await supersededCaptureBooking(tx, input.refund.paymentIntentId);
  if (!bookingId) return false;
  await lockMemberMoneyPayment(tx, bookingId);
  const row = refundRow(input.refund);
  const at = receiptFactContext(context, input.refund.at);
  if (isRecordedRefundStatus(row.status)) {
    if (await journalOf(tx, memberMoneyEventKeys.refund(row.stripeRefundId))) return true;
    const { lodgeId } = await tx.booking.findUniqueOrThrow({ where: { id: bookingId }, select: { lodgeId: true } });
    await postRefundCash(tx, at, { bookingId, lodgeId }, row, input.attemptKey);
    return true;
  }
  const reservation = await answeringReservation(tx, bookingId, row, input.attemptKey);
  if (!reservation) return false;
  await releaseMemberMoneyRefundReservation(tx, at, { bookingId, reservationId: reservation.id, reason: "REFUSED",
    source: { kind: "REFUND", id: row.stripeRefundId, version: refusedReleaseVersion(reservation.attemptKey) } });
  return false;
}

/** The booking a superseded payment's own R06 holds its money on; null when the journal never recorded one. */
async function supersededCaptureBooking(tx: Db, paymentIntentId: string): Promise<string | null> {
  const line = await tx.memberMoneyLine.findFirst({ where: { account: "STRIPE_CLEARING", journal: { event: { eventKey: memberMoneyEventKeys.capture(paymentIntentId) } } },
    select: { bookingId: true } });
  return line?.bookingId ?? null;
}

/** The booking and payment that hold a superseded payment's money while the journal says it is owed back; null when it is not. */
export async function supersededGroupCaptureOwedBack(tx: Db, paymentIntentId: string): Promise<{ bookingId: string; paymentId: string } | null> {
  if (!(await refundObligationChain(tx, "capture-return", paymentIntentId)).live) return null;
  const bookingId = await supersededCaptureBooking(tx, paymentIntentId);
  const payment = bookingId ? await tx.payment.findUnique({ where: { bookingId }, select: { id: true } }) : null;
  return bookingId && payment ? { bookingId, paymentId: payment.id } : null;
}

/**
 * A REFUND STAFF MADE BY HAND in Stripe, of a superseded payment the app could not refund or whose refund Stripe later
 * failed. It pays the same debt, so it is reserved and answered at once, under a key naming the refund itself: Stripe
 * made it under none of ours. A request of the app's with no answer yet gives its reservation up, since Stripe refunds
 * no more than it took. Answers whether the journal holds the refund. The Payment row is taken here.
 */
export async function postHandMadeSupersededGroupRefund(tx: Db, context: BookingJournalContext, input: Pick<CardRefundSliceReservation, "paymentId" | "obligation" | "senderKeyPrefix">
  & { bookingId: string; refund: SupersededGroupRefundFact }): Promise<boolean> {
  const { bookingId, refund, ...debt } = input;
  if (isBookingJournalInactive(context)) return false;
  await lockMemberMoneyPayment(tx, bookingId);
  const refundKey = memberMoneyEventKeys.refund(refund.stripeRefundId);
  if (await eventPosted(tx, refundKey)) return true;
  const attemptKey = `dashboard_refund_${refund.stripeRefundId}`;
  await claimCardRefundSlice(tx, context, { ...debt, attemptKey, paymentTransactionId: null, heldByIntent: refund.paymentIntentId,
    amountCents: refund.amountCents, planAttemptKeys: [attemptKey] });
  return postSupersededGroupRefund(tx, context, { refund, attemptKey });
}

/** R13: Stripe failed a superseded payment's refund it had made. Answers whether the journal held its R12. */
export async function reverseSupersededGroupRefund(tx: Db, context: BookingJournalContext, input: { stripeRefundId: string; paymentIntentId: string; failedAt: Date }): Promise<boolean> {
  if (isBookingJournalInactive(context)) return false;
  // The payment's own booking only: once it settles its group, a joiner's refund comes out of the same payment, on the joiner's.
  const bookingId = await supersededCaptureBooking(tx, input.paymentIntentId);
  const cash = { account: "STRIPE_CLEARING" as const, bookingId, journal: { event: { eventKey: memberMoneyEventKeys.refund(input.stripeRefundId) } } };
  if (!bookingId || !(await tx.memberMoneyLine.findFirst({ where: cash, select: { id: true } }))) return false;
  await lockMemberMoneyPayment(tx, bookingId);
  const r12 = (await journalOf(tx, memberMoneyEventKeys.refund(input.stripeRefundId)))!;
  await reverseFailedRefund(tx, receiptFactContext(context, input.failedAt), input.stripeRefundId, r12);
  return true;
}

/**
 * THE PAYMENT SETTLED ITS GROUP AFTER ALL. A delivery recorded it as owed back and stopped before Stripe refunded it,
 * and the group's own receipt is about to count the same money, so what that delivery posted comes off first: its open
 * reservation, its R05 and its R06. A refund that has answered it, in whole or in part, did go back, so nothing is taken
 * off and the group census names what was refunded (`GROUP_CAPTURE_SETTLED_AND_REFUNDED`) and what is still counted
 * twice (`GROUP_CAPTURE_COUNTED_TWICE`). Inside the settle's transaction, holding `lock(1)`.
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
