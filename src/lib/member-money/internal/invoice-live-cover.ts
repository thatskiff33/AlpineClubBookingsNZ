import type { MemberMoneyAccount, MemberMoneyExportDocumentRole } from "@prisma/client";
import { coveredPlanAsConflict } from "./covered-plan-conflict";
import type { PrimaryInvoicePlan } from "./primary-invoice-plan";

/**
 * ALREADY_COVERED, PLANNED AGAINST LIVE INVOICE COVER (#4525, #5478). Pure.
 * A primary invoice and a combined group invoice never both live-cover one
 * component (the partial unique index on invoice-family coverage). A COVERED
 * plan whose component another invoice still covers is turned into a visible
 * CONFLICT `ALREADY_COVERED` before it is written, so its document gets a row
 * instead of meeting the index and recording nothing. The one rule both invoice
 * recorders apply (`INV-SSOT`), each after every other check on its plan: a
 * plan refused for another reason must not be recorded as the one conflict a
 * release turns into cover.
 */

/** A component an invoice-family document still covers, and the document covering it (`readLiveInvoiceCoverage`). */
export interface LiveInvoiceCoverage {
  account: MemberMoneyAccount;
  chargeIdentity: string;
  documentRole: MemberMoneyExportDocumentRole;
  providerInvoiceId: string;
}

/**
 * `plan`, or its ALREADY_COVERED conflict when another document live-covers one
 * of its components: no coverage, the same lines and hash, no component tax
 * codes. Cover a PRIMARY row holds for `ownInvoiceId` is the plan's own
 * invoice (its successor manifest, or a replay of its own row), never another's.
 */
export function alreadyCoveredPlan(
  plan: PrimaryInvoicePlan,
  liveCoverage: readonly LiveInvoiceCoverage[],
  ownInvoiceId?: string,
): PrimaryInvoicePlan {
  if (plan.outcome !== "COVERED") return plan;
  const taken = coverTakenBy(plan, liveCoverage, ownInvoiceId);
  if (!taken) return plan;
  return coveredPlanAsConflict(plan, "ALREADY_COVERED", `${taken.chargeIdentity} is already covered by ${coveringDocument(taken)}`);
}

/** The first live cover, not the plan's own invoice's, that holds one of a COVERED plan's components. */
export function coverTakenBy(
  plan: PrimaryInvoicePlan,
  liveCoverage: readonly LiveInvoiceCoverage[],
  ownInvoiceId?: string,
): LiveInvoiceCoverage | undefined {
  if (plan.outcome !== "COVERED") return undefined;
  const others = liveCoverage.filter((live) =>
    !(ownInvoiceId !== undefined && live.documentRole === "PRIMARY_BOOKING_INVOICE" && live.providerInvoiceId === ownInvoiceId));
  return plan.coverage
    .map((c) => others.find((live) => live.account === c.account && live.chargeIdentity === c.chargeIdentity))
    .find((live) => live !== undefined);
}

/** The covering document in words, for a conflict's problem and its log line. */
function coveringDocument(live: Pick<LiveInvoiceCoverage, "documentRole" | "providerInvoiceId">): string {
  const role = live.documentRole === "COMBINED_GROUP_INVOICE" ? "the combined group invoice" : "the primary invoice";
  return `${role} ${live.providerInvoiceId}`;
}
