import "server-only";

import { PaymentRecoveryOperationStatus, PaymentSource, Prisma } from "@prisma/client";

import { createAuditLog } from "@/lib/audit";
import { bookingOwner } from "@/lib/booking-owner";
import { getPaymentNetOfRefundsCents, getRemainingRefundableCents } from "@/lib/booking-payment-state";
import {
  DEAD_CARD_REFUND_CHANGED_WHILE_SETTLING,
  DEAD_CARD_REFUND_CLOSED,
  DEAD_CARD_REFUND_OPERATION_SELECT,
  DEAD_CARD_REFUND_PAYMENT_SELECT,
  DeadCardRefundActionError,
  deadCardRefundStillOwed,
  laterStripeRefundsCovering,
  paidAnotherWayRefusal,
  supersededCloseFillsItsCharge,
  type DeadCardRefundOperation,
  type DeadCardRefundPayment,
  type DeadCardRefundStillOwed,
  deadCardRefundOperationWhere,
  deadCardRefundRowKind,
  type DeadCardRefundRowKind,
} from "@/lib/card-refund-dead-row";
import { deadRowClaimWhere, lockDeadCardRefundRow, type DeadCardRefundRowRefusals } from "@/lib/card-refund-dead-row-lock";
import {
  DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
  DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER,
  deadCardRefundRepairPointer,
  type DeadCardRefundRepairProcedure,
} from "@/lib/card-refund-repair-copy";
import { listRefundsOnCardCharge } from "@/lib/card-refund-stripe-refunds";
import { getClubFormat } from "@/lib/club-format-settings";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { planDeadCardRefundDebtLowering, resolveBookingMoneyPostingContext, type CardRefundRepairDebtLowering } from "@/lib/member-money/doors";
import {
  cardRefundOperationUnmadeCents,
  cardRefundsAttributedByOperation,
  openCardRefundOwedByOperation,
  parseRefundAllocationPlan,
} from "@/lib/open-card-refund-owed";
import { LEDGER_ROWS_OLDEST_FIRST } from "@/lib/payment-ledger-order";
import { isPaymentRecoveryOperationExhausted } from "@/lib/payment-recovery-constants";
import { isCapturedTransactionStatus, isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { prisma } from "@/lib/prisma";
import { formatCentsPlain } from "@/lib/utils";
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

/** A refund as Stripe lists it for a charge: what the repair compares with the app's record. */
export interface RepairStripeRefund {
  id: string;
  amount: number;
  status?: string | null;
}

/** One charge of the row's payment, with what the app and Stripe each hold on it. */
export interface RepairChargeFacts {
  paymentTransactionId: string;
  paymentIntentId: string | null;
  /** A captured charge (`isCapturedTransactionStatus`): one that took money. */
  captured: boolean;
  amountCents: number;
  refundedAmountCents: number;
  heldCents: number;
  /** The card refunds the app counts on this charge. */
  appRefunds: { stripeRefundId: string; amountCents: number }[];
  /** The refunds Stripe counts on it; null where Stripe was not asked (not a card charge) or could not be read. */
  stripeRefunds: { stripeRefundId: string; amountCents: number }[] | null;
  /** Each way the two disagree, in a sentence. Empty when they agree. */
  differences: string[];
}

export type DeadCardRefundRepairOutcome = "report-only" | "would-write" | "written" | "nothing-to-do" | "refused";

export type DeadCardRefundRepairChange =
  | {
      kind: "owed-lowered";
      fromAmountCents: number;
      toAmountCents: number;
      gapCents: number;
      /** The stored plan before and after (`loweredRow`); null for a row with none. */
      fromAllocationPlan: RefundAllocationSlice[] | null;
      toAllocationPlan: RefundAllocationSlice[] | null;
      explainedByStripeRefundIds: string[];
      /** The gap's refunds, with the card refund the app gives each to (review finding 3). */
      gapRefunds: GapRefund[];
      /** Up to how much of the gap paid other card refunds, acknowledged with `--acknowledge-other-refunds`; 0 for none. */
      acknowledgedOwedElsewhereCents: number;
      /** How much less the row has to make: what leaves its debt in the member-money journal, where the debt is there. */
      journalCents: number;
    }
  | { kind: "closed"; journalCents: number };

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
   * Procedure A only: the developer has checked that part of the gap went back
   * as refunds the app gives to other card refund rows, and that the member
   * will be refunded that much from the booking in the ordinary way. Without
   * it, such a gap is refused. Kept on the audit row.
   */
  acknowledgeOtherRefunds?: boolean;
  dependencies?: {
    /** Stripe's refunds on one card charge; throws where Stripe cannot be read in full. */
    listStripeRefunds?: (paymentIntentId: string) => Promise<RepairStripeRefund[]>;
    /** What the booking's Xero dry run found that is not just information, a sentence each. */
    readXeroFindings?: (bookingId: string) => Promise<string[]>;
  };
}

const money = (cents: number) => formatCentsPlain(cents);
const sum = (rows: ReadonlyArray<{ amountCents: number }>) => rows.reduce((total, row) => total + row.amountCents, 0);

/** What the repair says when the row is not one it may write (`lockDeadCardRefundRow`). */
const REFUSALS: DeadCardRefundRowRefusals = {
  notOwedKind: "This is a group refund or not a card refund, which the repair does not write. Run procedure C for its report.",
  organiserChild:
    "This refund comes out of the group organiser's card payment: its own row's buttons settle it, and the repair does not write it. Run procedure C for its report.",
  closed: DEAD_CARD_REFUND_CLOSED,
  notGivenUp: "This card refund is still being retried or was put back to try the card again, so there is nothing to repair yet.",
  otherBooking: DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL,
};

const REPAIR_CHARGE_SELECT = {
  id: true,
  paymentId: true,
  source: true,
  stripePaymentIntentId: true,
  status: true,
  amountCents: true,
  refundedAmountCents: true,
} as const satisfies Prisma.PaymentTransactionSelect;

type RepairCharge = Prisma.PaymentTransactionGetPayload<{ select: typeof REPAIR_CHARGE_SELECT }>;

/** Stripe's refunds by card charge: null where the read failed. */
type StripeReading = ReadonlyMap<string, RepairStripeRefund[] | null>;

/**
 * Each way Stripe's counted refunds on one charge differ from the card refunds
 * the app counts on it. Counted is `isRecordedRefundStatus` on both sides, so a
 * refund Stripe failed and the app still counts is a difference. Pure.
 */
export function stripeAppRefundDifferences(
  app: ReadonlyArray<{ stripeRefundId: string; amountCents: number }>,
  stripe: ReadonlyArray<{ stripeRefundId: string; amountCents: number }>,
): string[] {
  const differences: string[] = [];
  for (const refund of stripe) {
    const recorded = app.find((each) => each.stripeRefundId === refund.stripeRefundId);
    if (!recorded) {
      differences.push(`Stripe holds refund ${refund.stripeRefundId} of ${money(refund.amountCents)} on this charge and the app has not recorded it.`);
    } else if (recorded.amountCents !== refund.amountCents) {
      differences.push(
        `Refund ${refund.stripeRefundId} is ${money(refund.amountCents)} at Stripe and ${money(recorded.amountCents)} in the app.`,
      );
    }
  }
  for (const refund of app) {
    if (!stripe.some((each) => each.stripeRefundId === refund.stripeRefundId)) {
      differences.push(
        `The app counts refund ${refund.stripeRefundId} of ${money(refund.amountCents)} on this charge and Stripe does not hold it as a refund that went back.`,
      );
    }
  }
  return differences;
}

/** The charges of one payment as the repair reports them. Pure. */
export function repairChargeFacts(
  payment: Pick<DeadCardRefundPayment, "refunds">,
  charges: ReadonlyArray<RepairCharge>,
  stripe: StripeReading,
): RepairChargeFacts[] {
  return charges.map((charge) => {
    const appRefunds = payment.refunds
      .filter((refund) => refund.paymentTransactionId === charge.id && isRecordedRefundStatus(refund.status))
      .map(({ stripeRefundId, amountCents }) => ({ stripeRefundId, amountCents }));
    const isCard = charge.source === PaymentSource.STRIPE && !!charge.stripePaymentIntentId;
    const listed = isCard ? (stripe.get(charge.stripePaymentIntentId ?? "") ?? null) : null;
    const stripeRefunds =
      listed?.filter((refund) => isRecordedRefundStatus(refund.status ?? "unknown")).map((refund) => ({ stripeRefundId: refund.id, amountCents: refund.amount })) ?? null;
    const differences = stripeRefunds
      ? stripeAppRefundDifferences(appRefunds, stripeRefunds)
      : isCard
        ? ["Stripe's refunds on this charge could not be read."]
        : appRefunds.length > 0
          ? ["Card refunds are recorded on this charge and it is not a card charge."]
          : [];
    return {
      paymentTransactionId: charge.id,
      paymentIntentId: charge.stripePaymentIntentId,
      captured: isCapturedTransactionStatus(charge.status),
      amountCents: charge.amountCents,
      refundedAmountCents: charge.refundedAmountCents,
      heldCents: charge.amountCents - charge.refundedAmountCents,
      appRefunds,
      stripeRefunds,
      differences,
    };
  });
}

/** What a procedure decided, before anything is written. */
export type RepairDecision =
  | { kind: "refuse"; reasons: string[] }
  | { kind: "nothing"; reason: string; next: string | null }
  | { kind: "write"; change: DeadCardRefundRepairChange; says: string[]; next: string };

const refuse = (...reasons: string[]): RepairDecision => ({ kind: "refuse", reasons });
const OWNER = "The repair writes nothing for it: run procedure C and take its report to the club's owner.";

/** What `planOwedShrink` and `planNothingOwedClose` read: the row, its payment and its charges, as read under the locks. */
export interface RepairFacts {
  operation: DeadCardRefundOperation;
  payment: DeadCardRefundPayment;
  charges: RepairChargeFacts[];
}

/** A refund already on the superseded charge that is not the row's own, and the row the app gives it to, if any. */
export interface GapRefund {
  stripeRefundId: string;
  amountCents: number;
  /** The other card refund row the attribution gives it to (`cardRefundsAttributedByOperation`); null for none. */
  attributedToOperationId: string | null;
}

/** Options a procedure decides with. */
export interface RepairOptions {
  /** `--acknowledge-other-refunds`: see `DeadCardRefundRepairInput.acknowledgeOtherRefunds`. */
  acknowledgeOtherRefunds?: boolean;
}

/**
 * The row with its owed amount lowered by `gapCents`, as procedure A writes it.
 * A row with no stored plan has only its amount lowered. A stored plan is
 * lowered only where it has exactly one unsent slice, on the row's own charge,
 * that never failed later: that slice is lowered by the gap too (and dropped
 * at nothing), so its unsent figure falls by exactly the gap. Null where the
 * plan is any other shape. Pure.
 */
export function loweredRow(operation: Pick<DeadCardRefundOperation, "amountCents" | "allocationPlan" | "paymentTransactionId">, gapCents: number): { amountCents: number; allocationPlan: RefundAllocationSlice[] | null } | null {
  const plan = parseRefundAllocationPlan(operation.allocationPlan);
  if (!plan) return { amountCents: operation.amountCents - gapCents, allocationPlan: null };
  const unsent = plan.filter((slice) => !slice.madeRefundId);
  const [slice] = unsent;
  if (unsent.length !== 1 || !slice || slice.paymentTransactionId !== operation.paymentTransactionId || (slice.failedRefundIds?.length ?? 0) > 0 || slice.amountCents < gapCents) return null;
  const lowered = plan.flatMap((each) => (each !== slice ? [each] : each.amountCents === gapCents ? [] : [{ ...each, amountCents: each.amountCents - gapCents }]));
  return { amountCents: operation.amountCents - gapCents, allocationPlan: lowered.length > 0 ? lowered : null };
}

/**
 * PROCEDURE A, decided. Pure: no read, no write.
 *
 * The gap is what the row still has to send less what its charge still holds.
 * It is repaired only where it is fully explained and nothing else is odd:
 * - a superseded payment's refund, with no stored plan or a plan `loweredRow`
 *   can lower exactly (one unsent slice on its own charge);
 * - its charge is on its own payment and is the intent the row names;
 * - the charge, not only the payment, holds less than the row has to send
 *   (where only the payment does, money owed back another way is counted
 *   first, and only a person can tell which debt is the same money: C reports);
 * - the app's card refunds on that charge are exactly Stripe's, and add up to
 *   the charge's refunded total, so every cent missing from the charge went
 *   back to the member's card and nothing went back another way;
 * - the row asks for no more than its charge took;
 * - no refund on the charge failed later and is still to go back
 *   (`paidAnotherWayRefusal`);
 * - afterwards the row owes exactly what its charge holds
 *   (`supersededCloseFillsItsCharge`), or nothing where the charge holds
 *   nothing, and no refund moves to another row and no other row's owed
 *   figure moves;
 * - (review finding 3) no refund in the gap is one the app gives to another
 *   card refund row, unless the developer acknowledges it
 *   (`acknowledgeOtherRefunds`): such a refund paid that row's debt, not this
 *   one, so the member is still owed up to that much from the booking.
 * So card refunds on the charge plus a later bank close can never add up to
 * more than the charge took.
 */
export function planOwedShrink({ operation, payment, charges }: RepairFacts, options: RepairOptions = {}): RepairDecision {
  if (operation.type !== "REFUND_SUPERSEDED_PAYMENT") {
    return refuse("Procedure A is only for a superseded payment's refund, and this is not one. Its row's buttons settle it, or procedure B where nothing is owed.");
  }
  const charge = charges.find((each) => each.paymentTransactionId === operation.paymentTransactionId);
  if (!charge || charge.paymentIntentId !== operation.paymentIntentId) {
    return refuse(`This refund's charge is not on its own payment, or is not the card payment the refund names. ${OWNER}`);
  }
  const owed = deadCardRefundStillOwed(payment, operation.id);
  const sized = { paymentId: payment.id, amountCents: charge.amountCents, refundedAmountCents: charge.refundedAmountCents };
  if (supersededCloseFillsItsCharge(sized, payment.id, owed)) {
    return { kind: "nothing", reason: `Nothing to repair: this refund owes ${money(owed.ownCents)} and its charge holds exactly that.`, next: "Close it with Paid another way on its row in Stuck States." };
  }
  if (owed.ownCents === 0) {
    return { kind: "nothing", reason: "Nothing to lower: this refund has nothing of its own left to send.", next: nothingOwedNext(payment, operation) };
  }
  const gapCents = owed.ownCents - charge.heldCents;
  if (gapCents <= 0) return refuse(paymentShortReport(owed, charge.heldCents));
  const lowered = loweredRow(operation, gapCents);
  if (!lowered) {
    return refuse(`This refund keeps a stored plan that is not one unsent slice on its own charge, so the repair cannot lower it exactly. ${OWNER}`);
  }
  const bankCloseRefusal = paidAnotherWayRefusal(payment, operation, owed, charges.map((each) => ({ id: each.paymentTransactionId, amountCents: each.amountCents, refundedAmountCents: each.refundedAmountCents })));
  if (bankCloseRefusal) return refuse(bankCloseRefusal);
  if (charge.differences.length > 0) {
    return refuse("Stripe and the app do not agree on the refunds on this refund's charge, so the gap is not explained:", ...charge.differences);
  }
  const recordedCents = sum(charge.appRefunds);
  if (charge.refundedAmountCents !== recordedCents) {
    return refuse(
      `The charge reads ${money(charge.refundedAmountCents)} refunded and the card refunds recorded on it add up to ${money(recordedCents)}, so part of it went back another way than the card. ${OWNER}`,
    );
  }
  if (operation.amountCents > charge.amountCents) {
    return refuse(`This refund asks for ${money(operation.amountCents)}, more than the ${money(charge.amountCents)} its charge took. ${OWNER}`);
  }
  const attributed = refundAttribution(payment);
  const gapRefunds: GapRefund[] = charge.appRefunds
    .filter((refund) => attributed.get(refund.stripeRefundId) !== operation.id)
    .map((refund) => ({ ...refund, attributedToOperationId: attributed.get(refund.stripeRefundId) ?? null }));
  const asWritten = { amountCents: lowered.amountCents, allocationPlan: lowered.allocationPlan as unknown as Prisma.JsonValue };
  const after = { ...payment, recoveryOperations: payment.recoveryOperations.map((row) => (row.id === operation.id ? { ...row, ...asWritten } : row)) };
  const owedAfter = deadCardRefundStillOwed(after, operation.id);
  const closes = charge.heldCents === 0 ? owedAfter.ownCents === 0 : supersededCloseFillsItsCharge(sized, payment.id, owedAfter);
  const before = openCardRefundOwedByOperation(payment);
  const othersMoved = [...openCardRefundOwedByOperation(after)].some(([id, cents]) => id !== operation.id && before.get(id) !== cents);
  const attributionMoved = !sameAttribution(attributed, refundAttribution(after));
  if (lowered.amountCents < 0 || !closes || othersMoved || attributionMoved) {
    return refuse(`Lowering this refund to ${money(lowered.amountCents)} would not leave it owing exactly what its charge holds, or would move a refund or another refund's owed figure. ${OWNER}`);
  }
  const split = gapSplit(gapRefunds);
  const otherRowCents = sum(gapRefunds.filter((refund) => refund.attributedToOperationId !== null));
  const owedElsewhereCents = Math.min(gapCents, otherRowCents);
  if (owedElsewhereCents > 0 && !options.acknowledgeOtherRefunds) {
    return refuse(
      `Up to ${money(owedElsewhereCents)} of the ${money(gapCents)} gap went back as refunds the app gives to other card refunds on this booking, so it paid those, not this one, and the member may still be owed it.`,
      ...split,
      `Check the booking: compare what its payment still holds with its price. If the member is owed it, refund that much from the booking in the ordinary way, then run procedure A again with --acknowledge-other-refunds. Otherwise run it with --acknowledge-other-refunds once you have confirmed nothing more is owed.`,
    );
  }
  return {
    kind: "write",
    change: {
      kind: "owed-lowered",
      fromAmountCents: operation.amountCents,
      toAmountCents: lowered.amountCents,
      gapCents,
      fromAllocationPlan: parseRefundAllocationPlan(operation.allocationPlan),
      toAllocationPlan: lowered.allocationPlan,
      explainedByStripeRefundIds: gapRefunds.map((refund) => refund.stripeRefundId),
      gapRefunds,
      acknowledgedOwedElsewhereCents: owedElsewhereCents,
      journalCents: cardRefundOperationUnmadeCents(operation) - cardRefundOperationUnmadeCents(lowered),
    },
    says: [
      `Lower this refund from ${money(operation.amountCents)} to ${money(lowered.amountCents)}: ${money(gapCents)} of it already went back to the card on its charge, and the charge still holds ${money(charge.heldCents)}. No money moves and Xero is not written.`,
      ...split,
      gapCheck(gapCents, owedElsewhereCents),
    ],
    next: charge.heldCents === 0
      ? `Nothing is left to pay back on this charge. ${nothingOwedNext(after, operation)}`
      : `Pay the member ${money(charge.heldCents)} if they have not been paid, then close the row with Paid another way in Stuck States. That close records the payment and its Xero entries.`,
  };
}

/** Each recorded card refund on the payment, to the row the attribution gives it to. */
function refundAttribution(payment: DeadCardRefundPayment): Map<string, string> {
  const byRefund = new Map<string, string>();
  for (const [operationId, refunds] of cardRefundsAttributedByOperation(payment)) for (const refund of refunds) byRefund.set(refund.stripeRefundId, operationId);
  return byRefund;
}

function sameAttribution(left: ReadonlyMap<string, string>, right: ReadonlyMap<string, string>): boolean {
  return left.size === right.size && [...left].every(([refund, operationId]) => right.get(refund) === operationId);
}

/** The gap's refunds, a sentence each: which the app gives to another card refund, and which to none. */
function gapSplit(gapRefunds: ReadonlyArray<GapRefund>): string[] {
  const other = gapRefunds.filter((refund) => refund.attributedToOperationId !== null);
  const none = gapRefunds.filter((refund) => refund.attributedToOperationId === null);
  const list = (rows: ReadonlyArray<GapRefund>) => rows.map((refund) => `${refund.stripeRefundId} ${money(refund.amountCents)}${refund.attributedToOperationId ? ` (card refund ${refund.attributedToOperationId})` : ""}`).join(", ");
  return [
    other.length > 0 ? `Given to other card refunds on this booking: ${list(other)}, ${money(sum(other))} in all.` : "Given to other card refunds on this booking: none.",
    none.length > 0 ? `Given to no card refund (a Stripe dashboard refund, or one older than the refund records): ${list(none)}, ${money(sum(none))} in all.` : "Given to no card refund: none.",
  ];
}

/**
 * What procedure A cannot decide, said in the dry run before anything is
 * written. Lowering the row counts the refunds already on its charge as part
 * of this refund. Where one was sent for another debt (an edit's price
 * decrease before #4879 kept other doors off a superseded charge), the member
 * is still owed that much out of the booking's other card payment, and only a
 * person comparing the booking with its price can tell.
 */
function gapCheck(gapCents: number, owedElsewhereCents: number): string {
  return owedElsewhereCents > 0
    ? `Acknowledged (--acknowledge-other-refunds): up to ${money(owedElsewhereCents)} of the gap paid other card refunds, and the member is refunded that much from the booking in the ordinary way if it is owed.`
    : `Before applying, check the ${money(gapCents)} that had already gone back: if it was sent for something else the member was owed (a price decrease after an edit, for example), the member is still owed that much. Compare what the booking's payment still holds with the booking's price, and refund any difference from the booking in the ordinary way.`;
}

/**
 * Review finding 2(b): the payment as a whole holds less than the row's own
 * unsent amount while its charge does not. Money owed back another way on the
 * booking (a hand-back, or another card refund on the payment) is counted
 * first, and the figures cannot say whether it is the same money as this
 * refund or which debt is too large. No procedure writes that; C reports it.
 */
function paymentShortReport(owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">, heldCents: number): string {
  return `This refund has ${money(owed.ownCents)} left to send and its charge still holds ${money(heldCents)}, so the charge is not what stops Paid another way: the payment as a whole holds less, so only ${money(owed.owedCents)} reads as owed. Money owed back another way on this booking (a hand-back, or another card refund on the payment) is counted first, and only a person can tell whether it is the same money as this refund. No procedure writes this: run procedure C and take its report to the club's owner.`;
}

/** What the repair does in the member-money journal, in a sentence (review finding 1). */
function journalSentence(debt: Exclude<CardRefundRepairDebtLowering, { kind: "refuse" }>): string {
  return debt.kind === "lower"
    ? `Member-money journal: the refund's debt (${debt.obligationKey}) has ${money(debt.openCents)} open and loses ${money(debt.cents)} with the row (refund payable to member receivable), so it still matches what the row has to send.`
    : "Member-money journal: this refund's debt is not in the journal, so nothing is posted there.";
}

/** Where a row with nothing of its own unsent goes next: its button, or procedure B. */
function nothingOwedNext(payment: DeadCardRefundPayment, operation: Pick<DeadCardRefundOperation, "id">): string {
  return laterStripeRefundsCovering(payment, operation.id).length > 0
    ? "Close it with Nothing left owed on its row in Stuck States."
    : `Close it with ${deadCardRefundRepairPointer("B")}.`;
}

/**
 * PROCEDURE B, decided. Pure: no read, no write. `xeroFindings` is what the
 * booking's Xero dry run found (read before the transaction).
 *
 * Closed only where nothing reads as owed and that is not an accident of the
 * figures: the row has nothing of its own unsent, or its payment holds nothing
 * at all (a $0 read only because money owed back by hand is taken off first is
 * refused). No Stripe refund is matched to the row ("Nothing left owed" closes
 * that one). Every card charge of the payment holds at Stripe exactly the
 * refunds the app counts, and no charge's refunded total is behind them. And
 * the Xero dry run has nothing to fix for the booking. Closing then changes no
 * money figure: an open row that owes nothing and a closed one read the same.
 */
export function planNothingOwedClose({ operation, payment, charges }: RepairFacts, xeroFindings: ReadonlyArray<string>): RepairDecision {
  const owed = deadCardRefundStillOwed(payment, operation.id);
  if (owed.owedCents !== 0) {
    return refuse(
      `${money(owed.owedCents)} is still owed on this card refund, so it cannot be closed with nothing owed. Settle it with the buttons on its row${operation.type === "REFUND_SUPERSEDED_PAYMENT" ? `, or run procedure A first if Paid another way refuses it` : ""}.`,
    );
  }
  const matched = laterStripeRefundsCovering(payment, operation.id);
  if (matched.length > 0) {
    return refuse(`Stripe refund ${matched.map((refund) => refund.stripeRefundId).join(", ")} is matched to this card refund: close it with Nothing left owed on its row in Stuck States. That needs no developer.`);
  }
  // The figure the owed cap itself reads (`openCardRefundOwedCents`): a $0 with this above nothing is not the cap's doing.
  const holdsCents = getRemainingRefundableCents(payment);
  if (owed.ownCents > 0 && holdsCents > 0) {
    return refuse(
      `This refund still has ${money(owed.ownCents)} of its own unsent and its payment still holds ${money(holdsCents)}. Nothing reads as owed only because money owed back by hand on the booking is counted first. Settle that first, then look at this row again.`,
    );
  }
  // The payment's $0 is trusted only where its captured charges agree: a refunded total drifted above theirs would hide money a charge still holds.
  const holdingCharges = charges.filter((charge) => charge.captured && charge.heldCents > 0);
  if (owed.ownCents > 0 && holdingCharges.length > 0) {
    return refuse(
      `This refund still has ${money(owed.ownCents)} of its own unsent, and its payment reads as holding nothing while ${holdingCharges.map((charge) => `charge ${charge.paymentTransactionId} holds ${money(charge.heldCents)}`).join(", ")}. ${OWNER}`,
    );
  }
  const reasons: string[] = [];
  const unplaced = payment.refunds.filter((refund) => isRecordedRefundStatus(refund.status) && !charges.some((charge) => charge.paymentTransactionId === refund.paymentTransactionId));
  if (unplaced.length > 0) reasons.push(`Card refund ${unplaced.map((refund) => refund.stripeRefundId).join(", ")} is recorded on this payment against no charge, so it cannot be checked with Stripe.`);
  for (const charge of charges) {
    for (const difference of charge.differences) reasons.push(`Charge ${charge.paymentTransactionId}: ${difference}`);
    if (charge.refundedAmountCents < sum(charge.appRefunds)) {
      reasons.push(`Charge ${charge.paymentTransactionId} reads ${money(charge.refundedAmountCents)} refunded, less than the ${money(sum(charge.appRefunds))} of card refunds recorded on it.`);
    }
  }
  reasons.push(...xeroFindings.map((finding) => `Xero dry run: ${finding}`));
  if (reasons.length > 0) return refuse("Stripe, the app and Xero do not all agree on this payment, so the row stays open:", ...reasons);
  return {
    kind: "write",
    change: { kind: "closed", journalCents: cardRefundOperationUnmadeCents(operation) },
    says: [`Close this card refund: nothing is owed on it, no Stripe refund is matched to it, Stripe holds exactly the refunds the app counts on its payment (${money(sum(charges.flatMap((charge) => charge.appRefunds)))}), and the Xero dry run has nothing to fix. No money moves and Xero is not written.`],
    next: "Nothing. The row leaves the Exhausted recovery operations count.",
  };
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
function describeForReport(facts: RepairFacts, report: ReturnType<typeof reportFacts>): string[] {
  const lines: string[] = [];
  const { row } = report;
  if (!row.givenUp) lines.push(row.status === "SUCCEEDED" ? "This card refund is closed." : "This card refund has not been given up on: it is not waiting for anyone.");
  if (row.kind === "organiser-child") {
    lines.push("A refund out of the group organiser's card payment. Its own row's buttons settle it. A refund on the organiser's card that cannot be told apart from this one is matched by hand until issue #4361 stage 3 ships: compare the Stripe refunds below with the group's rows.");
  } else if (row.kind === "legacy-group") {
    lines.push("An old whole-group refund. If its plan no longer matches its cancelled bookings, issue #5631 will divide it across them in proportion to each booking's current value. Until that ships nothing closes this row: keep this report for that issue.");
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

/** PROCEDURE C: read and report. No lock, no write. */
async function reportOnly(operation: DeadCardRefundOperation, stripe: StripeReading, base: Pick<DeadCardRefundRepairReport, "operationId" | "procedure" | "mode">): Promise<DeadCardRefundRepairReport> {
  const payment = await prisma.payment.findUnique({ where: { id: operation.paymentId }, select: DEAD_CARD_REFUND_PAYMENT_SELECT });
  const charges = await prisma.paymentTransaction.findMany({ where: { paymentId: operation.paymentId }, select: REPAIR_CHARGE_SELECT, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
  const facts = reportFacts(operation, payment, payment ? repairChargeFacts(payment, charges, stripe) : []);
  const messages: string[] = [];
  if (!payment) messages.push("This card refund's payment was not found.");
  else if (payment.bookingId !== operation.bookingId) messages.push(`This card refund is recorded against booking ${operation.bookingId} and its payment belongs to booking ${payment.bookingId}. No writer makes that: take this report to the club's owner.`);
  if (payment) messages.push(...describeForReport({ operation, payment, charges: facts.charges }, facts));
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
    return await prisma.$transaction(async (tx) => {
      const { operation, payment, booking } = await lockDeadCardRefundRow(tx, operationId, REFUSALS);
      const charges = await tx.paymentTransaction.findMany({ where: { paymentId: payment.id }, select: REPAIR_CHARGE_SELECT, orderBy: [...LEDGER_ROWS_OLDEST_FIRST] });
      const facts = reportFacts(operation, payment, repairChargeFacts(payment, charges, stripe));
      const repairFacts: RepairFacts = { operation, payment, charges: facts.charges };
      const decision = procedure === "A" ? planOwedShrink(repairFacts, { acknowledgeOtherRefunds: input.acknowledgeOtherRefunds === true }) : planNothingOwedClose(repairFacts, xeroFindings);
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
            acknowledgeOtherRefunds: input.acknowledgeOtherRefunds === true,
          },
        },
        tx,
      );
      return { ...written, outcome: "written" as const };
    }, LOCK1_HOLDER_TRANSACTION_BUDGET);
  } catch (error) {
    if (!(error instanceof DeadCardRefundActionError)) throw error;
    // A row a repair or a button already closed: a second run has nothing to write.
    if (error.message === DEAD_CARD_REFUND_CLOSED) return { ...base, outcome: "nothing-to-do", messages: [error.message], next: null, change: null, ...EMPTY_FACTS };
    return refused([error.message]);
  }
}
