import type { MemberMoneyExportConflictReason } from "@prisma/client";
import type { PrimaryInvoicePlan } from "./primary-invoice-plan";

/**
 * A COVERED invoice plan turned into the conflict a check found (#5478,
 * #5479). Pure. The same lines, key, hash and total; no coverage, and no
 * component tax codes, because a conflict claims no component. The one shape
 * the live-cover check (`alreadyCoveredPlan`), the primary invoice's
 * billed-line check (`confirmBilledPrimaryInvoice`) and the combined invoice's
 * planner and billed-line check write (`INV-SSOT`).
 */
export function coveredPlanAsConflict(
  plan: Extract<PrimaryInvoicePlan, { outcome: "COVERED" }>,
  reason: MemberMoneyExportConflictReason,
  problem: string,
): PrimaryInvoicePlan {
  return {
    legacyKey: plan.legacyKey,
    payloadHash: plan.payloadHash,
    lineTotalCents: plan.lineTotalCents,
    lines: plan.lines,
    outcome: "CONFLICT",
    reason,
    problem,
    frozenMapping: { ...plan.frozenMapping, componentTaxCodes: [] },
  };
}
