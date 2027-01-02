import "server-only";

import {
  BookingEventType,
  PaymentRecoveryOperationStatus,
  PaymentStatus,
  type PaymentSource,
  type Prisma,
} from "@prisma/client";
import type Stripe from "stripe";

import { groupXeroQueuedMessage } from "@/components/admin/dead-card-refunds-xero-copy";
import { createAuditLog } from "@/lib/audit";
import { recordBookingEvent } from "@/lib/booking-events";
import { bookingOwner } from "@/lib/booking-owner";
import { formatBookingReference } from "@/lib/booking-reference";
import {
  groupCardRefundXeroQueued,
  planGroupCardRefundBankClose,
  recordGroupCardRefundBankClose,
  type GroupCardRefundCloseOperation,
  type GroupCardRefundXeroQueued,
} from "@/lib/card-refund-group-paid-another-way-xero";
import { GROUP_CARD_REFUND_STRIPE_UNREADABLE } from "@/lib/card-refund-group-copy";
import {
  classifyLegacyGroupIntentRefunds,
  classifyOrganiserChildIntentRefunds,
} from "@/lib/card-refund-group-intent";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_CLOSED,
  DeadCardRefundActionError,
} from "@/lib/card-refund-dead-row";
import { deadRowClaimWhere, lockDeadCardRefundRow, type DeadCardRefundRowRefusals } from "@/lib/card-refund-dead-row-lock";
import { PAID_ANOTHER_WAY_MARKER, postPaidAnotherWayLine } from "@/lib/card-refund-paid-another-way";
import {
  DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
  DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL,
  GROUP_CARD_REFUND_LEGACY_OTHER_LIVE,
  GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH,
  GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL,
  GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT,
} from "@/lib/card-refund-repair-copy";
import { paidAnotherWayXeroAuditFollowUp, paidAnotherWayXeroQueuedARow } from "@/lib/card-refund-paid-another-way-xero";
import type { PaidBackChoice } from "@/lib/card-refund-paid-back";
import { getClubFormat } from "@/lib/club-format-settings";
import type { ClubFormat } from "@/lib/club-format";
import type { ClubTimeZone } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import {
  applyLegacyGroupChildRefundMirror,
  recordLegacyGroupChildRefundRecovered,
} from "@/lib/group-cancel";
import { groupSettlementOfOrganiserWhere } from "@/lib/group-organiser-paid";
import { groupCancelInProgress } from "@/lib/group-cancel-in-progress";
import { applyGroupSettlementMirrorRefund, GROUP_CANCEL_IN_PROGRESS_MESSAGE } from "@/lib/group-settlement-mirror-hand-back";
import {
  deserializeRefundPlan,
  LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE,
  serializeDividedRefundPlan,
  legacyGroupSettlementRefundUnsentCents,
  legacyRefundPlanTotalCents,
} from "@/lib/group-settlement-refund-plan";
import { planLegacyGroupRefundSplit } from "@/lib/legacy-group-refund-split";
import logger from "@/lib/logger";
import { normaliseManualPaymentNote } from "@/lib/manual-subscription-payment";
import { isCapturedTransactionStatus, isRefusedRefundStatus } from "@/lib/payment-transaction-status";
import {
  findGroupCardPaymentOfChild,
  readGroupCardPaymentEvidence,
  settleGroupCardPaymentStatus,
  type GroupCardPaymentEvidence,
} from "@/lib/organiser-child-refund-source";
import {
  finishRecordedOrganiserChildRefund,
  recordOrganiserChildRefundInTransaction,
} from "@/lib/organiser-child-refund-executor";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { ManualBookingPaymentError } from "@/lib/manual-booking-payment-error";
import {
  groupSettlementIdForRefundRecoveryKey,
  isGroupSettlementRefundRecoveryKey,
  isOrganiserChildAppealRefundKey,
  isOrganiserChildRefundKey,
} from "@/lib/payment-recovery-keys";
import {
  postPaidAnotherWayClose,
  resolveBookingMoneyPostingContext,
  resolveCardRefundObligation,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { getPaymentIntent, listRefundsForPaymentIntent } from "@/lib/stripe";
import { formatCents } from "@/lib/utils";
import { kickQueuedXeroOutboxOperationsIfConnected } from "@/lib/xero-operation-outbox";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { describeRefundMethod } from "@/lib/xero-refund-method";

/**
 * #4851 (owner decision, 10 Nov 2026): PAID ANOTHER WAY FOR A DEAD REFUND OUT OF
 * THE GROUP ORGANISER'S CARD. Two rows the charge-backed close still refuses,
 * because that close would book the organiser's money on the wrong booking.
 *
 * - A per-joiner refund (`isOrganiserChildRefundKey`): one refund of the row's
 *   amount from the organiser's combined PaymentIntent. The child's payment
 *   has no card charge.
 * - A pre-#3653 whole-group refund (`isGroupSettlementRefundRecoveryKey`): one
 *   combined refund of a `{childId: cents}` plan. The row's payment is only
 *   the organiser payment, as a foreign key.
 *
 * Stripe is read before the transaction (`listRefundsForPaymentIntent`). If
 * that read fails, nothing is written. Under the lock, a moved intent id or
 * settlement status writes nothing. No `processRefund`, no
 * `applyLocalRefundAllocation`, and no new `PaymentRefund` on the bank path.
 * The same lock and claim as the charge-backed close (`lockDeadCardRefundRow`,
 * `accept: "either-group"`, `deadRowClaimWhere`).
 *
 * #5267 (owner decision, 20 Nov 2026): a bank close credits Xero itself. Each
 * joiner's invoice gets the bank-transfer refund note an ordinary close raises,
 * queued in this transaction and keyed on the joiner's record
 * (`card-refund-group-paid-another-way-xero.ts`); officers are no longer
 * emailed to credit the group's invoice by hand.
 *
 * #5631 (`INV-PAY-197`): an old whole-group bank close whose saved split no
 * longer fits its bookings is divided by current booking value, and the divided
 * split replaces the saved one on the settlement, which keeps both.
 *
 * STATED LIMIT: a refund Stripe creates after this read can still sit beside
 * the bank payment. These rows are not on the paid-back-twice list.
 */

const REFUSALS: DeadCardRefundRowRefusals = {
  notOwedKind: DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL,
  organiserChild: DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL,
  closed: DEAD_CARD_REFUND_CLOSED,
  notGivenUp: "This card refund is still being retried, so it cannot be closed yet.",
  otherBooking: DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
};

const CHANGED = DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING;

const NOT_THIS_INTENT = GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL;

export interface GroupCardRefundPaidAnotherWayInput {
  operationId: string;
  amountCents: number;
  paidBack: PaidBackChoice;
  expectedOwedCents: number;
  note: string | null | undefined;
  actingMemberId: string;
}

export interface GroupCardRefundPaidAnotherWayResult {
  operationId: string;
  bookingId: string;
  paymentId: string;
  amountCents: number;
  /** What the close did, so the dialog can say it. */
  outcome: "recorded-stripe" | "bank" | "mirrors" | "closed";
  /** #5267: what a bank close queued in Xero; `nothing` for every other outcome. */
  xeroQueued: GroupCardRefundXeroQueued;
}

/** The settlement fields the close pre-reads and re-reads under the lock: one select, so the two cannot drift. */
const SETTLEMENT_SNAP_SELECT = {
  id: true,
  status: true,
  amountCents: true,
  source: true,
  stripePaymentIntentId: true,
  refundPlan: true,
} as const satisfies Prisma.GroupBookingSettlementSelect;

type SettlementSnap = Prisma.GroupBookingSettlementGetPayload<{ select: typeof SETTLEMENT_SNAP_SELECT }>;

interface Snap {
  paymentIntentId: string;
  settlement: SettlementSnap | null;
  refunds: Stripe.Refund[];
  /** A per-joiner row's: Stripe's copy of its payment, when the app's own rows do not prove it paid this group. */
  evidence: GroupCardPaymentEvidence | null;
}

/** One read of Stripe before the transaction; unreadable, the close is refused and nothing is written. */
async function readStripe<T>(paymentIntentId: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logger.warn({ err: error, paymentIntentId }, "Group card refund close refused: Stripe could not be read (#4851)");
    throw new DeadCardRefundActionError(GROUP_CARD_REFUND_STRIPE_UNREADABLE, 409);
  }
}

function sameSettlement(current: SettlementSnap | null, read: SettlementSnap | null): boolean {
  if (current === null || read === null) return current === read;
  return current.id === read.id && current.status === read.status && current.stripePaymentIntentId === read.stripePaymentIntentId;
}

/**
 * {@link sameSettlement} for a per-joiner close. Another joiner's close or refund moves the status between paid, part
 * refunded and refunded (ALP-1454), which says nothing about this joiner's debt, so those three are one state here.
 */
function samePaidSettlement(current: SettlementSnap | null, read: SettlementSnap | null): boolean {
  if (current && read && isCapturedTransactionStatus(current.status) && isCapturedTransactionStatus(read.status)) {
    return sameSettlement({ ...current, status: read.status }, read);
  }
  return sameSettlement(current, read);
}

async function claimSucceeded(
  tx: Prisma.TransactionClient,
  operation: { id: string; allocationPlan: Prisma.JsonValue },
  lastError: string | null,
): Promise<void> {
  const claimed = await tx.paymentRecoveryOperation.updateMany({
    where: deadRowClaimWhere(operation),
    data: {
      status: PaymentRecoveryOperationStatus.SUCCEEDED,
      succeededAt: new Date(),
      nextRetryAt: null,
      processingStartedAt: null,
      lastError,
    },
  });
  if (claimed.count === 0) throw new DeadCardRefundActionError(CHANGED, 409);
}

/** Close one dead group card refund as paid another way. See the module comment. */
export async function closeGroupCardRefundPaidAnotherWay(
  input: GroupCardRefundPaidAnotherWayInput,
): Promise<GroupCardRefundPaidAnotherWayResult> {
  const note = normaliseManualPaymentNote(input.note);
  if (!note) throw new DeadCardRefundActionError("Say how the organiser was paid back - a note is required.", 400);
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents < 0) {
    throw new DeadCardRefundActionError("The amount paid back must be whole cents.", 400);
  }
  if (input.paidBack !== "full") {
    throw new DeadCardRefundActionError("This refund is the organiser's and closes for the whole amount.", 400);
  }
  if (!Number.isSafeInteger(input.expectedOwedCents) || input.expectedOwedCents < 0) {
    throw new DeadCardRefundActionError("Say what you saw still owed, in whole cents.", 400);
  }
  if (input.amountCents !== input.expectedOwedCents) {
    throw new DeadCardRefundActionError("This refund is the organiser's and closes for the whole amount.", 400);
  }

  const preview = await prisma.paymentRecoveryOperation.findUnique({
    where: { id: input.operationId },
    select: { id: true, idempotencyKey: true, paymentIntentId: true, paymentId: true, bookingId: true, amountCents: true },
  });
  if (!preview) throw new DeadCardRefundActionError("Card refund not found.", 404);
  const childKey = isOrganiserChildRefundKey(preview.idempotencyKey);
  const legacyKey = isGroupSettlementRefundRecoveryKey(preview.idempotencyKey);
  if (!childKey && !legacyKey) {
    throw new DeadCardRefundActionError(REFUSALS.notOwedKind, 409);
  }
  if (!preview.paymentIntentId) throw new DeadCardRefundActionError(GROUP_CARD_REFUND_STRIPE_UNREADABLE, 409);

  const { paymentIntentId } = preview;
  const { settlement, evidence } = childKey
    ? await readPerJoinerPayment(preview.paymentId, preview.bookingId, paymentIntentId)
    : {
        settlement: await prisma.groupBookingSettlement.findUnique({
          where: { id: groupSettlementIdForRefundRecoveryKey(preview.idempotencyKey) },
          select: SETTLEMENT_SNAP_SELECT,
        }),
        evidence: null,
      };
  const refunds = await readStripe(paymentIntentId, () => listRefundsForPaymentIntent(paymentIntentId));
  const snap: Snap = { paymentIntentId, settlement, refunds, evidence };
  const format = await getClubFormat();
  // `INV-LOCK-004`: the club's zone, for the Xero notes' date, is read before the transaction.
  const clubZone = await readClubTimeZoneOutsideRequest();

  const journal = await resolveBookingMoneyPostingContext();

  const result = await prisma.$transaction(async (tx) => {
    const locked = await lockDeadCardRefundRow(tx, input.operationId, REFUSALS, "either-group");
    if (locked.operation.paymentIntentId !== snap.paymentIntentId) throw new DeadCardRefundActionError(CHANGED, 409);
    const close: CloseContext = { snap, input, note, format, clubZone, journal, closedAt: new Date() };
    const body = childKey ? await closePerJoiner(tx, locked, close) : await closeLegacy(tx, locked, close);
    // Every outcome is the officer's close of the row, so every one is audited under `payment` with its note.
    await createAuditLog(
      {
        action: "booking-payment.card-refund.paid-another-way",
        memberId: input.actingMemberId,
        actorMemberId: input.actingMemberId,
        subjectMemberId: bookingOwner(locked.booking).memberId,
        targetId: locked.operation.bookingId,
        entityType: "PaymentRecoveryOperation",
        entityId: locked.operation.id,
        category: "payment",
        severity: "important",
        outcome: "success",
        summary: closeSummary(childKey ? "organiser-child" : "legacy-group", body),
        details: note,
        metadata: {
          operationId: locked.operation.id,
          bookingId: locked.operation.bookingId,
          paymentId: locked.payment.id,
          settleKind: childKey ? "organiser-child" : "legacy-group",
          outcome: body.outcome,
          amountCents: body.amountCents,
          organiserCard: true,
          xeroQueued: body.xeroQueued,
          ...body.auditMetadata,
        },
      },
      tx,
    );
    return body;
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);

  if (result.finish) {
    await finishRecordedOrganiserChildRefund(result.finish);
  }
  // #5466: the joiners this close recorded money back on (the two follow-ups recount their own).
  for (const paymentId of result.bankPaidPaymentIds) await recountAfterCardReturn(paymentId, "group-card-refund-paid-another-way");
  for (const follow of result.legacyFollowUps) {
    await recordLegacyGroupChildRefundRecovered(follow);
  }
  if (result.xeroRowsQueued > 0) {
    // The notes' rows committed with the close: only the kick is left.
    await kickQueuedXeroOutboxOperationsIfConnected({ limit: result.xeroRowsQueued }).catch((error: unknown) =>
      logger.error({ err: error, operationId: result.operationId }, "Failed to kick the Xero outbox after a group card refund's paid-another-way close"),
    );
  }
  return {
    operationId: result.operationId,
    bookingId: result.bookingId,
    paymentId: result.paymentId,
    amountCents: result.amountCents,
    outcome: result.outcome,
    xeroQueued: result.xeroQueued,
  };
}

/** The joiner's group settlement, whatever payment it is on now. */
async function perJoinerSettlement(db: Prisma.TransactionClient, booking: { parentBookingId: string | null }): Promise<SettlementSnap | null> {
  if (!booking.parentBookingId) return null;
  return db.groupBookingSettlement.findFirst({ where: groupSettlementOfOrganiserWhere(booking.parentBookingId), select: SETTLEMENT_SNAP_SELECT });
}

/** What a per-joiner close reads before its transaction: the settlement, and Stripe's proof of the row's payment when it is needed. */
async function readPerJoinerPayment(paymentId: string, bookingId: string, paymentIntentId: string): Promise<Pick<Snap, "settlement" | "evidence">> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    select: { booking: { select: { id: true, organiserSettled: true, parentBookingId: true } } },
  });
  if (!payment || payment.booking.id !== bookingId) return { settlement: null, evidence: null };
  const { booking } = payment;
  return {
    settlement: await perJoinerSettlement(prisma, booking),
    evidence: await readGroupCardPaymentEvidence(booking, paymentIntentId, (id) => readStripe(id, () => getPaymentIntent(id))),
  };
}

type Locked = Awaited<ReturnType<typeof lockDeadCardRefundRow>>;

const DIVIDED_SUMMARY = " Its saved split no longer matched the bookings, so it was divided between the joiners in proportion to their current booking value.";

/** The audit row's summary for each outcome of the close. */
function closeSummary(kind: "organiser-child" | "legacy-group", body: Pick<CloseBody, "outcome" | "xeroQueued" | "divided">): string {
  const what = kind === "organiser-child"
    ? "Group organiser's card refund Stripe gave up on"
    : "Old whole-group card refund Stripe gave up on";
  switch (body.outcome) {
    case "recorded-stripe":
      return `${what} closed: Stripe already had the refund, so it was recorded and nobody was paid again.`;
    case "bank":
      // A reversal's words are the ordinary close's own (`INV-PAY-151`); the rest are the dialog's (`INV-SSOT`).
      return body.xeroQueued === "stripe-reversal-and-bank-note"
        ? `${what} closed as paid by bank transfer${paidAnotherWayXeroAuditFollowUp(body.xeroQueued)}`
        : `${what} closed as paid by bank transfer.${body.divided ? DIVIDED_SUMMARY : ""} ${groupXeroQueuedMessage(body.xeroQueued, describeRefundMethod("internet-banking"))}`;
    case "mirrors":
      return `${what} closed: the group's payment was already refunded, so only the joiners' refund records were finished.`;
    case "closed":
      return `${what} closed with nothing left to send or record.`;
  }
}

interface CloseBody {
  operationId: string;
  bookingId: string;
  paymentId: string;
  amountCents: number;
  outcome: GroupCardRefundPaidAnotherWayResult["outcome"];
  finish: Parameters<typeof finishRecordedOrganiserChildRefund>[0] | null;
  legacyFollowUps: Parameters<typeof recordLegacyGroupChildRefundRecovered>[0][];
  /** #5466: the joiners' payments this close recorded a bank refund on. */
  bankPaidPaymentIds: string[];
  /** #5267: what the bank close queued in Xero, and how many outbox rows it can run now. */
  xeroQueued: GroupCardRefundXeroQueued;
  xeroRowsQueued: number;
  /** #5631: the refund was divided afresh, because the saved split no longer fitted its bookings. */
  divided?: boolean;
  /** Extra fields for the close's one audit row. */
  auditMetadata: Record<string, unknown>;
}

/** Everything a close reads outside its transaction, and the instant it closes at. */
interface CloseContext {
  snap: Snap;
  input: GroupCardRefundPaidAnotherWayInput;
  note: string;
  format: ClubFormat;
  clubZone: ClubTimeZone;
  journal: BookingJournalContext;
  closedAt: Date;
}

const NOTHING_QUEUED = { xeroQueued: "nothing", xeroRowsQueued: 0 } as const;

/** The row as the Xero plan reads it, on the organiser's intent the close checked. */
function closeOperation(locked: Locked, snap: Snap): GroupCardRefundCloseOperation {
  const { id, idempotencyKey, amountCents, allocationPlan } = locked.operation;
  return { id, idempotencyKey, amountCents, allocationPlan, paymentIntentId: snap.paymentIntentId };
}

async function closePerJoiner(tx: Prisma.TransactionClient, locked: Locked, close: CloseContext): Promise<CloseBody> {
  const { snap, input, note, format } = close;
  const { operation, payment, booking } = locked;
  if (operation.amountCents !== input.expectedOwedCents) throw new DeadCardRefundActionError(CHANGED, 409);
  const child = await tx.booking.findUnique({
    where: { id: booking.id },
    select: { id: true, status: true, organiserSettled: true, parentBookingId: true, memberId: true, lodgeId: true },
  });
  if (!child?.organiserSettled) throw new DeadCardRefundActionError(NOT_THIS_INTENT, 409);
  if (!samePaidSettlement(await perJoinerSettlement(tx, child), snap.settlement)) throw new DeadCardRefundActionError(CHANGED, 409);
  // ALP-1424: the row's own payment, which a later one may have replaced on the settlement. The rule again, under the lock.
  const settlement = await findGroupCardPaymentOfChild(tx, child, snap.paymentIntentId, snap.evidence);
  if (!settlement) throw new DeadCardRefundActionError(NOT_THIS_INTENT, 409);

  const kind = classifyOrganiserChildIntentRefunds(snap.refunds, operation.idempotencyKey, operation.amountCents);
  if (kind === "unkeyed-same-amount") throw new DeadCardRefundActionError(GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT, 409);
  if (kind === "keyed") {
    const refund = snap.refunds.find(
      (row) => row.metadata?.organiserChildRefundKey === operation.idempotencyKey && !isRefusedRefundStatus(row.status),
    );
    if (!refund) throw new DeadCardRefundActionError(CHANGED, 409);
    const recorded = await recordOrganiserChildRefundInTransaction(tx, {
      operation,
      paymentId: payment.id,
      settlement,
      refund,
      journal: close.journal,
      claimWhere: deadRowClaimWhere(operation),
    });
    if (recorded.claimed === 0) throw new DeadCardRefundActionError(CHANGED, 409);
    return {
      operationId: operation.id,
      bookingId: operation.bookingId,
      paymentId: payment.id,
      amountCents: refund.amount,
      outcome: "recorded-stripe",
      finish: {
        operation,
        payment: { id: payment.id, booking: { memberId: bookingOwner(child).memberId } },
        settlementId: settlement.settlementId,
        refund,
        recorded,
        format,
      },
      legacyFollowUps: [],
      bankPaidPaymentIds: [],
      ...NOTHING_QUEUED,
      auditMetadata: { stripeRefundId: refund.id },
    };
  }

  if (await groupCancelInProgress(tx, child)) {
    throw new DeadCardRefundActionError(GROUP_CANCEL_IN_PROGRESS_MESSAGE, 409);
  }
  if (input.amountCents <= 0) {
    throw new DeadCardRefundActionError("This refund is for nothing, so it cannot be recorded as a bank payment.", 409);
  }
  // #5267: planned before the claim and the money, as the ordinary close plans.
  const xeroPlan = await planGroupCardRefundBankClose(tx, closeOperation(locked, snap), { paymentId: payment.id, amountCents: input.amountCents });
  await claimSucceeded(tx, operation, PAID_ANOTHER_WAY_MARKER);
  try {
    await applyGroupSettlementMirrorRefund({
      route: {
        kind: "group-settlement-mirror",
        paymentId: payment.id,
        bookingModificationId: null,
        refundCents: input.amountCents,
        creditBackCents: 0,
      },
      store: tx,
    });
  } catch (error) {
    if (error instanceof ManualBookingPaymentError) throw new DeadCardRefundActionError(error.message, 409);
    throw error;
  }
  // #5267: the record, keyed as its plan says, and the joiner's note on it.
  const record = await recordGroupCardRefundBankClose(tx, xeroPlan, {
    bookingId: booking.id,
    keyedBy: "row",
    note,
    reason: `A refund to the group organiser on booking ${formatBookingReference(booking.id)} that Stripe gave up on was paid back by bank transfer (#4851).`,
    actingMemberId: input.actingMemberId,
    clubZone: close.clubZone,
    closedAt: close.closedAt,
  });
  await settleGroupCardPaymentStatus(tx, settlement);
  await postPaidAnotherWayLine(tx, {
    bookingId: booking.id,
    lodgeId: child.lodgeId,
    taskId: record.recordId,
    amountCents: input.amountCents,
    officerMemberId: input.actingMemberId,
  });
  // #4518 (R14): what the bank paid of the joiner's debt, funded from its part of the organiser's receipt.
  const amountCents = input.amountCents;
  await postPaidAnotherWayClose(tx, close.journal, {
    bookingId: booking.id,
    debts: [{ obligation: await resolveCardRefundObligation(tx, operation), amountCents, restCents: 0 }],
    recordId: record.recordId,
    amountCents,
    restCents: 0,
    rest: null,
    attemptKeys: [operation.idempotencyKey],
    transactionIds: [],
    groupSettlementId: settlement.settlementId,
    closedAt: close.closedAt,
    actorMemberId: input.actingMemberId,
  });
  if (!isOrganiserChildAppealRefundKey(operation.idempotencyKey)) {
    await recordBookingEvent(
      {
        bookingId: operation.bookingId,
        type: BookingEventType.REFUNDED,
        actorMemberId: null,
        amountCents: input.amountCents,
        reason: `${formatCents(input.amountCents, format)} was paid back to the group organiser by bank transfer, who paid for this booking.`,
      },
      tx,
    );
  }
  return {
    operationId: operation.id,
    bookingId: operation.bookingId,
    paymentId: payment.id,
    amountCents: input.amountCents,
    outcome: "bank",
    finish: null,
    legacyFollowUps: [],
    bankPaidPaymentIds: [payment.id],
    xeroQueued: record.xeroQueued,
    xeroRowsQueued: paidAnotherWayXeroQueuedARow(record.xeroQueued) ? 1 : 0,
    auditMetadata: { manualRefundTaskId: record.recordId },
  };
}

async function closeLegacy(tx: Prisma.TransactionClient, locked: Locked, close: CloseContext): Promise<CloseBody> {
  const { snap, input, note, format } = close;
  const { operation } = locked;
  const current = await tx.groupBookingSettlement.findUnique({
    where: { id: snap.settlement?.id ?? groupSettlementIdForRefundRecoveryKey(operation.idempotencyKey) },
    select: { ...SETTLEMENT_SNAP_SELECT, groupBookingId: true },
  });
  if (!sameSettlement(current, snap.settlement)) throw new DeadCardRefundActionError(CHANGED, 409);
  const owed = current ? legacyGroupSettlementRefundUnsentCents(current) : 0;
  if (owed !== input.expectedOwedCents) throw new DeadCardRefundActionError(CHANGED, 409);

  const total = legacyRefundPlanTotalCents(current?.refundPlan);
  const live = classifyLegacyGroupIntentRefunds(snap.refunds, total);
  if (live === "other") throw new DeadCardRefundActionError(GROUP_CARD_REFUND_LEGACY_OTHER_LIVE, 409);

  const base = {
    operationId: operation.id,
    bookingId: operation.bookingId,
    paymentId: locked.payment.id,
    finish: null,
    ...NOTHING_QUEUED,
    bankPaidPaymentIds: [],
    auditMetadata: {},
  };

  if (!current || total <= 0) {
    await claimSucceeded(tx, operation, null);
    return { ...base, amountCents: 0, outcome: "closed", legacyFollowUps: [] };
  }

  const already = current.status === PaymentStatus.REFUNDED || current.status === PaymentStatus.PARTIALLY_REFUNDED;
  if (live === "match" || already) {
    if (live === "match" && current.status === PaymentStatus.SUCCEEDED) await flipSettlement(tx, current, total);
    const raised = await mirrorChildren(tx, current, deserializeRefundPlan(current.refundPlan), "card");
    await claimSucceeded(tx, operation, null);
    return {
      ...base,
      amountCents: total,
      outcome: live === "match" ? "recorded-stripe" : raised.length > 0 ? "mirrors" : "closed",
      auditMetadata: { raised: raised.map((row) => row.child.id) },
      legacyFollowUps: raised.map((row) => ({
        child: row.child,
        settlementId: current.id,
        groupBookingId: current.groupBookingId,
        paymentId: row.paymentId,
        refundedCents: row.refundedCents,
        queuedOperationId: row.queuedOperationId,
        format,
        outcome: already && live !== "match" ? "already_refunded" : "refunded",
      })),
    };
  }

  if (current.status === PaymentStatus.SUCCEEDED) {
    const split = await planLegacyGroupRefundSplit(tx, current, { lock: true });
    if (split.kind === "group-cancelling") throw new DeadCardRefundActionError(GROUP_CANCEL_IN_PROGRESS_MESSAGE, 409);
    if (split.kind === "refused") {
      logger.warn({ operationId: operation.id, settlementId: current.id, reason: split.reason }, "Old whole-group card refund cannot be divided between its joiners (#5631)");
      throw new DeadCardRefundActionError(GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH, 409);
    }
    const divided = split.kind === "divided";
    await flipSettlement(tx, current, total, divided ? serializeDividedRefundPlan(split.shares, split.division.savedPlan) : undefined);
    const raised = await mirrorChildren(tx, current, split.shares, "bank");
    // #4851 review, #5267: the bank paid the whole plan, and the Xero notes are
    // one per raised mirror. The split above adds up to it; a mirror that still
    // fell short would credit less than the bank paid, so roll it all back.
    if (raised.reduce((sum, row) => sum + row.refundedCents, 0) !== total) {
      throw new DeadCardRefundActionError(GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH, 409);
    }
    // The note is the plan's record that its refund lines are bank refunds (`legacyGroupRefundPaidByBank`).
    await claimSucceeded(tx, operation, LEGACY_GROUP_REFUND_PAID_BY_BANK_NOTE);
    // #5267: each joiner's record and note, for its share. The plan's refund
    // line above is the joiner's bank refund, so the record posts none.
    const records = [];
    for (const row of raised) {
      const joiner = { paymentId: row.paymentId, amountCents: row.refundedCents };
      const record = await recordGroupCardRefundBankClose(tx, await planGroupCardRefundBankClose(tx, closeOperation(locked, snap), joiner), {
        bookingId: row.child.id,
        keyedBy: "joiner",
        note,
        reason: `A group organiser's old whole-group card refund that Stripe gave up on was paid back by bank transfer; this is booking ${formatBookingReference(row.child.id)}'s share (#4851).`,
        actingMemberId: input.actingMemberId,
        clubZone: close.clubZone,
        closedAt: close.closedAt,
      });
      records.push({ bookingId: row.child.id, manualRefundTaskId: record.recordId, amountCents: row.refundedCents, xeroQueued: record.xeroQueued });
    }
    return {
      ...base,
      amountCents: total,
      outcome: "bank",
      xeroQueued: groupCardRefundXeroQueued(records.map((record) => record.xeroQueued)),
      xeroRowsQueued: records.filter((record) => paidAnotherWayXeroQueuedARow(record.xeroQueued)).length,
      auditMetadata: { raised: raised.map((row) => row.child.id), records, ...(divided ? { division: split.division } : {}) },
      divided,
      bankPaidPaymentIds: raised.map((row) => row.paymentId),
      legacyFollowUps: [],
    };
  }

  await claimSucceeded(tx, operation, null);
  return { ...base, amountCents: 0, outcome: "closed", legacyFollowUps: [] };
}

async function flipSettlement(
  tx: Prisma.TransactionClient,
  settlement: { id: string; status: string; amountCents: number },
  total: number,
  /** #5631: the divided split, where it replaces the saved one. */
  refundPlan?: Prisma.InputJsonObject,
): Promise<void> {
  const flipped = await tx.groupBookingSettlement.updateMany({
    where: { id: settlement.id, status: settlement.status as PaymentStatus },
    data: {
      status: total >= settlement.amountCents ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
      ...(refundPlan ? { refundPlan } : {}),
    },
  });
  if (flipped.count !== 1) throw new DeadCardRefundActionError(CHANGED, 409);
}

async function mirrorChildren(
  tx: Prisma.TransactionClient,
  settlement: { id: string; source: PaymentSource },
  shares: ReadonlyMap<string, number>,
  paidBackBy: "card" | "bank",
): Promise<{ child: { id: string; memberId: string | null }; paymentId: string; refundedCents: number; queuedOperationId: string | null }[]> {
  const raised = [];
  for (const [childId, refundForChild] of shares) {
    if (refundForChild <= 0) continue;
    const child = await tx.booking.findUnique({
      where: { id: childId },
      select: { id: true, status: true, memberId: true, lodgeId: true, payment: { select: { id: true } } },
    });
    if (!child || child.status !== "CANCELLED" || !child.payment) continue;
    const mirror = await applyLegacyGroupChildRefundMirror(tx, {
      bookingId: child.id,
      paymentId: child.payment.id,
      lodgeId: child.lodgeId,
      refundForChild,
      settlement,
      paidBackBy,
    });
    if (!mirror.raised) continue;
    raised.push({
      child: { id: child.id, memberId: bookingOwner(child).memberId },
      paymentId: child.payment.id,
      refundedCents: mirror.refundedCents,
      queuedOperationId: mirror.queuedOperationId,
    });
  }
  return raised;
}
