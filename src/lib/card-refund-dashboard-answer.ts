/**
 * Which Stripe dashboard refund paid which card-refund debt (INV-PAY-176).
 *
 * Pure. A refund made outside the app carries no `reason`, so the re-send
 * hold (INV-PAY-145) cannot tell it from a debt by metadata. This rule gives
 * each such refund one answer: the single unmarked slice of the same amount,
 * raised at or before the refund's whole second, and not also the only match
 * for another unanswered refund of that amount. A debt whose slices are on
 * other charges is a question, unless it is an organiser-child refund (that
 * runner does not send the plan) and no other debt has a slice on this charge.
 * Anything else is a question an officer answers once. Time and id never
 * choose among several.
 *
 * An answer already recorded is kept. This function never says a refund paid
 * nothing: only an officer does that.
 */

import { operationWindowTakes, sliceTakes } from "@/lib/open-card-refund-owed";

export type DashboardRefundView = {
  id: string;
  amountCents: number;
  /** Stripe's `created`, whole seconds. */
  createdSeconds: number;
  /** Counted, made outside the app, and not a stored refusal. */
  outsideAppCounted: boolean;
  refused: boolean;
};

export type DashboardDebtSlice = {
  index: number;
  amountCents: number;
  /** The charge's transaction id, or a group child key on an organiser plan. */
  paymentTransactionId: string;
  markedRefundId?: string;
};

export type DashboardDebtView = {
  operationId: string;
  raisedAtMs: number;
  amountCents: number;
  slices: readonly DashboardDebtSlice[];
  /**
   * The ordinary runner does not send this plan (an organiser-child refund).
   * It may match as a whole when no slice names this charge.
   */
  offChargeWhole?: boolean;
};

/** A live row: `answered` false is the open question; true is the debt, or none. */
export type LiveDashboardAnswer = {
  stripeRefundId: string;
  answered: boolean;
  operationId: string | null;
  sliceIndex: number | null;
};

export type DashboardRefundDecision =
  | { kind: "keep" }
  | { kind: "ignore" }
  | { kind: "adopt"; operationId: string; sliceIndex: number | null }
  | { kind: "ask" };

export type DashboardRefundCandidate = { operationId: string; sliceIndex: number | null };

/**
 * The owed attribution's window (`operationWindowTakes`): the refund was made
 * by Stripe no earlier than the debt was raised, floored to its second.
 */
export function debtRaisedByRefund(raisedAtMs: number, refundCreatedSeconds: number): boolean {
  const madeAt = new Date(refundCreatedSeconds * 1000);
  return operationWindowTakes({ createdAt: new Date(raisedAtMs), status: "PENDING", succeededAt: null }, { createdAt: madeAt, stripeCreatedAt: madeAt });
}

/** The owed attribution's slice rule (`sliceTakes`): this charge, exactly the refund's amount, unmarked. */
function sliceCouldBe(slice: DashboardDebtSlice, refund: DashboardRefundView, chargeId: string): boolean {
  return sliceTakes(
    { paymentTransactionId: slice.paymentTransactionId, amountCents: slice.amountCents, exact: true, filledCents: 0, ...(slice.markedRefundId ? { madeRefundId: slice.markedRefundId } : {}) },
    { paymentTransactionId: chargeId, amountCents: refund.amountCents },
    refund.amountCents,
  );
}

function sameCandidate(left: DashboardRefundCandidate, right: DashboardRefundCandidate): boolean {
  return left.operationId === right.operationId && left.sliceIndex === right.sliceIndex;
}

/** An answer already recorded has that debt, so another refund cannot take it. */
function alreadyAnswered(existing: readonly LiveDashboardAnswer[], candidate: DashboardRefundCandidate): boolean {
  return existing.some(
    (row) => row.answered && row.operationId === candidate.operationId && row.sliceIndex === candidate.sliceIndex,
  );
}

/**
 * Unmarked slices on this charge of the refund's amount, raised in time.
 * A debt with no slice on this charge matches as a whole when its amount is
 * the refund's: an organiser plan names the child, not the charge.
 */
export function dashboardRefundCandidates(
  refund: DashboardRefundView,
  debts: readonly DashboardDebtView[],
  chargeId: string,
): DashboardRefundCandidate[] {
  const found: DashboardRefundCandidate[] = [];
  for (const debt of debts) {
    if (!debtRaisedByRefund(debt.raisedAtMs, refund.createdSeconds)) continue;
    const onCharge = debt.slices.filter((slice) => slice.paymentTransactionId === chargeId);
    if (onCharge.length > 0) {
      for (const slice of onCharge) {
        if (sliceCouldBe(slice, refund, chargeId)) found.push({ operationId: debt.operationId, sliceIndex: slice.index });
      }
      continue;
    }
    // An organiser-child plan names the joiner, not this charge, and its runner
    // does not send those slices. Any other plan with no slice here is not
    // guessed: recording it would clear the hold while the slices are still sent.
    if (debt.offChargeWhole && debt.slices.length > 0 && debt.amountCents === refund.amountCents) {
      found.push({ operationId: debt.operationId, sliceIndex: null });
    }
  }
  return found;
}

/**
 * One decision per refund id, in the order given. A repeated id keeps the
 * first decision.
 */
export function decideDashboardRefunds(input: {
  chargeId: string;
  refunds: readonly DashboardRefundView[];
  debts: readonly DashboardDebtView[];
  existing: readonly LiveDashboardAnswer[];
}): Map<string, DashboardRefundDecision> {
  const existingById = new Map(input.existing.map((row) => [row.stripeRefundId, row]));
  const considered = input.refunds.filter((refund) => refund.outsideAppCounted && !refund.refused);
  const candidates = new Map<string, DashboardRefundCandidate[]>();
  for (const refund of considered) {
    if (candidates.has(refund.id)) continue;
    const open = dashboardRefundCandidates(refund, input.debts, input.chargeId).filter(
      (candidate) => !alreadyAnswered(input.existing, candidate),
    );
    candidates.set(refund.id, open);
  }
  const decisions = new Map<string, DashboardRefundDecision>();
  for (const refund of input.refunds) {
    if (decisions.has(refund.id)) continue;
    if (!refund.outsideAppCounted || refund.refused) {
      decisions.set(refund.id, { kind: "ignore" });
      continue;
    }
    const live = existingById.get(refund.id);
    if (live?.answered) {
      decisions.set(refund.id, { kind: "keep" });
      continue;
    }
    if (live && !live.answered) {
      decisions.set(refund.id, { kind: "ask" });
      continue;
    }
    const own = candidates.get(refund.id) ?? [];
    const unique = own.length === 1 ? own[0] : null;
    const contested = unique
      ? considered.some((other) => {
          if (other.id === refund.id || other.amountCents !== refund.amountCents) return false;
          if (existingById.get(other.id)?.answered) return false;
          return (candidates.get(other.id) ?? []).some((candidate) => sameCandidate(candidate, unique));
        })
      : false;
    // A whole-debt match while another debt has a slice on this charge would
    // record the refund against the wrong debt and lift the hold on the one
    // the refund is actually on. That stays a question.
    let sharesCharge = false;
    if (unique && unique.sliceIndex === null) {
      const whole = unique;
      sharesCharge = input.debts.some(
        (debt) =>
          debt.operationId !== whole.operationId &&
          debtRaisedByRefund(debt.raisedAtMs, refund.createdSeconds) &&
          debt.slices.some((slice) => slice.paymentTransactionId === input.chargeId),
      );
    }
    if (unique && !contested && !sharesCharge) {
      decisions.set(refund.id, { kind: "adopt", operationId: unique.operationId, sliceIndex: unique.sliceIndex });
      continue;
    }
    const debtInWindow = input.debts.some((debt) => debtRaisedByRefund(debt.raisedAtMs, refund.createdSeconds));
    decisions.set(refund.id, own.length > 0 || debtInWindow ? { kind: "ask" } : { kind: "ignore" });
  }
  return decisions;
}

/**
 * Refunds still unexplained, by the debt they hold. An adopted, kept or
 * ignored refund holds nobody. A question holds every debt raised at or
 * before that refund's second.
 */
export function dashboardRefundsHolding(
  refunds: readonly DashboardRefundView[],
  debts: readonly DashboardDebtView[],
  decisions: ReadonlyMap<string, DashboardRefundDecision>,
): Map<string, string[]> {
  const holding = new Map<string, string[]>();
  for (const refund of refunds) {
    if (decisions.get(refund.id)?.kind !== "ask") continue;
    for (const debt of debts) {
      if (!debtRaisedByRefund(debt.raisedAtMs, refund.createdSeconds)) continue;
      const ids = holding.get(debt.operationId) ?? [];
      if (!ids.includes(refund.id)) ids.push(refund.id);
      holding.set(debt.operationId, ids);
    }
  }
  return holding;
}
