import { PaymentSource, type Prisma } from "@prisma/client";

import {
  deadCardRefundStillOwed,
  laterStripeRefundsCovering,
  paidAnotherWayRefusal,
  supersededCloseFillsItsCharge,
  supersededCloseShortfall,
  type DeadCardRefundOperation,
  type DeadCardRefundPayment,
  type DeadCardRefundStillOwed,
} from "@/lib/card-refund-dead-row";
import { deadCardRefundRepairPointer } from "@/lib/card-refund-repair-copy";
import {
  cardRefundOperationUnmadeCents,
  cardRefundsAttributedByOperation,
  openCardRefundOwedByOperation,
  parseRefundAllocationPlan,
} from "@/lib/open-card-refund-owed";
import { getRemainingRefundableCents } from "@/lib/booking-payment-state";
import { isCapturedTransactionStatus, isRecordedRefundStatus } from "@/lib/payment-transaction-status";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { formatCentsPlain } from "@/lib/utils";

/**
 * #5268 (`INV-PAY-169`): WHAT THE DEVELOPER'S REPAIR DECIDES, before anything
 * is written. Pure: no read, no write, no lock. The charges as the repair
 * reads them beside Stripe (`repairChargeFacts`), procedure A
 * (`planOwedShrink`) and procedure B (`planNothingOwedClose`). The run, its
 * reads, locks, claim, journal step and audit row are
 * `card-refund-dead-row-repair.ts`; the rule is its module comment.
 */

/** A refund as Stripe lists it for a charge: what the repair compares with the app's record. */
export interface RepairStripeRefund {
  id: string;
  amount: number;
  status?: string | null;
  /** The joiner's key, where the app made the refund for one joiner (`classifyLegacyGroupIntentRefunds`). */
  metadata?: { organiserChildRefundKey?: string | null } | null;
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
      /** Up to how much of the gap paid other card refunds, acknowledged with `--acknowledge-other-refunds <cents>` at exactly this figure; 0 for none. */
      acknowledgedOwedElsewhereCents: number;
      /** How much less the row has to make: what leaves its debt in the member-money journal, where the debt is there. */
      journalCents: number;
    }
  | { kind: "closed"; journalCents: number };

export const money = (cents: number) => formatCentsPlain(cents);
export const sum = (rows: ReadonlyArray<{ amountCents: number }>) => rows.reduce((total, row) => total + row.amountCents, 0);

export const REPAIR_CHARGE_SELECT = {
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
export type StripeReading = ReadonlyMap<string, RepairStripeRefund[] | null>;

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
  /** `--acknowledge-other-refunds <cents>`: see `DeadCardRefundRepairInput.acknowledgeOtherRefundsCents`. Null or absent: none. */
  acknowledgeOtherRefundsCents?: number | null;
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
 * - the charge holds less than the row has to send, and the payment holds no
 *   less than the charge (`supersededCloseShortfall`: `charge-short` or
 *   `both-short`). Where the payment holds less than the charge, lowering the
 *   row to the charge would not settle it, and only a person can tell which
 *   figure is wrong: C reports it (#5656);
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
 *   one, so the member is still owed up to that much from the booking. The
 *   developer acknowledges it by giving that share, in cents, as the dry run
 *   printed it (`acknowledgeOtherRefundsCents`); any other figure is refused,
 *   so the acknowledgement covers the split read under the locks, no other.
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
  // #5268 delta review 1 (`INV-SSOT`): the one classification Paid another way's refusal and the row's hint read too.
  const shortfall = supersededCloseShortfall(sized, payment.id, owed);
  if (shortfall === "fills") {
    return { kind: "nothing", reason: `Nothing to repair: this refund owes ${money(owed.ownCents)} and its charge holds exactly that.`, next: "Close it with Paid another way on its row in Stuck States." };
  }
  if (owed.ownCents === 0) {
    return { kind: "nothing", reason: "Nothing to lower: this refund has nothing of its own left to send.", next: nothingOwedNext(payment, operation) };
  }
  if (shortfall === "payment-short") return refuse(paymentShortReport(owed, charge.heldCents));
  if (shortfall === "other") {
    return refuse(`This refund has ${money(owed.ownCents)} left to send and its charge holds ${money(charge.heldCents)}, more than that, so there is nothing to lower. ${OWNER}`);
  }
  const gapCents = owed.ownCents - charge.heldCents;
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
  const acknowledged = options.acknowledgeOtherRefundsCents ?? null;
  if (acknowledged !== null && acknowledged !== owedElsewhereCents) {
    return refuse(
      owedElsewhereCents > 0
        ? `--acknowledge-other-refunds ${acknowledged} does not match: ${money(owedElsewhereCents)} of the gap (--acknowledge-other-refunds ${owedElsewhereCents}) went back as refunds the app gives to other card refunds on this booking, as read now. The booking changed since the dry run, or the figure is wrong: run the dry run again and check what it says.`
        : `--acknowledge-other-refunds ${acknowledged} was given, and none of the gap went back as refunds the app gives to other card refunds on this booking, as read now. Run it without that flag.`,
      ...split,
    );
  }
  if (owedElsewhereCents > 0 && acknowledged === null) {
    return refuse(
      `Up to ${money(owedElsewhereCents)} of the ${money(gapCents)} gap went back as refunds the app gives to other card refunds on this booking, so it paid those, not this one, and the member may still be owed it.`,
      ...split,
      `Check the booking: compare what its payment still holds with its price. If the member is owed it, refund that much from the booking in the ordinary way, then run procedure A again with --acknowledge-other-refunds ${owedElsewhereCents}. Otherwise run it with --acknowledge-other-refunds ${owedElsewhereCents} once you have confirmed nothing more is owed.`,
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
    ? `Acknowledged (--acknowledge-other-refunds ${owedElsewhereCents}): up to ${money(owedElsewhereCents)} of the gap paid other card refunds, and the member is refunded that much from the booking in the ordinary way if it is owed.`
    : `Before applying, check the ${money(gapCents)} that had already gone back: if it was sent for something else the member was owed (a price decrease after an edit, for example), the member is still owed that much. Compare what the booking's payment still holds with the booking's price, and refund any difference from the booking in the ordinary way.`;
}

/**
 * Review finding 2(b), #5268 delta review 1: the payment as a whole reads as
 * holding less than the row's own unsent amount and less than its charge
 * (`supersededCloseShortfall`: `payment-short`). The figures do not say which
 * of them is wrong, so no procedure writes it; C reports it, and settling it
 * is #5656. Only what the figures show is said, not a cause.
 */
function paymentShortReport(owed: Pick<DeadCardRefundStillOwed, "ownCents" | "owedCents">, heldCents: number): string {
  const charge = heldCents >= owed.ownCents
    ? `its charge still holds ${money(heldCents)}, so the charge is not what stops Paid another way`
    : `its charge holds ${money(heldCents)}, and lowering the refund to that would still not let Paid another way close it`;
  return `This refund has ${money(owed.ownCents)} left to send and ${charge}: the payment as a whole reads as holding less, so only ${money(owed.owedCents)} reads as owed. The figures do not say which of them is wrong. No procedure writes this yet (issue #5656): run procedure C and take its report to the club's owner.`;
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

