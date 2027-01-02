import type { MemberMoneyOrigin } from "@prisma/client";
import type { CalendarDate } from "../../club-time";
import { memberMoneyEventKeys, type MemberMoneyEventKey } from "./keys";
import { MemberMoneyPlanError, type MemberMoneyDebtor, type MemberMoneyLegPlan, type MemberMoneyPlan, type MemberMoneySource } from "./plan";
import { allocateByLargestRemainder } from "../../money-largest-remainder";
import { splitUnderPostedCode } from "./tax";

/**
 * SUBSCRIPTION CHARGES, JOINING FEES AND THEIR RECEIPTS AS PLANS (#4519, Ledger
 * M7; design section 4, R07, R08 and R18 to R20). Pure: the doors in
 * `subscription-posting.ts` read the facts and post what these return, and the
 * historical back-post (M9, #4521) plans through the same functions. No batch
 * here names a booking, so each receivable is the member's own.
 *
 * R18 is one CHARGE per charge row: one obligation for the whole charge, owed by
 * its frozen recipient, and one `SUBSCRIPTION_REVENUE` component per frozen
 * charge component. The members it covers are evidence, never a second charge.
 */

export interface SubscriptionChargeFacts {
  chargeId: string;
  recipientMemberId: string;
  billingBasis: string;
  chargedAmountCents: number;
  components: readonly { id: string; label: string; chargedAmountCents: number }[];
  /** The subscriptions the charge covers: named on the charge, never multiplied into it. */
  coveredSubscriptionIds: readonly string[];
}

/** R18's obligation is named by its event key, as a booking's R01 obligation is. */
export const subscriptionChargeObligationKey = (chargeId: string): string => memberMoneyEventKeys.subscriptionCharge(chargeId);

/** What every component of a charge starts with. */
export const subscriptionComponentPrefix = (chargeId: string): string => `subscription:${chargeId}:`;
/** A component's identity, so a later correction names exactly it. */
export const subscriptionComponentIdentity = (chargeId: string, componentId: string): string => `${subscriptionComponentPrefix(chargeId)}${componentId}`;
export const joiningFeeComponentIdentity = (memberId: string): string => `joining-fee:${memberId}`;

/** The link every event of a charge carries, so all of them are found by the charge id. */
export const subscriptionChargeSource = (chargeId: string, eventKey: MemberMoneyEventKey): MemberMoneySource =>
  ({ kind: "SUBSCRIPTION", id: chargeId, version: eventKey });

const wholeCents = (value: number) => Number.isSafeInteger(value) && value >= 0;

/** R18, or an explicit ZERO under the same key for a charge with no money (`NO_INVOICE`). */
export function planSubscriptionCharge(
  facts: SubscriptionChargeFacts,
  options: { taxAnchorDate: CalendarDate; actorMemberId?: string | null },
): MemberMoneyPlan {
  const eventKey = memberMoneyEventKeys.subscriptionCharge(facts.chargeId);
  const common = { eventKey, origin: "APP" as const, source: subscriptionChargeSource(facts.chargeId, eventKey), actorMemberId: options.actorMemberId ?? null };
  const sum = facts.components.reduce((total, component) => total + component.chargedAmountCents, 0);
  const problems: string[] = [];
  if (![facts.chargedAmountCents, ...facts.components.map((component) => component.chargedAmountCents)].every(wholeCents)) {
    problems.push(`charge ${facts.chargeId} and its components need non-negative integer cents`);
  }
  // The bill and the journal never disagree on what a charge is.
  if (sum !== facts.chargedAmountCents) problems.push(`the components of charge ${facts.chargeId} do not add up to its charged amount`);
  if (problems.length > 0) throw new MemberMoneyPlanError(problems);
  if (facts.billingBasis === "NO_INVOICE" || facts.chargedAmountCents === 0) {
    return { ...common, kind: "ZERO", reason: "Subscription confirmed with nothing to pay" };
  }
  const debtor: MemberMoneyDebtor = { kind: "MEMBER", memberId: facts.recipientMemberId };
  const obligationKey = subscriptionChargeObligationKey(facts.chargeId);
  const evidence = { chargeId: facts.chargeId, coveredSubscriptionIds: [...facts.coveredSubscriptionIds].sort() };
  return {
    ...common, kind: "CHARGE", reason: "Subscription charge confirmed",
    obligations: [{ key: obligationKey, kind: "CHARGE", debtor, faceCents: facts.chargedAmountCents, evidence }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: facts.chargedAmountCents, debtor, obligationKey, evidence },
      ...facts.components.filter((component) => component.chargedAmountCents > 0).map((component): MemberMoneyLegPlan => ({
        type: "revenue", account: "SUBSCRIPTION_REVENUE", side: "CREDIT", grossCents: component.chargedAmountCents,
        chargeIdentity: subscriptionComponentIdentity(facts.chargeId, component.id), taxAnchorDate: options.taxAnchorDate, evidence: { label: component.label },
      })),
    ],
  };
}

/** A member the billing run exempts for a season owes nothing: said once, on the season row it gave them. */
export function planSubscriptionExemption(input: { subscriptionId: string; actorMemberId?: string | null }): MemberMoneyPlan {
  const eventKey = memberMoneyEventKeys.subscriptionExemption(input.subscriptionId);
  return { kind: "ZERO", eventKey, origin: "APP", source: { kind: "SUBSCRIPTION", id: input.subscriptionId, version: eventKey },
    actorMemberId: input.actorMemberId ?? null, reason: "Subscription not required for the season" };
}

/** R19, once per member, at the fee the approval resolved; ZERO for a member the club exempts. */
export function planJoiningFee(input: {
  memberId: string;
  /** `null`: exempt. */
  feeAmountCents: number | null;
  taxAnchorDate: CalendarDate;
  actorMemberId?: string | null;
}): MemberMoneyPlan {
  const eventKey = memberMoneyEventKeys.joiningFee(input.memberId);
  const common = { eventKey, origin: "APP" as const, source: { kind: "SUBSCRIPTION" as const, id: input.memberId, version: eventKey }, actorMemberId: input.actorMemberId ?? null };
  if (input.feeAmountCents === null) return { ...common, kind: "ZERO", reason: "Member exempt from the joining fee" };
  if (!wholeCents(input.feeAmountCents) || input.feeAmountCents === 0) throw new MemberMoneyPlanError(["a joining fee needs positive integer cents"]);
  const debtor: MemberMoneyDebtor = { kind: "MEMBER", memberId: input.memberId };
  return {
    ...common, kind: "CHARGE", reason: "Joining fee charged",
    obligations: [{ key: eventKey, kind: "CHARGE", debtor, faceCents: input.feeAmountCents, evidence: {} }],
    legs: [
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: input.feeAmountCents, debtor, obligationKey: eventKey, evidence: {} },
      { type: "revenue", account: "JOINING_FEE_REVENUE", side: "CREDIT", grossCents: input.feeAmountCents,
        chargeIdentity: joiningFeeComponentIdentity(input.memberId), taxAnchorDate: input.taxAnchorDate, evidence: {} },
    ],
  };
}

/**
 * R07 (a Xero payment, into the bank) or R08 (cash an officer recorded). The
 * receipt says only that money came in; what it pays is a second event
 * (`subscription-posting.ts`), so a closed charge can let go of the cash without
 * the cash itself ever being undone.
 */
export function planSubscriptionReceipt(input: {
  eventKey: MemberMoneyEventKey;
  chargeId: string;
  account: "BANK" | "CASH";
  origin: MemberMoneyOrigin;
  source: MemberMoneySource;
  debtor: MemberMoneyDebtor;
  amountCents: number;
  reason: string;
  evidence?: { [key: string]: string };
  actorMemberId?: string | null;
}): MemberMoneyPlan {
  const evidence = { ...input.evidence, chargeId: input.chargeId };
  return {
    kind: "RECEIPT", eventKey: input.eventKey, origin: input.origin, source: input.source, reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    additionalSources: [subscriptionChargeSource(input.chargeId, input.eventKey)],
    legs: [
      { type: "amount", account: input.account, side: "DEBIT", amountCents: input.amountCents, evidence },
      { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: input.amountCents, debtor: input.debtor, evidence },
    ],
  };
}

/** What a component's posted legs still carry, under the one code they were posted with. */
export interface LiveSubscriptionComponent {
  chargeIdentity: string;
  grossCents: number;
  taxCode: string | null;
}

/**
 * R20 and every other reduction of a charge: `reduceCents` comes off its live
 * components in proportion to what each still carries (owner decision, 31 Dec
 * 2026), to the cent, the earliest component first on a tie. A correction takes
 * a whole component, so each touched one comes out whole at its posted split and
 * what remains goes back under its own posted code (`components.ts`).
 */
export function planSubscriptionReduction(input: {
  eventKey: MemberMoneyEventKey;
  chargeId: string;
  /** In the charge's own line order. */
  components: readonly LiveSubscriptionComponent[];
  reduceCents: number;
  debtor: MemberMoneyDebtor;
  /** The charge's live obligation, when the debtor owes it. */
  obligationKey?: string;
  reason: string;
  origin?: MemberMoneyOrigin;
  actorMemberId?: string | null;
}): MemberMoneyPlan {
  const live = input.components.reduce((sum, component) => sum + component.grossCents, 0);
  if (!Number.isSafeInteger(input.reduceCents) || input.reduceCents <= 0 || input.reduceCents > live || input.components.some((c) => c.grossCents < 0)) {
    throw new MemberMoneyPlanError([`a reduction of charge ${input.chargeId} needs whole cents, above zero and at most what it still carries`]);
  }
  const shares = allocateByLargestRemainder(input.reduceCents, input.components.map((component) => component.grossCents));
  const revenue = input.components.flatMap((component, index): MemberMoneyLegPlan[] => {
    const share = shares[index]!;
    if (share === 0) return [];
    const leg = { type: "revenue" as const, account: "SUBSCRIPTION_REVENUE" as const, chargeIdentity: component.chargeIdentity, evidence: { letOffCents: share } };
    const left = component.grossCents - share;
    return [
      { ...leg, side: "DEBIT", grossCents: component.grossCents },
      ...(left > 0 ? [{ ...leg, side: "CREDIT" as const, grossCents: left, frozenTax: splitUnderPostedCode(left, component.taxCode) }] : []),
    ];
  });
  return {
    kind: "ADJUSTMENT", eventKey: input.eventKey, origin: input.origin ?? "APP", source: subscriptionChargeSource(input.chargeId, input.eventKey),
    reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    legs: [...revenue, { type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: input.reduceCents, debtor: input.debtor,
      ...(input.obligationKey ? { obligationKey: input.obligationKey } : {}), evidence: { chargeId: input.chargeId } }],
  };
}
