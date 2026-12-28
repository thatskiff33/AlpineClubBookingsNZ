import { PaymentRecoveryOperationStatus, type Prisma } from "@prisma/client";

import { bookingOwner } from "@/lib/booking-owner";
import { formatBookingReference } from "@/lib/booking-reference";
import { readUnrowedReservedCentsByPayment } from "@/lib/card-plan-held-back";
import { dashboardMatchUndoStanding } from "@/lib/card-refund-closed-match-undo";
import { refundsMadeByHand } from "@/lib/card-refund-dashboard-answer-release";
import { DEAD_CARD_REFUND_PAYMENT_SELECT } from "@/lib/card-refund-dead-row";
import { cardRefundCameOffRowIds } from "@/lib/card-refund-still-owed-origin";
import { getClubFormat } from "@/lib/club-format-settings";
import { DASHBOARD_REFUND_MATCH_DAYS } from "@/lib/dashboard-refund-match-note";
import { isOpenCardRefundOperationStatus } from "@/lib/open-card-refund-owed";
import { prisma } from "@/lib/prisma";

/**
 * #5535 (owner decision, 24 Dec 2026: "Email, plus a list with Undo"; `INV-PAY-176`): THE DASHBOARD REFUNDS THE APP
 * MATCHED BY ITSELF. The Stuck States list ("Refunds matched automatically") and the officers' email both read a match
 * here, so they say the same of one match, and both say it can be undone by the rule the Undo itself runs
 * (`dashboardMatchUndoStanding`). An officer's own answer, a question, and a match since undone are not matches here.
 */

/** A live answer the app gave by itself that names the debt it paid. */
const LIVE_AUTOMATIC_MATCH = {
  source: "automatic",
  answered: true,
  undoneAt: null,
  paymentRecoveryOperationId: { not: null },
} as const satisfies Prisma.CardRefundDashboardAnswerWhereInput;

const MATCH_SELECT = {
  id: true,
  stripeRefundId: true,
  amountCents: true,
  createdAt: true,
  operation: {
    select: {
      id: true,
      status: true,
      idempotencyKey: true,
      booking: {
        select: {
          id: true,
          member: { select: { firstName: true, lastName: true } },
          organisation: { select: { name: true, email: true } },
        },
      },
    },
  },
  payment: { select: DEAD_CARD_REFUND_PAYMENT_SELECT },
} as const satisfies Prisma.CardRefundDashboardAnswerSelect;

type MatchRecord = Prisma.CardRefundDashboardAnswerGetPayload<{ select: typeof MATCH_SELECT }>;

/** One refund the app matched to a card-refund debt by itself. */
export interface DashboardRefundMatch {
  answerId: string;
  /** The card refund it paid: the debt an Undo names. */
  operationId: string;
  stripeRefundId: string;
  amountCents: number;
  bookingId: string;
  bookingReference: string;
  /** Who the booking belongs to: the member, or a school's organisation. */
  memberName: string;
  /** When Stripe made the refund (ISO instant); null while the app has no Stripe time for it. */
  refundMadeAt: string | null;
  /** When the app matched it (ISO instant). */
  matchedAt: string;
  /** The card refund it paid has closed. */
  closed: boolean;
  /** A runner holds the card refund, so an Undo waits until it finishes. */
  sending: boolean;
  /** Why it cannot be undone, or null when it can. */
  undoRefusal: string | null;
  /** An Undo leaves its card refund owed in full, but the payment no longer holds that much. */
  holdsLess: boolean;
  /** This other Stripe refund looks to have paid its card refund, so an Undo leaves nothing owed on that one; or null. */
  alsoPaidBy: string | null;
  /** With `alsoPaidBy`: what another card refund of the booking is then owed instead. */
  owedElsewhereCents: number;
  /** With `alsoPaidBy`: that refund may also be on the list of card refunds paid back twice, for another card refund. */
  alsoPaidLate: boolean;
  /** Its card refund is open, and a refund Stripe failed later would stop an officer closing it after an Undo. */
  notClosable: boolean;
  /** The payment has another card refund of this amount, open or closed, that the Stripe refund may have been meant for. */
  equalDebt: boolean;
}

async function describeMatches(records: readonly MatchRecord[], now: Date): Promise<DashboardRefundMatch[]> {
  if (records.length === 0) return [];
  const [recorded, reserved, madeByHand, format] = await Promise.all([
    prisma.paymentRefund.findMany({
      where: { stripeRefundId: { in: records.map((record) => record.stripeRefundId) } },
      select: { stripeRefundId: true, stripeCreatedAt: true },
    }),
    readUnrowedReservedCentsByPayment(prisma, records.map((record) => record.payment)),
    refundsMadeByHand(prisma, records.map((record) => record.payment.id)),
    getClubFormat(),
  ]);
  const madeAt = new Map(recorded.map((refund) => [refund.stripeRefundId, refund.stripeCreatedAt]));
  // Only a row an Undo or a part close raised came off another, so nearly every match reads nothing here.
  const cameOff = new Map<string, string[]>();
  for (const { operation } of records) if (operation) cameOff.set(operation.id, await cardRefundCameOffRowIds(prisma, operation.idempotencyKey));
  return records.flatMap((record) => {
    const { operation } = record;
    if (!operation) return [];
    const { member } = bookingOwner(operation.booking);
    const undo = dashboardMatchUndoStanding(
      record.payment,
      { answerId: record.id, operationId: operation.id, stripeRefundId: record.stripeRefundId },
      { now, reservedCents: reserved.get(record.payment.id) ?? 0, cameOff: cameOff.get(operation.id) ?? [], madeByHand, format },
    );
    return [{
      answerId: record.id,
      operationId: operation.id,
      stripeRefundId: record.stripeRefundId,
      amountCents: record.amountCents,
      bookingId: operation.booking.id,
      bookingReference: formatBookingReference(operation.booking.id),
      memberName: `${member.firstName} ${member.lastName}`.trim(),
      refundMadeAt: madeAt.get(record.stripeRefundId)?.toISOString() ?? null,
      matchedAt: record.createdAt.toISOString(),
      closed: !isOpenCardRefundOperationStatus(operation.status),
      sending: operation.status === PaymentRecoveryOperationStatus.PROCESSING,
      undoRefusal: undo.refusal,
      holdsLess: undo.holdsLess,
      alsoPaidBy: undo.alsoPaidBy,
      owedElsewhereCents: undo.owedElsewhereCents,
      alsoPaidLate: undo.alsoPaidLate,
      notClosable: undo.notClosable,
      equalDebt: undo.equalDebt,
    }];
  });
}

/**
 * The matches of the last `DASHBOARD_REFUND_MATCH_DAYS` days that still stand, newest first. Finance data (members'
 * names and amounts): the page reads it only behind its finance:view gate.
 */
export async function listDashboardRefundMatches(now: Date = new Date()): Promise<DashboardRefundMatch[]> {
  const since = new Date(now.getTime() - DASHBOARD_REFUND_MATCH_DAYS * 24 * 60 * 60 * 1000);
  const records = await prisma.cardRefundDashboardAnswer.findMany({
    where: { ...LIVE_AUTOMATIC_MATCH, createdAt: { gte: since } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: MATCH_SELECT,
  });
  return describeMatches(records, now);
}

/** One match by its answer, or null once it was undone (or its refund failed): the email reads it when it is sent. */
export async function readDashboardRefundMatch(answerId: string, now: Date = new Date()): Promise<DashboardRefundMatch | null> {
  const record = await prisma.cardRefundDashboardAnswer.findFirst({ where: { ...LIVE_AUTOMATIC_MATCH, id: answerId }, select: MATCH_SELECT });
  return record ? ((await describeMatches([record], now))[0] ?? null) : null;
}
