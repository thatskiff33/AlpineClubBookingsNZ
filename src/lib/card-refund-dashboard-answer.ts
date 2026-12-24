/**
 * Which Stripe dashboard refund paid which card-refund debt (INV-PAY-176).
 *
 * Pure. A refund made outside the app carries no `reason`, so the re-send
 * hold (INV-PAY-145) cannot tell it from a debt by metadata. This rule gives
 * each such refund one answer: the single unmarked slice of the same amount,
 * raised at or before the refund's whole second, and not also the only match
 * for another unanswered refund of that amount. A debt whose slices are on
 * other charges is never a candidate, and a refund already marked on any row paid
 * that row's debt, so it is neither matched nor asked about again (#5535).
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
  /** The charge's transaction id. */
  paymentTransactionId: string;
  markedRefundId?: string;
};

export type DashboardDebtView = {
  operationId: string;
  raisedAtMs: number;
  amountCents: number;
  slices: readonly DashboardDebtSlice[];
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
  | { kind: "adopt"; operationId: string; sliceIndex: number }
  | { kind: "ask" };

export type DashboardRefundCandidate = { operationId: string; sliceIndex: number };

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

/** Unmarked slices on this charge of the refund's amount, raised in time. */
export function dashboardRefundCandidates(
  refund: DashboardRefundView,
  debts: readonly DashboardDebtView[],
  chargeId: string,
): DashboardRefundCandidate[] {
  const found: DashboardRefundCandidate[] = [];
  for (const debt of debts) {
    if (!debtRaisedByRefund(debt.raisedAtMs, refund.createdSeconds)) continue;
    // A plan with no slice on this charge is not guessed: recording it would
    // clear the hold while its slices are still sent.
    for (const slice of debt.slices) {
      if (slice.paymentTransactionId !== chargeId) continue;
      if (sliceCouldBe(slice, refund, chargeId)) found.push({ operationId: debt.operationId, sliceIndex: slice.index });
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
  /** The refunds marked on any card refund row of the payment, closed ones too (`refundIdsMarkedOnRows`). */
  taken: ReadonlySet<string>;
}): Map<string, DashboardRefundDecision> {
  const existingById = new Map(input.existing.map((row) => [row.stripeRefundId, row]));
  // A marked refund paid the row it is marked on, so with no live answer or
  // question of its own it is left alone, and contests no other refund.
  const spent = (refund: DashboardRefundView) => input.taken.has(refund.id) && !existingById.has(refund.id);
  const considered = input.refunds.filter((refund) => refund.outsideAppCounted && !refund.refused && !spent(refund));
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
    if (!refund.outsideAppCounted || refund.refused || spent(refund)) {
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
    if (unique && !contested) {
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
