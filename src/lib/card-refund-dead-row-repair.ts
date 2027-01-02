import "server-only";

import { PaymentRecoveryOperationStatus, PaymentSource, PaymentStatus, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { getPaymentNetOfRefundsCents } from "@/lib/booking-payment-state";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_CLOSED,
  DEAD_CARD_REFUND_OPERATION_SELECT,
  DEAD_CARD_REFUND_PAYMENT_SELECT,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
  type DeadCardRefundOperation,
  type DeadCardRefundPayment,
  deadCardRefundOperationWhere,
  deadCardRefundRowKind,
  type DeadCardRefundRowKind,
} from "@/lib/card-refund-dead-row";
import { deadRowClaimWhere, lockDeadCardRefundRow, type DeadCardRefundRowRefusals } from "@/lib/card-refund-dead-row-lock";
import {
  DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
  DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER,
  type DeadCardRefundRepairProcedure,
} from "@/lib/card-refund-repair-copy";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import { getClubFormat } from "@/lib/club-format-settings";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { classifyLegacyGroupIntentRefunds } from "@/lib/card-refund-group-intent";
import { deserializeRefundPlan, legacyGroupSettlementRefundUnsentCents, legacyRefundPlanTotalCents } from "@/lib/group-settlement-refund-plan";
import { planLegacyGroupRefundSplit } from "@/lib/legacy-group-refund-split";
import { planDeadCardRefundDebtLowering, resolveBookingMoneyPostingContext, type CardRefundRepairDebtLowering } from "@/lib/member-money/doors";
import { cardRefundsAttributedByOperation } from "@/lib/open-card-refund-owed";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { groupSettlementIdForRefundRecoveryKey } from "@/lib/payment-recovery-keys";
import { prisma } from "@/lib/prisma";
import {
  REPAIR_CHARGE_SELECT,
  money,
  planNothingOwedClose,
  planOwedShrink,
  repairChargeFacts,
  type DeadCardRefundRepairChange,
  type RepairChargeFacts,
  type RepairDecision,
  type RepairFacts,
  type RepairStripeRefund,
  type StripeReading,
} from "@/lib/card-refund-dead-row-repair-plan";
import { recountAfterCardReturn } from "@/lib/xero-inbound/shared-note-recount";
import { runBookingXeroRepair } from "@/lib/xero-booking-repair";

/**
 * #5268 (`INV-PAY-169`): THE DEVELOPER'S REPAIR OF A DEAD CARD REFUND NO
 * STUCK STATES BUTTON CAN SETTLE. Run by `scripts/card-refund-dead-row-repair.ts`
 * (`pnpm run card-refund:dead-row-repair`), following `docs/MAINTENANCE.md`.
 *
 * THE RULE: IT NEVER MOVES MONEY AND NEVER WRITES TO XERO. It makes no Stripe
 * request but a read, posts nothing to the booking ledger, and touches no
 * refunded total. It only corrects the row so a button that already exists can
 * settle it, or closes a row on proof that nothing is owed. Money and Xero stay
 * with the buttons. The one other write (review finding 1): where the row's
 * refund debt is in the member-money journal, the same cents the row stops
 * owing leave that debt (`planDeadCardRefundDebtLowering`: refund payable to
 * member receivable, no cash), so the journal still matches the row and the
 * nightly money check (`INV-PAY-166`) reads the same before and after.
 *
 * - **A** (`planOwedShrink`): a superseded payment's refund whose charge holds
 *   less than the row still has to send, because other refunds already went
 *   back on that charge. The row's amount (and a stored plan's one unsent
 *   slice, `loweredRow`) is lowered by exactly that gap, so it
 *   owes what its charge still holds and "Paid another way" can close it
 *   (`supersededCloseFillsItsCharge`), recording the bank payment and its Xero
 *   entries as any close does. Allowed only where every cent of the gap is a
 *   card refund the app recorded on that charge and Stripe still holds.
 * - **B** (`planNothingOwedClose`): a row that owes nothing and has no Stripe
 *   refund matched to it, so "Nothing left owed" has nothing to name. The row
 *   goes to SUCCEEDED with `DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER`. Allowed
 *   only where Stripe's refunds on every card charge of the payment are exactly
 *   the app's, and the booking's Xero dry run finds nothing to fix.
 * - **C**: a report. It takes no lock and writes nothing, whatever it finds.
 *
 * ORDER (`INV-LOCK-001`, `INV-LOCK-002`): Stripe and the Xero dry run are read
 * first, outside every transaction. Then one transaction takes the dead row's
 * own locks (`lockDeadCardRefundRow`: `lock(1)`, then the Payment row), re-reads
 * the row, its payment and its charges, decides on what it read there, and
 * writes on the dead row's one claim (`deadRowClaimWhere`) with an audit row
 * naming the member who applied it (`--actor`) and why (`--note`).
 * A dry run takes the same locks and decides the same way; it only skips the
 * write. No new advisory key. A second apply finds nothing to write.
 */

export type DeadCardRefundRepairOutcome = "report-only" | "would-write" | "written" | "nothing-to-do" | "refused";

export interface DeadCardRefundRepairReport {
  operationId: string;
  procedure: DeadCardRefundRepairProcedure;
  mode: "dry-run" | "apply";
  outcome: DeadCardRefundRepairOutcome;
  /** Why it was refused, what was (or would be) written, or what was found: plain sentences. */
  messages: string[];
  /** What to do next, where there is something. */
  next: string | null;
  change: DeadCardRefundRepairChange | null;
  row: {
    type: string;
    status: string;
    kind: DeadCardRefundRowKind;
    givenUp: boolean;
    bookingId: string;
    paymentId: string;
    paymentIntentId: string;
    paymentTransactionId: string | null;
    amountCents: number;
    hasStoredPlan: boolean;
    lastError: string | null;
  } | null;
  owed: { ownUnsentCents: number; owedCents: number; matchedStripeRefundIds: string[] } | null;
  payment: { amountCents: number; refundedAmountCents: number; holdsCents: number } | null;
  charges: RepairChargeFacts[];
}

export interface DeadCardRefundRepairInput {
  operationId: string;
  procedure: DeadCardRefundRepairProcedure;
  /** Write. Absent or false is a dry run. Never with procedure C. */
  apply?: boolean;
  /** Why the developer ran it; required to apply, and kept on the audit row. */
  note?: string | null;
  /** The member recorded as having applied it; required to apply, a real member, and the audit row's actor. */
  actorMemberId?: string | null;
  /**
   * Procedure A only (`--acknowledge-other-refunds <cents>`): the developer has
   * checked that this share of the gap went back as refunds the app gives to
   * other card refund rows, and that the member will be refunded that much
   * from the booking in the ordinary way. It must equal the share the
   * procedure works out under the locks, as its dry run printed it; any other
   * figure, or none where there is a share, is refused. Refused with B and C.
   * Kept on the audit row.
   */
  acknowledgeOtherRefundsCents?: number | null;
  dependencies?: {
    /** Stripe's refunds on one card charge; throws where Stripe cannot be read in full. */
    listStripeRefunds?: (paymentIntentId: string) => Promise<RepairStripeRefund[]>;
    /** What the booking's Xero dry run found that is not just information, a sentence each. */
    readXeroFindings?: (bookingId: string) => Promise<string[]>;
  };
}

/** What the repair says when the row is not one it may write (`lockDeadCardRefundRow`). */
const REFUSALS: DeadCardRefundRowRefusals = {
  notOwedKind: "This is a group refund or not a card refund, which the repair does not write. Run procedure C for its report.",
  organiserChild:
    "This refund comes out of the group organiser's card payment: its own row's buttons settle it, and the repair does not write it. Run procedure C for its report.",
  closed: DEAD_CARD_REFUND_CLOSED,
  notGivenUp: "This card refund is still being retried or was put back to try the card again, so there is nothing to repair yet.",
  otherBooking: DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
};

/** What the repair does in the member-money journal, in a sentence (review finding 1). */
function journalSentence(debt: Exclude<CardRefundRepairDebtLowering, { kind: "refuse" }>): string {
  return debt.kind === "lower"
    ? `Member-money journal: the refund's debt (${debt.obligationKey}) has ${money(debt.openCents)} open and loses ${money(debt.cents)} with the row (refund payable to member receivable), so it still matches what the row has to send.`
    : "Member-money journal: this refund's debt is not in the journal, so nothing is posted there.";
}

/** The Xero dry run's findings for one booking that are more than information, a sentence each (`xero:booking-repair --dry-run`). */
async function readXeroDryRunFindings(bookingId: string): Promise<string[]> {
  const report = await runBookingXeroRepair(await getClubFormat(), { apply: false, scope: { bookingId } });
  return report.passes.flatMap((pass) =>
    pass.bookings.flatMap((booking) =>
      booking.findings.filter((finding) => finding.severity !== "info").map((finding) => `${finding.code} (${finding.severity}): ${finding.summary}`),
    ),
  );
}

/** Stripe's refunds on each card charge named, read one after another outside every transaction; null where a read failed. */
async function readStripe(intents: ReadonlyArray<string>, list: (paymentIntentId: string) => Promise<RepairStripeRefund[]>): Promise<StripeReading> {
  const reading = new Map<string, RepairStripeRefund[] | null>();
  for (const intent of new Set(intents)) {
    reading.set(intent, await list(intent).catch(() => null));
  }
  return reading;
}

function reportFacts(operation: DeadCardRefundOperation, payment: DeadCardRefundPayment | null, charges: RepairChargeFacts[]) {
  const kind = deadCardRefundRowKind(operation);
  const owed = payment && kind === "charge-backed" ? deadCardRefundStillOwed(payment, operation.id) : null;
  return {
    row: {
      type: operation.type,
      status: operation.status,
      kind,
      givenUp: isPaymentRecoveryOperationExhausted(operation),
      bookingId: operation.bookingId,
      paymentId: operation.paymentId,
      paymentIntentId: operation.paymentIntentId,
      paymentTransactionId: operation.paymentTransactionId,
      amountCents: operation.amountCents,
      hasStoredPlan: operation.allocationPlan !== null,
      lastError: operation.lastError?.slice(0, 500) ?? null,
    },
    owed: owed && payment
      ? { ownUnsentCents: owed.ownCents, owedCents: owed.owedCents, matchedStripeRefundIds: (cardRefundsAttributedByOperation(payment).get(operation.id) ?? []).map((refund) => refund.stripeRefundId) }
      : null,
    // Reported as the row reads, with no status gate or floor (`getPaymentNetOfRefundsCents`), so drift shows.
    payment: payment ? { amountCents: payment.amountCents, refundedAmountCents: payment.refundedAmountCents, holdsCents: getPaymentNetOfRefundsCents(payment) } : null,
    charges,
  };
}

type RepairReportFacts = Pick<DeadCardRefundRepairReport, "row" | "owed" | "payment" | "charges">;
const EMPTY_FACTS: RepairReportFacts = { row: null, owed: null, payment: null, charges: [] };

/** What the two writing procedures would say of a row, for procedure C's report. Xero is not read by a report. */
function describeForReport(facts: RepairFacts, report: ReturnType<typeof reportFacts>, legacySplit: readonly string[]): string[] {
  const lines: string[] = [];
  const { row } = report;
  if (!row.givenUp) lines.push(row.status === "SUCCEEDED" ? "This card refund is closed." : "This card refund has not been given up on: it is not waiting for anyone.");
  if (row.kind === "organiser-child") {
    lines.push("A refund out of the group organiser's card payment. Its own row's buttons settle it. A refund on the organiser's card that cannot be told apart from this one is matched by hand until issue #4361 stage 3 ships: compare the Stripe refunds below with the group's rows.");
  } else if (row.kind === "legacy-group") {
    lines.push("An old whole-group refund.", ...legacySplit);
  } else if (row.kind === "not-a-card-refund") {
    lines.push("Not a card refund Stuck States lists.");
  } else if (row.givenUp) {
    const describe = (name: string, decision: RepairDecision) =>
      decision.kind === "write" ? `Procedure ${name} would: ${decision.says.join(" ")}` : decision.kind === "nothing" ? `Procedure ${name}: ${decision.reason}` : `Procedure ${name} would refuse: ${decision.reasons.join(" ")}`;
    lines.push(describe("A", planOwedShrink(facts)), describe("B (before its Xero dry run)", planNothingOwedClose(facts, [])));
  }
  for (const charge of report.charges) for (const difference of charge.differences) lines.push(`Charge ${charge.paymentTransactionId}: ${difference}`);
  return lines;
}

/**
 * What "Paid another way" would do with an old whole-group refund (#5631), asked in the close's own order: what Stripe
 * holds on the organiser's card first (`classifyLegacyGroupIntentRefunds`), and only then the close's own planner.
 */
async function describeLegacySplit(operation: DeadCardRefundOperation, stripe: StripeReading): Promise<string[]> {
  if (deadCardRefundRowKind(operation) !== "legacy-group" || operation.status === "SUCCEEDED") return [];
  const settlement = await prisma.groupBookingSettlement.findUnique({
    where: { id: groupSettlementIdForRefundRecoveryKey(operation.idempotencyKey) },
    select: { id: true, status: true, stripePaymentIntentId: true, refundPlan: true },
  });
  const listed = stripe.get(operation.paymentIntentId);
  if (!listed) return ["Paid another way reads Stripe first, and Stripe's refunds on the organiser's card could not be read, so this report cannot say what it would record."];
  const totalCents = legacyRefundPlanTotalCents(settlement?.refundPlan);
  const held = classifyLegacyGroupIntentRefunds(listed, totalCents);
  if (held === "other") return ["Stripe holds another refund on the organiser's card, listed below, so Paid another way refuses and writes nothing. Compare it with the group's rows: it may already have paid some of this refund."];
  if (!settlement || totalCents === 0) return ["Its group payment has nothing left to send back."];
  const bySavedSplit = `on each joiner the group's cancellation cancelled, by the saved split, and pays nobody again. It records nothing for a booking that is gone, not cancelled or cancelled by its own member, and only the ledger line for one whose payment already shows another refund, so check the saved split against the bookings first: ${[...deserializeRefundPlan(settlement.refundPlan)].map(([bookingId, cents]) => `booking ${bookingId} ${money(cents)}`).join("; ")}.`;
  if (held === "match") return [`Stripe already holds this refund. Paid another way on its own row records it ${bySavedSplit}`];
  if (settlement.status === PaymentStatus.REFUNDED || settlement.status === PaymentStatus.PARTIALLY_REFUNDED) {
    return [`Its group payment already reads as refunded, so nothing is left to send back. Paid another way on its own row finishes any refund record still missing ${bySavedSplit}`];
  }
  if (legacyGroupSettlementRefundUnsentCents(settlement) === 0) return ["Its group payment has nothing left to send back."];
  const split = await planLegacyGroupRefundSplit(prisma, settlement, { lock: false });
  switch (split.kind) {
    case "saved":
      return ["Its saved split still matches its bookings, so Paid another way on its own row records a bank payment as saved."];
    case "divided":
      return [
        `Its saved split no longer matches its bookings. Paid another way on its own row divides a bank payment by what each booking is worth now: ${split.division.joiners.map((joiner) => `booking ${joiner.bookingId} ${money(joiner.shareCents)} (worth ${money(joiner.valueCents)})`).join("; ")}.`,
      ];
    case "group-cancelling":
      return ["The group's cancellation has not finished with one of its bookings yet. Wait until every booking shows as cancelled."];
    case "refused":
      return [`Its saved split no longer matches its bookings and the refund cannot be divided between them: ${split.reason}. Take this report to the club's owner.`];
  }
}

/** PROCEDURE C: read and report. No lock, no write. */
async function reportOnly(operation: DeadCardRefundOperation, stripe: StripeReading, base: Pick<DeadCardRefundRepairReport, "operationId" | "procedure" | "mode">): Promise<DeadCardRefundRepairReport> {
  const payment = await prisma.payment.findUnique({ where: { id: operation.paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  const charges = await prisma.paymentTransaction.findMany({ where: { paymentId: operation.paymentId }, select: REPAIR_CHARGE_SELECT, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
  const facts = reportFacts(operation, payment, payment ? repairChargeFacts(payment, charges, stripe) : []);
  const messages: string[] = [];
  if (!payment) messages.push("This card refund's payment was not found.");
  else if (payment.bookingId !== operation.bookingId) messages.push(`This card refund is recorded against booking ${operation.bookingId} and its payment belongs to booking ${payment.bookingId}. No writer makes that: take this report to the club's owner.`);
  if (payment) messages.push(...describeForReport({ operation, payment, charges: facts.charges }, facts, await describeLegacySplit(operation, stripe)));
  // A group refund names the organiser's card payment, which is not a charge of the row's own payment: list what Stripe holds on it.
  if (!charges.some((charge) => charge.stripePaymentIntentId === operation.paymentIntentId)) {
    const listed = stripe.get(operation.paymentIntentId);
    const recorded = new Set((await prisma.paymentRefund.findMany({ where: { stripeRefundId: { in: (listed ?? []).map((refund) => refund.id) } }, select: { stripeRefundId: true } })).map((refund) => refund.stripeRefundId));
    messages.push(listed
      ? `Stripe refunds on ${operation.paymentIntentId}: ${listed.map((refund) => `${refund.id} ${money(refund.amount)} ${refund.status ?? "unknown"}${recorded.has(refund.id) ? "" : " (not recorded in the app)"}`).join("; ") || "none"}.`
      : `Stripe's refunds on ${operation.paymentIntentId} could not be read.`);
  }
  return { ...base, outcome: "report-only", messages, next: null, change: null, ...facts };
}

/**
 * The given-up card refunds of one booking, oldest first: how a developer finds
 * the id a procedure takes. Stuck States names the booking, never the refund's
 * id. Read only.
 */
export async function givenUpCardRefundsOfBooking(bookingId: string): Promise<{ operationId: string; type: string; amountCents: number; raisedAt: Date }[]> {
  const rows = await prisma.paymentRecoveryOperation.findMany({
    where: { ...deadCardRefundOperationWhere, bookingId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, type: true, amountCents: true, createdAt: true },
  });
  return rows.map((row) => ({ operationId: row.id, type: row.type, amountCents: row.amountCents, raisedAt: row.createdAt }));
}

/** Run one procedure on one dead card refund. See the module comment. */
export async function repairDeadCardRefund(input: DeadCardRefundRepairInput): Promise<DeadCardRefundRepairReport> {
  const { operationId, procedure } = input;
  const apply = input.apply === true;
  const note = input.note?.trim() ?? "";
  if (procedure === "C" && apply) throw new Error("Procedure C only reports. It never writes, so it takes no --apply.");
  const acknowledgeOtherRefundsCents = input.acknowledgeOtherRefundsCents ?? null;
  if (acknowledgeOtherRefundsCents !== null && procedure !== "A") throw new Error("--acknowledge-other-refunds is for procedure A only.");
  if (acknowledgeOtherRefundsCents !== null && !(Number.isSafeInteger(acknowledgeOtherRefundsCents) && acknowledgeOtherRefundsCents >= 0)) {
    throw new Error("--acknowledge-other-refunds takes a whole number of cents, 0 or more.");
  }
  if (apply && note === "") throw new Error("Say why this repair is being applied: --note is required with --apply.");
  const actorMemberId = input.actorMemberId?.trim() ?? "";
  if (apply && actorMemberId === "") throw new Error("Say who is applying this repair: --actor <member id> is required with --apply.");
  // The audit row's actor is a real member, checked before anything is read or locked (as the other repair tools do).
  if (apply && !(await prisma.member.findUnique({ where: { id: actorMemberId }, select: { id: true } }))) {
    throw new Error(`No member has id ${actorMemberId}: --actor must name a real member, so the repair was not started.`);
  }
  const base = { operationId, procedure, mode: apply ? ("apply" as const) : ("dry-run" as const) };
  const refused = (messages: string[], facts: RepairReportFacts = EMPTY_FACTS): DeadCardRefundRepairReport => ({ ...base, outcome: "refused", messages, next: null, change: null, ...facts });

  const row = await prisma.paymentRecoveryOperation.findUnique({ where: { id: operationId }, select: DEAD_CARD_REFUND_OPERATION_SELECT });
  if (!row) return refused(["Card refund not found."]);
  // Stripe first, outside every transaction (`INV-PAY-145`'s bounded read): every card charge of the row's payment, and the intent the row names.
  const cardCharges = await prisma.paymentTransaction.findMany({
    where: { paymentId: row.paymentId, source: PaymentSource.STRIPE, stripePaymentIntentId: { not: null } },
    select: { stripePaymentIntentId: true },
    orderBy: [...LEDGER_ROWS_OLDEST_FIRST],
  });
  const stripe = await readStripe(
    [...cardCharges.flatMap((charge) => (charge.stripePaymentIntentId ? [charge.stripePaymentIntentId] : [])), row.paymentIntentId],
    input.dependencies?.listStripeRefunds ?? (async (intent) => listRefundsOnCardCharge(intent)),
  );
  if (procedure === "C") return reportOnly(row, stripe, base);
  // `INV-LOCK-004`: the journal's posting context is read before the transaction, as "Paid another way" reads it.
  const journal = await resolveBookingMoneyPostingContext({ zone: await readClubTimeZoneOutsideRequest() });
  const xeroFindings = procedure === "B"
    ? await (input.dependencies?.readXeroFindings ?? readXeroDryRunFindings)(row.bookingId).catch((error: unknown) => [`The Xero dry run could not be read (${error instanceof Error ? error.message : String(error)}).`])
    : [];

  try {
    const report = await prisma.$transaction(async (tx) => {
      const { operation, payment, booking } = await lockDeadCardRefundRow(tx, operationId, REFUSALS);
      const charges = await tx.paymentTransaction.findMany({ where: { paymentId: payment.id }, select: REPAIR_CHARGE_SELECT, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
      const facts = reportFacts(operation, payment, repairChargeFacts(payment, charges, stripe));
      const repairFacts: RepairFacts = { operation, payment, charges: facts.charges };
      const decision = procedure === "A" ? planOwedShrink(repairFacts, { acknowledgeOtherRefundsCents }) : planNothingOwedClose(repairFacts, xeroFindings);
      if (decision.kind === "refuse") return refused(decision.reasons, facts);
      if (decision.kind === "nothing") return { ...base, outcome: "nothing-to-do" as const, messages: [decision.reason], next: decision.next, change: null, ...facts };
      const { change } = decision;
      // Review finding 1: the row's debt in the member-money journal loses what the row does, decided here before any write.
      const debt = await planDeadCardRefundDebtLowering(tx, journal, {
        row: operation,
        explainedBy: change.kind === "owed-lowered" ? change.explainedByStripeRefundIds : ["closed"],
        cents: change.journalCents,
        actorMemberId,
        reason: change.kind === "owed-lowered"
          ? "Developer's repair (#5268): a dead card refund lowered to what its charge holds; the rest already went back to the card"
          : "Developer's repair (#5268): a dead card refund closed with nothing owed",
      });
      if (debt.kind === "refuse") return refused([debt.reason], facts);
      const written = { ...base, messages: [...decision.says, journalSentence(debt)], next: decision.next, change, ...facts };
      if (!apply) return { ...written, outcome: "would-write" as const };

      // The dead row's one claim (`deadRowClaimWhere`); A also on the amount it read, which its new amount is worked out from, so one that moved since is never written over.
      const claim: Prisma.PaymentRecoveryOperationUpdateManyArgs =
        change.kind === "owed-lowered"
          ? {
              where: { ...deadRowClaimWhere(operation), amountCents: change.fromAmountCents },
              data: { amountCents: change.toAmountCents, allocationPlan: change.toAllocationPlan ? (change.toAllocationPlan as unknown as Prisma.InputJsonValue) : Prisma.DbNull },
            }
          : {
              where: deadRowClaimWhere(operation),
              data: { status: PaymentRecoveryOperationStatus.SUCCEEDED, succeededAt: new Date(), nextRetryAt: null, processingStartedAt: null, lastError: DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER },
            };
      const claimed = await tx.paymentRecoveryOperation.updateMany(claim);
      if (claimed.count === 0) throw new DeadCardRefundActionError(DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING, 409);
      // After the claim, under the same locks it was decided under: a lost claim posts nothing.
      if (debt.kind === "lower") await debt.post();
      await createAuditLog(
        {
          action: change.kind === "owed-lowered" ? "booking-payment.card-refund.developer-repair-owed-lowered" : "booking-payment.card-refund.developer-repair-closed",
          memberId: actorMemberId,
          actorMemberId,
          subjectMemberId: bookingOwner(booking).memberId,
          targetId: operation.bookingId,
          entityType: "PaymentRecoveryOperation",
          entityId: operation.id,
          category: "payment",
          severity: "critical",
          outcome: "success",
          summary: change.kind === "owed-lowered"
            ? `A developer's repair lowered a card refund Stripe gave up on from ${money(change.fromAmountCents)} to ${money(change.toAmountCents)}: the rest already went back to the card. No money moved.`
            : "A developer's repair closed a card refund Stripe gave up on: nothing was owed and Stripe agreed with the app. No money moved.",
          details: note,
          metadata: {
            operationId: operation.id, bookingId: operation.bookingId, paymentId: payment.id, operationType: operation.type, procedure, change, owed: facts.owed, charges: facts.charges,
            journal: debt.kind === "lower" ? { obligationKey: debt.obligationKey, eventKey: debt.eventKey, openCents: debt.openCents, loweredCents: debt.cents } : null,
            // Procedure A only (review item 6): the share of the gap the developer acknowledged, as checked under the locks.
            ...(change.kind === "owed-lowered" ? { acknowledgedOtherRefundsCents: acknowledgeOtherRefundsCents } : {}),
          },
        },
        tx,
      );
      return { ...written, outcome: "written" as const };
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
    if (report.outcome === "written") await recountAfterCardReturn(row.paymentId, "card-refund-repair"); // #5466
    return report;
  } catch (error) {
    if (!(error instanceof DeadCardRefundActionError)) throw error;
    // A row a repair or a button already closed: a second run has nothing to write.
    if (error.message === DEAD_CARD_REFUND_CLOSED) return { ...base, outcome: "nothing-to-do", messages: [error.message], next: null, change: null, ...EMPTY_FACTS };
    return refused([error.message]);
  }
}
