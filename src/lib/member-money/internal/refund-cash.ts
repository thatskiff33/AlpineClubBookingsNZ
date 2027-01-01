import type { Prisma } from "@prisma/client";
import { CARD_REFUND_OPERATION_ORDER_BY } from "../../card-refund-tie-order";
import logger from "../../logger";
import { CARD_REFUND_OPERATION_WHERE } from "../../open-card-refund-owed";
import { ORGANISER_CHILD_REFUND_ROW_WHERE } from "../../organiser-child-refund-row";
import { isRecordedRefundStatus } from "../../payment-transaction-status";
import { CAPTURE_EVIDENCE_KEYS, evidenceString, lockMemberMoneyPayment, readMemberMoneyApplicationState } from "./application-read";
import { refundFamilyKey } from "./application-state";
import { eventPosted } from "./booking-journal-read";
import { lineDebtor, receiptFactContext } from "./booking-receipts";
import { isBookingJournalInactive, type BookingJournalContext } from "./journal-activity";
import { memberMoneyApplicationKeys, memberMoneyEventKeys } from "./keys";
import { MemberMoneyPlanError, type MemberMoneyPostingContext, type MemberMoneySource } from "./plan";
import { postMemberMoneyEvent, releaseMemberMoneyRefundReservation, reverseMemberMoneyJournal } from "./post";
import { refundAnswerChain, refundFamilyTip, stripeKeyOfReservation, type RefundBooking } from "./refund-family";
import { refundDoorOfObligationKey, resolveCardRefundSliceObligations } from "./refund-obligation-map";
import { refundDebtor } from "./refund-obligations";
import { claimCardRefundSlice, recoveryRowSlices, reserveCardRefundSlice, sliceOfUndoneDashboardAnswers, type CardRefundSliceReservation } from "./refund-reservations";

/**
 * R12 AND R13 IN THE ONE CASH WRITER (#4516, Ledger M4c; design R12/R13). `recordStripeRefundsAgainstTransaction`
 * (and, for an organiser-settled child's refund, its recorder in `organiser-child-refund-executor.ts`, M6b) calls this after its payment aggregate, under the Payment row it took first, in its own transaction, for every
 * card refund row of the payment, so a run that missed one (an old colour, an inactive journal) is caught up by the
 * next run on that payment.
 *
 * - **R12** posts once, when a refund counts (`isRecordedRefundStatus`), keyed by Stripe's refund id
 *   (`refund:<id>`), never by amount or time. It is APPLIED only through the open reservation its own attempt key
 *   names (the sender's key, or the `refundSliceKey` evidence Stripe returns with the refund): Dr RP on the
 *   family's live tip, Cr Stripe clearing, consuming that reservation. Otherwise it posts UNAPPLIED: Dr AR,
 *   Cr Stripe clearing. Never guessed onto a debt.
 * - **An answer** (`refund-answer:<id>`): a key that arrives after an unapplied R12 reclassifies its Dr AR to RP
 *   through that key's reservation, while the refund still counts. No cash moves again.
 * - **A late refund of ours** (#5535): Stripe's reply was lost, a dashboard refund was answered to the slice, and that
 *   answer has since been undone or has failed. No reservation is left for the refund to consume, so its key's next
 *   generation is reserved and answered here (`applyLateRefund`), only when nothing but those answers used the key.
 * - **A dashboard refund** (#5535, `INV-PAY-176`): Stripe made it under no key of ours, so its R12 posts unapplied and
 *   its answer follows `CardRefundDashboardAnswer`, the one record of what it paid (`applyDashboardAnswer`). The
 *   automatic answer, an officer's and an Undo each run this writer in their own transaction; every later run of it on
 *   the payment catches up one that missed.
 * - **What the journal's rules refuse** (#5535): a refund's cash (R12, R13) must post with the record of it, so its
 *   refusal is the caller's. An answer, or taking back one no longer given, is caught up by any later run, so its
 *   refusal never stops a refund being recorded (`catchUp`); the census lists what it left.
 * - **R13**: a refund that counted and then failed or was cancelled reverses, once, its answer, its R12 and the
 *   funding of the reservation it answered, in that order, so the debt is owed again and its receipt is free to
 *   fund the re-send. A release before #5535 reversed only a refund's first answer; a later run here reverses one
 *   it left standing. A failed refund whose key's reservation is still open releases it (REFUSED) with its
 *   funding, when its failure is first seen: an R12 that posted unapplied and was never answered, at its R13
 *   (review L3); a refund that never counted, in the delivery that first records it. Never on a later run or a
 *   redelivery: by then the key may be reserved afresh for a re-send (`reservationGenerationKey`) that is not its.
 */

type Db = Prisma.TransactionClient;
export type RefundRow = { stripeRefundId: string; stripePaymentIntentId: string | null; amountCents: number; status: string; stripeCreatedAt: Date | null; createdAt: Date; updatedAt: Date };

/**
 * THE CARD REFUND ROWS THE JOURNAL FOLLOWS (`INV-SSOT`), for the writer below and the census: a refund of one of the
 * payment's own charges, and (M6b, #4518) an organiser-settled child's, made out of its group's combined card payment
 * and so on no charge of the child's own.
 */
export function journalCardRefundRowsWhere(paymentId: string) {
  return { paymentId, OR: [{ paymentTransactionId: { not: null } }, ORGANISER_CHILD_REFUND_ROW_WHERE] } satisfies Prisma.PaymentRefundWhereInput;
}

/** How the release of a refund Stripe refused outright names itself, on the refund as its source (`INV-SSOT`): written by it, read by its prefix. */
export const REFUSED_RELEASE_VERSION_PREFIX = "refused:";
export const refusedReleaseVersion = (attemptKey: string) => `${REFUSED_RELEASE_VERSION_PREFIX}${attemptKey}`;

type PostedJournal = NonNullable<Awaited<ReturnType<typeof journalOf>>>;

export async function journalOf(tx: Pick<Db, "memberMoneyEvent">, eventKey: string) {
  const event = await tx.memberMoneyEvent.findUnique({ where: { eventKey }, select: { journal: { select: { id: true, reversedBy: { select: { id: true } },
    applications: { select: { id: true } }, lines: { where: { account: "MEMBER_RECEIVABLE" }, select: { debtorKind: true, memberId: true, organisationId: true, evidence: true } } } } } });
  return event?.journal ?? null;
}

/**
 * The open reservation an attempt key names, if it can answer this refund: same capture, and the cents it pays there (its own, but
 * for a hand-made refund an officer's answer split over several slices, `INV-PAY-190`). A key names
 * its Stripe key's open generation, whichever it is (`reservationGenerationKey`): a key has at most one open.
 */
export async function answeringReservation(tx: Db, bookingId: string, row: RefundRow, attemptKey: string | undefined, amountCents = row.amountCents) {
  if (!attemptKey) return null;
  const state = await readMemberMoneyApplicationState(tx, bookingId);
  const stripeKey = stripeKeyOfReservation(attemptKey);
  const reservation = state.reservations.find((r) => stripeKeyOfReservation(r.attemptKey) === stripeKey);
  if (!reservation) return null;
  if (reservation.capture !== row.stripePaymentIntentId || reservation.amountCents !== amountCents) {
    logger.error({ bookingId, stripeRefundId: row.stripeRefundId, attemptKey }, "A card refund names a reservation it cannot answer (capture or cents differ); it posts unapplied (#4516)");
    return null;
  }
  return { ...reservation, rootKey: refundFamilyKey(state.obligations.find((o) => o.id === reservation.obligationId)!.key) };
}

async function reverse(tx: Db, context: MemberMoneyPostingContext, journalId: string, refundId: string, reason: string,
  by: { origin: "STRIPE" | "OFFICER"; actorMemberId?: string | null } = { origin: "STRIPE" }) {
  await reverseMemberMoneyJournal(tx, context, { reversesJournalId: journalId, ...by,
    source: { kind: "REFUND", id: refundId, version: memberMoneyEventKeys.reversal(journalId) }, reason });
}

type CatchUp = (stripeRefundId: string, post: () => Promise<number>) => Promise<number>;

/**
 * THE ONE CATCH-UP STEP (#5535): post all of it or none. What the journal's rules refuse (`MemberMoneyPlanError`: a broken
 * cap, a slice another refund pays) takes back what this step posted and goes no further, so one answer that cannot be
 * posted never stops the payment's other refunds being recorded; any other fault is the caller's. A refusal is an
 * error in a run that first recorded or answered the refund or undid an answer, and for an answer tried after this run's
 * reversals posted one; otherwise it is a warning, because a cap that never clears is refused on every run.
 */
function catchUpStep(tx: Db, bookingId: string, isNew: (stripeRefundId: string) => boolean): CatchUp {
  return async (stripeRefundId, post) => {
    let posted = 0;
    await tx.$executeRaw`SAVEPOINT member_money_catch_up`;
    try {
      posted = await post();
      // Nothing answered: what the step reserved on the way is not left behind.
      if (posted === 0) await tx.$executeRaw`ROLLBACK TO SAVEPOINT member_money_catch_up`;
    } catch (error) {
      if (!(error instanceof MemberMoneyPlanError)) throw error;
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT member_money_catch_up`;
      logger[isNew(stripeRefundId) ? "error" : "warn"]({ err: error, bookingId, stripeRefundId },
        "The journal refused to bring a card refund's answer up to date; the refund is recorded and the refund census lists it (#5535)");
    }
    await tx.$executeRaw`RELEASE SAVEPOINT member_money_catch_up`;
    return posted;
  };
}

/** Post every R12, answer and R13 the payment's card refund rows call for; returns the batches posted. */
export async function postCardRefundCash(tx: Db, context: BookingJournalContext, input: {
  paymentId: string;
  /** Stripe refund id to the attempt key it answers: the sender's own key, or the refund's `refundSliceKey`. */
  attemptKeys: ReadonlyMap<string, string>;
  /** The refunds whose card refund row this delivery first recorded: a never-counted one releases only then. */
  firstRecorded?: ReadonlySet<string>;
  /** #5535: the dashboard refunds whose answers this caller has just written, so a refusal of one is news. */
  justAnswered?: ReadonlySet<string>;
  /** #5535: the answer an officer is undoing now, so the reversal it posts, and no other, names them. */
  undone?: { stripeRefundId: string; memberId: string };
  /** #4521 (M9), history alone: the day each refund was answered to its debt, or its answer undone. A live caller's answer is made now, its context's day. */
  answeredOn?: ReadonlyMap<string, Date>;
}): Promise<number> {
  if (isBookingJournalInactive(context)) return 0;
  const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { bookingId: true, booking: { select: { lodgeId: true } } } });
  if (!payment || !(await eventPosted(tx, memberMoneyEventKeys.bookingCharge(payment.bookingId)))) return 0;
  const booking: RefundBooking = { bookingId: payment.bookingId, lodgeId: payment.booking.lodgeId };
  await lockMemberMoneyPayment(tx, booking.bookingId);
  const rows: RefundRow[] = await tx.paymentRefund.findMany({ where: journalCardRefundRowsWhere(input.paymentId),
    orderBy: { stripeRefundId: "asc" },
    select: { stripeRefundId: true, stripePaymentIntentId: true, amountCents: true, status: true, stripeCreatedAt: true, createdAt: true, updatedAt: true } });
  const dashboard = await dashboardAnswers(tx, input.paymentId);
  const answering = (stripeRefundId: string) => {
    const on = input.answeredOn?.get(stripeRefundId);
    return on ? receiptFactContext(context, on) : context;
  };
  let reversed = 0; // by this run, so what a later step is refused is news
  const catchUp = catchUpStep(tx, booking.bookingId, (id) => reversed > 0 || input.undone !== undefined || input.firstRecorded?.has(id) === true || input.justAnswered?.has(id) === true);
  let posted = 0;
  // What no longer stands goes first, a failed refund's and an answer no longer given: the slice either paid may be the one another refund's answer now pays.
  for (const row of rows) {
    const answers = dashboard.get(row.stripeRefundId);
    if (isRecordedRefundStatus(row.status)) {
      if (answers) posted += await catchUp(row.stripeRefundId, () => reverseUngivenAnswer(tx, answering(row.stripeRefundId), input.paymentId, row, answers.live, input.undone));
      continue;
    }
    const r12 = await journalOf(tx, memberMoneyEventKeys.refund(row.stripeRefundId));
    const failed = receiptFactContext(context, row.updatedAt);
    const firstSeen = r12 ? !r12.reversedBy : input.firstRecorded?.has(row.stripeRefundId) === true;
    if (r12) posted += await reverseFailedRefund(tx, failed, row.stripeRefundId, r12);
    // An answered reservation was consumed, so only one this refund never answered is still open here.
    const reservation = firstSeen ? await answeringReservation(tx, booking.bookingId, row, input.attemptKeys.get(row.stripeRefundId)) : null;
    if (reservation) {
      await releaseMemberMoneyRefundReservation(tx, failed, { bookingId: booking.bookingId, reservationId: reservation.id, reason: "REFUSED",
        source: { kind: "REFUND", id: row.stripeRefundId, version: refusedReleaseVersion(reservation.attemptKey) } });
      posted++;
    }
  }
  reversed = posted;
  for (const row of rows) {
    if (!isRecordedRefundStatus(row.status)) continue;
    const attemptKey = input.attemptKeys.get(row.stripeRefundId);
    const r12Key = memberMoneyEventKeys.refund(row.stripeRefundId);
    const r12 = await journalOf(tx, r12Key);
    const answers = dashboard.get(row.stripeRefundId);
    if (answers) {
      if (!r12) posted += await postRefundCash(tx, receiptFactContext(context, row.stripeCreatedAt ?? row.createdAt), booking, row, undefined);
      posted += await catchUp(row.stripeRefundId, () => applyDashboardAnswer(tx, answering(row.stripeRefundId), booking, input.paymentId, row, answers.live));
      continue;
    }
    if (!r12) posted += await postRefundCash(tx, receiptFactContext(context, row.stripeCreatedAt ?? row.createdAt), booking, row, attemptKey);
    else if (!r12.reversedBy && r12.applications.length === 0 && attemptKey) posted += await catchUp(row.stripeRefundId, () => postRefundAnswer(tx, answering(row.stripeRefundId), booking, row, [{ attemptKey, amountCents: row.amountCents }], r12));
  }
  // Last, so a dashboard refund the record says pays the slice has it first. Only its answers are ever undone (`dashboard`).
  if (dashboard.size === 0) return posted;
  for (const row of rows) {
    if (!isRecordedRefundStatus(row.status) || dashboard.has(row.stripeRefundId)) continue;
    posted += await catchUp(row.stripeRefundId, () => applyLateRefund(tx, answering(row.stripeRefundId), booking, input.paymentId, row, input.attemptKeys.get(row.stripeRefundId)));
  }
  return posted;
}

/** R12: applied through its reservation, or unapplied. */
export async function postRefundCash(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, row: RefundRow, attemptKey: string | undefined): Promise<number> {
  const eventKey = memberMoneyEventKeys.refund(row.stripeRefundId);
  const source: MemberMoneySource = { kind: "REFUND", id: row.stripeRefundId, version: eventKey };
  const evidence = { stripeRefundId: row.stripeRefundId, [CAPTURE_EVIDENCE_KEYS.refund]: row.stripePaymentIntentId, attemptKey: attemptKey ?? null };
  const clearing = { type: "amount" as const, account: "STRIPE_CLEARING" as const, side: "CREDIT" as const, amountCents: row.amountCents, booking, evidence };
  const reservation = await answeringReservation(tx, booking.bookingId, row, attemptKey);
  const owner = await refundDebtor(tx, booking.bookingId, "plain");
  if (!reservation) {
    await postMemberMoneyEvent(tx, context, { kind: "REFUND", eventKey, origin: "STRIPE", source, reason: "Card refund, not yet answered to a debt",
      legs: [{ type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: row.amountCents, debtor: owner, booking, evidence }, clearing] });
    return 1;
  }
  const tip = (await refundFamilyTip(tx, context, booking, reservation.rootKey, owner))!;
  await postMemberMoneyEvent(tx, context, { kind: "REFUND", eventKey, origin: "STRIPE", source, reason: "Card refund paying its reserved debt",
    legs: [{ type: "amount", account: "REFUND_PAYABLE", side: "DEBIT", amountCents: row.amountCents, debtor: lineDebtor(tip), booking, obligationKey: tip.key, evidence }, clearing],
    applications: [{ key: memberMoneyApplicationKeys.application(eventKey, row.stripeRefundId, tip.key), source: { leg: 0 }, obligationKey: tip.key,
      amountCents: row.amountCents, reservationAttemptKey: reservation.attemptKey }] });
  return 1;
}

/**
 * An answer arriving after an unapplied R12: Dr RP, Cr AR, consuming the key's reservation. A hand-made refund that paid several
 * slices, or part of one (`INV-PAY-190`), answers them all in one journal, a debit and an application each: what it paid no slice
 * with stays unapplied.
 */
async function postRefundAnswer(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, row: RefundRow, paid: readonly { attemptKey: string; amountCents: number }[],
  r12: PostedJournal, by: { origin: "APP" | "OFFICER"; actorMemberId?: string | null } = { origin: "APP" }): Promise<number> {
  const { live, next: eventKey } = await refundAnswerChain(tx, row.stripeRefundId);
  if (live) return 0;
  const owner = await refundDebtor(tx, booking.bookingId, "plain");
  const answered = [];
  for (const { attemptKey, amountCents } of paid) {
    const reservation = await answeringReservation(tx, booking.bookingId, row, attemptKey, amountCents);
    if (!reservation) return 0;
    const tip = (await refundFamilyTip(tx, context, booking, reservation.rootKey, owner))!;
    answered.push({ attemptKey: reservation.attemptKey, tip, amountCents, evidence: { stripeRefundId: row.stripeRefundId, attemptKey } });
  }
  const [first] = answered;
  if (!first) return 0;
  await postMemberMoneyEvent(tx, context, { kind: "TRANSFER", eventKey, ...by, source: { kind: "REFUND", id: row.stripeRefundId, version: eventKey },
    reason: "Answer a card refund to the debt its key reserved",
    legs: [
      ...answered.map(({ tip, amountCents, evidence }) => ({ type: "amount" as const, account: "REFUND_PAYABLE" as const, side: "DEBIT" as const, amountCents, debtor: lineDebtor(tip), booking, obligationKey: tip.key, evidence })),
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: answered.reduce((sum, { amountCents }) => sum + amountCents, 0), debtor: lineDebtor(r12.lines[0]!), booking, evidence: first.evidence },
    ],
    applications: answered.map(({ tip, amountCents, attemptKey }, leg) => ({
      key: memberMoneyApplicationKeys.application(eventKey, leg === 0 ? row.stripeRefundId : `${row.stripeRefundId}:${leg}`, tip.key), source: { leg }, obligationKey: tip.key,
      amountCents, reservationAttemptKey: attemptKey })) });
  return 1;
}

/**
 * The reservations a posted pay (an applied R12, or an answer) consumed: by its own applications, not its refund id, which
 * an answer undone and given again has consumed two for (#5535). One, but for an answer split over several slices.
 */
async function consumedReservations(tx: Db, pay: Pick<PostedJournal, "applications">) {
  const releases = await tx.memberMoneyRefundReservationRelease.findMany({ where: { applicationId: { in: pay.applications.map((a) => a.id) }, reason: "ANSWERED" },
    select: { reservation: { select: { attemptKey: true, fundingJournalId: true, fundingJournal: { select: { reversedBy: { select: { id: true } } } } } } } });
  return releases.map((release) => release.reservation);
}

/**
 * R13: the answer, the cash and the answered reservation's funding, each reversed once. With the cash already reversed,
 * only an answer still standing, which a release before #5535 left behind.
 */
export async function reverseFailedRefund(tx: Db, context: MemberMoneyPostingContext, refundId: string, r12: PostedJournal): Promise<number> {
  let posted = 0;
  const { live } = await refundAnswerChain(tx, refundId);
  const answer = live ? (await journalOf(tx, live))! : null;
  if (r12.reversedBy && !answer) return 0;
  if (answer) {
    await reverse(tx, context, answer.id, refundId, "Card refund failed later: its answer reversed");
    posted++;
  }
  if (!r12.reversedBy) {
    await reverse(tx, context, r12.id, refundId, "Card refund failed later");
    posted++;
  }
  for (const answered of await consumedReservations(tx, answer ?? r12)) {
    if (answered.fundingJournal.reversedBy) continue;
    await reverse(tx, context, answered.fundingJournalId, refundId, "Card refund failed later: the receipt it drew on is free again");
    posted++;
  }
  return posted;
}

const DASHBOARD_ANSWER_SELECT = { stripeRefundId: true, undoneAt: true, source: true, answeredByMemberId: true,
  operation: { select: { id: true, type: true, idempotencyKey: true, bookingId: true, paymentIntentId: true, amountCents: true, stripeKeyPrefix: true, allocationPlan: true } },
} as const satisfies Prisma.CardRefundDashboardAnswerSelect;
type DashboardAnswer = Prisma.CardRefundDashboardAnswerGetPayload<{ select: typeof DASHBOARD_ANSWER_SELECT }>;

/** Each refund of the payment ever answered as a dashboard one, with its live answer: none once undone. An open question is no answer. */
export async function dashboardAnswers(tx: Db, paymentId: string): Promise<Map<string, { live: DashboardAnswer | null }>> {
  const answers = new Map<string, { live: DashboardAnswer | null }>();
  for (const answer of await tx.cardRefundDashboardAnswer.findMany({ where: { paymentId, answered: true }, select: DASHBOARD_ANSWER_SELECT })) {
    answers.set(answer.stripeRefundId, { live: answer.undoneAt === null ? answer : answers.get(answer.stripeRefundId)?.live ?? null });
  }
  return answers;
}

/**
 * The slices a dashboard refund's answer marks paid by it, as their senders would claim them: the one it paid whole, or, where an
 * officer's answer let it pay several, or part of one (`INV-PAY-190`), each of them on any of the payment's rows. None when no slice
 * is marked, or a debt it paid is not posted.
 */
async function markedSlices(tx: Db, paymentId: string, refund: Pick<RefundRow, "stripeRefundId" | "amountCents">, operation: NonNullable<DashboardAnswer["operation"]>): Promise<CardRefundSliceReservation[]> {
  const markedOn = (row: typeof operation) => {
    const { senderKeyPrefix, slices } = recoveryRowSlices(row);
    return slices.flatMap((each, sliceIndex) => (each.slice.madeRefundId === refund.stripeRefundId ? [{ ...each, sliceIndex }] : [])).map(({ slice, attemptKey, sliceIndex }) => ({ row, slice, sliceIndex, attemptKey, senderKeyPrefix, planAttemptKeys: slices.map((each) => each.attemptKey),
      cutFromAttemptKeys: slice.cutFrom?.map(({ stripeKey }) => stripeKey) }));
  };
  const [named] = markedOn(operation);
  const rows = named?.slice.amountCents === refund.amountCents ? [] : await tx.paymentRecoveryOperation.findMany({ where: { paymentId, ...CARD_REFUND_OPERATION_WHERE }, select: DASHBOARD_ANSWER_SELECT.operation.select, orderBy: CARD_REFUND_OPERATION_ORDER_BY });
  const claims: CardRefundSliceReservation[] = [];
  for (const { row, slice, sliceIndex, ...claim } of rows.length === 0 ? (named ? [named] : []) : rows.flatMap(markedOn)) {
    // A row left owing after a refund of several debts failed can owe them all, a slice each (ALP-1262).
    const obligation = (await resolveCardRefundSliceObligations(tx, { ...row, paymentId }))[sliceIndex];
    if (!obligation) return [];
    claims.push({ paymentId, obligation, ...claim, paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents });
  }
  return claims;
}

/**
 * THE JOURNAL FOLLOWS A DASHBOARD REFUND'S ANSWER (#5535, `INV-PAY-176`), the one rule for the automatic answer, an
 * officer's, an Undo and any run that catches one up. Only the answer moves: the R12 stands, unapplied, throughout.
 *
 * - No live answer, or one saying it paid none of the debts: a posted answer is reversed, once, with the funding of the
 *   reservation it consumed, so the debt is owed again and its receipt can fund a send (`reverseUngivenAnswer`).
 * - A live answer naming a debt: the slice its row marks (`madeRefundId`, never one found by amount or time) is reserved
 *   under that slice's own Stripe key exactly as its sender reserves it, and the answer consumes that reservation
 *   (`applyDashboardAnswer`). Where an officer's answer let the refund pay several slices, or part of one, that is so of
 *   each, for the cents marked on it (`INV-PAY-190`).
 *
 * What the reservation step would refuse a sender (a broken cap) refuses the journal's answer only (`catchUp`): the
 * officer's record stands, and the census goes on listing the refund. So does a debt that is not in the journal, or a
 * slice no longer marked. Nothing here asks Stripe for anything.
 */
async function reverseUngivenAnswer(tx: Db, context: MemberMoneyPostingContext, paymentId: string, refund: RefundRow, answer: DashboardAnswer | null,
  undone: { stripeRefundId: string; memberId: string } | undefined): Promise<number> {
  const refundId = refund.stripeRefundId;
  const { live } = await refundAnswerChain(tx, refundId);
  if (!live) return 0;
  const standing = (await journalOf(tx, live))!;
  const consumed = await consumedReservations(tx, standing);
  if (await payIsStillGiven(tx, paymentId, refund, answer, consumed)) return 0;
  // Only the Undo being made now has a name. One caught up later has none, not that of whoever answered since: the audit log has who made it.
  const by = { origin: "OFFICER" as const, actorMemberId: undone?.stripeRefundId === refundId ? undone.memberId : null };
  await reverse(tx, context, standing.id, refundId, "Dashboard refund's answer undone", by);
  let posted = 1;
  for (const { fundingJournal, fundingJournalId } of consumed) {
    if (fundingJournal.reversedBy) continue;
    await reverse(tx, context, fundingJournalId, refundId, "Dashboard refund's answer undone: the receipt it drew on is free again", by);
    posted++;
  }
  return posted;
}

/** A posted pay agrees with the record while a live answer names a debt, unless that answer's slices are others than those it paid. */
async function payIsStillGiven(tx: Db, paymentId: string, refund: Pick<RefundRow, "stripeRefundId" | "amountCents">, answer: DashboardAnswer | null, consumed: Awaited<ReturnType<typeof consumedReservations>>): Promise<boolean> {
  if (!answer?.operation) return false;
  const slices = await markedSlices(tx, paymentId, refund, answer.operation);
  if (slices.length === 0 || consumed.length === 0) return true;
  const paid = new Set<string>(consumed.map((reservation) => stripeKeyOfReservation(reservation.attemptKey)));
  return paid.size === slices.length && slices.every((slice) => paid.has(slice.attemptKey));
}

/** The census's reading of the same rule (`DASHBOARD_ANSWER_DISAGREES`): whether the pay a dashboard refund has standing is one its record still gives. */
export async function dashboardPayAgrees(tx: Db, paymentId: string, refund: Pick<RefundRow, "stripeRefundId" | "amountCents">, answer: DashboardAnswer | null, pay: Pick<PostedJournal, "applications">): Promise<boolean> {
  return payIsStillGiven(tx, paymentId, refund, answer, await consumedReservations(tx, pay));
}

/** The other half: a live answer naming a debt posts, once, against the R12 (`reverseUngivenAnswer` has the rule). */
async function applyDashboardAnswer(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, paymentId: string, row: RefundRow,
  answer: DashboardAnswer | null): Promise<number> {
  if (!answer?.operation) return 0;
  const r12 = await journalOf(tx, memberMoneyEventKeys.refund(row.stripeRefundId));
  if (!r12 || r12.reversedBy || r12.applications.length > 0 || (await refundAnswerChain(tx, row.stripeRefundId)).live) return 0;
  const slices = await markedSlices(tx, paymentId, row, answer.operation);
  const by = answer.source === "officer" ? { origin: "OFFICER" as const, actorMemberId: answer.answeredByMemberId } : { origin: "APP" as const };
  // The record itself says this refund pays each slice, so not `reserveCardRefundSlice`'s step 0.
  for (const slice of slices) await claimCardRefundSlice(tx, context, slice);
  return postRefundAnswer(tx, context, booking, row, slices, r12, by);
}

/**
 * A REFUND OF OURS THAT TURNED UP LATE (#5535, `INV-PAY-176`). The app reserved a slice and asked Stripe, whose reply was
 * lost; a dashboard refund was answered to that slice, consuming the reservation; that answer was then undone, or its
 * refund failed. The late refund really paid the slice, so the key's next generation is reserved and it answers that.
 *
 * Exact only: the key it was made under (this run's, or the one its R12 kept as evidence), every use of that key a
 * dashboard answer since reversed (`sliceOfUndoneDashboardAnswers`), and the same charge and cents. A refund from before
 * M4c, whose key reserved nothing, stays unapplied. Reserved as a sender would, step 0 included, but it supersedes no
 * other key's reservation: it is no plan being sent.
 */
async function applyLateRefund(tx: Db, context: MemberMoneyPostingContext, booking: RefundBooking, paymentId: string, row: RefundRow, sentKey: string | undefined): Promise<number> {
  const r12 = await journalOf(tx, memberMoneyEventKeys.refund(row.stripeRefundId));
  if (!r12 || r12.reversedBy || r12.applications.length > 0 || (await refundAnswerChain(tx, row.stripeRefundId)).live) return 0;
  const attemptKey = sentKey ?? attemptKeyOfEvidence(r12.lines[0]?.evidence);
  const slice = attemptKey ? await sliceOfUndoneDashboardAnswers(tx, attemptKey) : null;
  if (!attemptKey || !slice || slice.stripePaymentIntentId !== row.stripePaymentIntentId || slice.amountCents !== row.amountCents) return 0;
  const obligation = refundDoorOfObligationKey(slice.obligationKey);
  if (!obligation) return 0;
  await reserveCardRefundSlice(tx, context, { paymentId, obligation, attemptKey, senderKeyPrefix: null, paymentTransactionId: slice.paymentTransactionId,
    amountCents: slice.amountCents, planAttemptKeys: [attemptKey] });
  return postRefundAnswer(tx, context, booking, row, [{ attemptKey, amountCents: row.amountCents }], r12);
}

/** The attempt key an unapplied R12 kept as evidence (`postRefundCash`), or undefined when it had none. */
function attemptKeyOfEvidence(evidence: Prisma.JsonValue | undefined): string | undefined {
  return evidenceString(evidence, "attemptKey") ?? undefined;
}
