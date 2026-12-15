import type { MemberMoneyOrigin, OwnMoneyReceiptAccount } from "@prisma/client";
import { memberMoneyApplicationKeys, memberMoneyEventKeys } from "./keys";
import {
  blank,
  MemberMoneyPlanError,
  type MemberMoneyAmountLeg,
  type MemberMoneyApplicationPlan,
  type MemberMoneyEvidence,
  type MemberMoneyPlan,
  type MemberMoneySource,
} from "./plan";

/**
 * THE MEMBER-CREDIT POSTING PLANS (#4517, Ledger M5a; design rows R09, R10, R11, R22, D4). Pure builders: each turns
 * one legacy credit fact into a `MemberMoneyPlan` that `postMemberMoneyEvent` posts. The credit door
 * (`credit-posting.ts`, M5b and M5c) is the only production caller of every plan here. The builders do not order lots.
 *
 * Every builder that spends or returns credit takes its lot slices from its caller, `{creditLotId, cents}`, in the
 * caller's order, and never orders lots itself: `CREDIT_LOT_USE_ORDER` (`xero-applied-credit-plan.ts`) stays the
 * only lot order (`INV-MONEY-054`). A lot is the `MemberCredit` row that created it. The store, not these builders,
 * refuses a slice that would take a lot below zero, under the member's credit-ledger key
 * (`credit-caps.ts`): only it can read what the lot already holds.
 *
 * Credit is a liability of the club to one member, so every MEMBER_CREDIT leg names that member as its debtor.
 * The receivable leg a credit application collects from names the lot that paid it (`creditLotId` on a
 * MEMBER_RECEIVABLE line), so a give-back can be held to returning credit to that same lot.
 * The legs of an application, a give-back and a restore also name the booking, so what a booking's credit legs
 * net to is the credit applied to it and not yet returned, which may never go below zero (`INV-MONEY-055`).
 */

/** The version every restore link carries, so `MemberMoneySourceLink`'s unique key allows one restore per applied row. */
export const CREDIT_RESTORE_LINK_VERSION = "restore";

/** The evidence tag a restore's legs carry (design R10: "tagged `RESTORE`"). */
export const CREDIT_RESTORE_TAG = "RESTORE";

export interface CreditLotSlice {
  creditLotId: string;
  cents: number;
}

export interface CreditBooking {
  bookingId: string;
  lodgeId: string;
}

/**
 * R11 own money (#5527): the journal account the receipt lands in, for each place the officer can say the money
 * arrived. `satisfies Record<...>` makes a new receipt account a compile error here until it is mapped.
 */
export const OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT = {
  MEMBER_RECEIPTS_BANK: "BANK",
  STRIPE_BANK: "STRIPE_CLEARING",
} as const satisfies Record<OwnMoneyReceiptAccount, MemberMoneyAmountLeg["account"]>;

interface CreditCommon {
  /** The member whose credit this is: every MEMBER_CREDIT leg's debtor. */
  memberId: string;
  origin: MemberMoneyOrigin;
  reason: string;
  actorMemberId?: string | null;
  evidence?: MemberMoneyEvidence;
}

/** Where an R09 give-back comes from: the booking's receivable, or the R05 refund debt it already moved to. Never both. */
export type CreditGrantFrom = { account: "MEMBER_RECEIVABLE" } | { account: "REFUND_PAYABLE"; obligationKey: string };

/** An officer approved it: the request, who asked, who agreed and why. */
export interface CreditOfficerApproval {
  requestId: string;
  requesterId: string;
  approverId: string;
  reason: string;
}

/**
 * No person approved it. Opening credit still uses {@link CreditOfficerApproval} (the posting admin is both
 * sides). An age-up uses this: the billing run's confirm is the approval, and `requestId` is the adjustment.
 */
export interface CreditSystemApproval {
  system: true;
  requestId: string;
  reason: string;
}

export type CreditApproval = CreditOfficerApproval | CreditSystemApproval;

export const isCreditSystemApproval = (approval: CreditApproval): approval is CreditSystemApproval =>
  "system" in approval && approval.system === true;

/** Why an R11 approval is incomplete, or null: the planners refuse on it, and the doors skip on it first (`INV-SSOT`). */
export function approvalProblems(approval: CreditApproval | undefined): string | null {
  if (!approval) return "an R11 grant needs its approval: the request, its requester, its approver and the reason";
  if (isCreditSystemApproval(approval)) {
    return blank(approval.requestId) || blank(approval.reason)
      ? "an R11 grant a system approved needs its request and the reason" : null;
  }
  return [approval.requestId, approval.requesterId, approval.approverId, approval.reason].some(blank)
    ? "an R11 grant needs its approval: the request, its requester, its approver and the reason" : null;
}

/**
 * R11 debit (#4517, M5c), the "documented counterpart" of design R11's second branch: the account a deduction is
 * written down against when no grant leg of its lot can be reversed (an R09 or restore lot, or a grant the journal
 * never took). The design row names no account, so this is the lane's choice, a stated limit. One constant, so a
 * different counterpart is a one-line re-map. `creditDeductionCounterpart` decides per lot.
 */
export const CREDIT_DEDUCTION_COUNTERPART_ACCOUNT = "GOODWILL" as const satisfies MemberMoneyAmountLeg["account"];

/**
 * R11 for credit converted from a Xero overpayment or prepayment (#5204; #4517, M5c). No design row names the account
 * that funds it, so this is the lane's choice, a stated limit: the document sits in Xero, outside the journal, the
 * same control account an R22 outside spend credits. One constant, so a different account is a one-line re-map.
 */
export const CONVERTED_CREDIT_FUNDING_ACCOUNT = "EXTERNAL_CONTROL" as const satisfies MemberMoneyAmountLeg["account"];

/**
 * Design R11: "Debit reverses identified grant legs or posts the approved write-down against its documented
 * counterpart." Per lot, from the account its posted R11 grant debited (`grantDebit`, null when the lot has no
 * posted R11 grant):
 * - goodwill, or a converted Xero document's `CONVERTED_CREDIT_FUNDING_ACCOUNT`: that grant leg is reversed;
 * - the member's own money (an `OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT`): the bank leg is not reversed, because no cash
 *   leaves; the money stays on its Xero overpayment ("the money stays on the document",
 *   `reserveNotedCreditDeduction`), so it is written down against that document's control account
 *   (`CONVERTED_CREDIT_FUNDING_ACCOUNT`), the lane's choice;
 * - anything else: `CREDIT_DEDUCTION_COUNTERPART_ACCOUNT`.
 */
export function creditDeductionCounterpart(grantDebit: MemberMoneyAmountLeg["account"] | null | undefined): MemberMoneyAmountLeg["account"] {
  if (grantDebit === "GOODWILL" || grantDebit === CONVERTED_CREDIT_FUNDING_ACCOUNT) return grantDebit;
  if (grantDebit && (Object.values(OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT) as string[]).includes(grantDebit)) return CONVERTED_CREDIT_FUNDING_ACCOUNT;
  return CREDIT_DEDUCTION_COUNTERPART_ACCOUNT;
}

export type CreditGrantFunding =
  | { kind: "GOODWILL" }
  | { kind: "OWN_MONEY"; receiptAccount: OwnMoneyReceiptAccount }
  | { kind: "CONVERTED" };

function grantFundingAccount(funding: CreditGrantFunding | undefined): MemberMoneyAmountLeg["account"] | undefined {
  switch (funding?.kind) {
    case "GOODWILL": return "GOODWILL";
    case "OWN_MONEY": return OWN_MONEY_RECEIPT_JOURNAL_ACCOUNT[funding.receiptAccount];
    case "CONVERTED": return CONVERTED_CREDIT_FUNDING_ACCOUNT;
    default: return undefined;
  }
}

export type CreditGrantInput = CreditCommon & {
  /** The new `MemberCredit` row: the lot this grant creates. */
  memberCreditId: string;
  cents: number;
} & (
  | { rule: "R09"; booking: CreditBooking; from: CreditGrantFrom }
  | { rule: "R11"; approval: CreditApproval; funding: CreditGrantFunding }
);

const member = (memberId: string) => ({ kind: "MEMBER" as const, memberId });
const creditSource = (id: string, version: string): MemberMoneySource => ({ kind: "CREDIT", id, version });

function refuse(problems: string[]): void {
  if (problems.length > 0) throw new MemberMoneyPlanError(problems);
}

/** Slices are the caller's, in its order: each names a lot once, for positive cents. */
function sliceProblems(slices: readonly CreditLotSlice[], label: string): string[] {
  const problems: string[] = [];
  if (slices.length === 0) problems.push(`${label} needs at least one lot slice`);
  const seen = new Set<string>();
  for (const slice of slices) {
    if (blank(slice.creditLotId)) problems.push(`${label} names a blank credit lot`);
    else if (seen.has(slice.creditLotId)) problems.push(`${label} names lot ${slice.creditLotId} twice`);
    seen.add(slice.creditLotId);
    if (!Number.isSafeInteger(slice.cents) || slice.cents <= 0) problems.push(`${label} needs positive integer cents for each lot`);
  }
  return problems;
}

/**
 * R09 (a cancellation or reduction credited to account) or R11 (an approved manual grant). Either creates one new
 * lot: Cr MEMBER_CREDIT on `memberCreditId`. R09 is Dr the booking's receivable, or Dr the refund debt when the
 * entitlement had already moved there, one version only. R11 is Dr GOODWILL, or for own money Dr the account it
 * arrived in, or for a converted Xero document Dr `CONVERTED_CREDIT_FUNDING_ACCOUNT`; never revenue or GST: no income at
 * the grant (design R11).
 */
export function planCreditGrant(input: CreditGrantInput): MemberMoneyPlan {
  const problems: string[] = [];
  if (blank(input.memberId) || blank(input.memberCreditId)) problems.push("a credit grant names its member and its new lot");
  let debit: Omit<MemberMoneyAmountLeg, "amountCents" | "side" | "evidence" | "type">;
  let evidence: MemberMoneyEvidence = { ...input.evidence, rule: input.rule };
  if (input.rule === "R09") {
    const { from, booking } = input;
    const debtor = member(input.memberId);
    debit = from.account === "REFUND_PAYABLE"
      ? { account: "REFUND_PAYABLE", debtor, obligationKey: from.obligationKey, booking }
      : { account: "MEMBER_RECEIVABLE", debtor, booking };
  } else {
    const { approval, funding } = input;
    const approvalProblem = approvalProblems(approval);
    if (approvalProblem) problems.push(approvalProblem);
    else if (isCreditSystemApproval(approval) && input.evidence?.classification !== "age-up") {
      problems.push("a system-approved R11 grant is only an age-up");
    }
    const account = grantFundingAccount(funding);
    if (!account) problems.push("an R11 grant is funded by goodwill, by the member's own money in a known receipt account, or by a converted Xero document");
    refuse(problems);
    debit = { account: account! };
    evidence = { ...evidence, approval: { ...approval! } };
  }
  refuse(problems);
  const eventKey = memberMoneyEventKeys.credit(input.memberCreditId);
  const approverId = input.rule === "R11" && !isCreditSystemApproval(input.approval) ? input.approval.approverId : null;
  return {
    kind: "CREDIT_GRANT", eventKey, origin: input.origin, reason: input.reason,
    actorMemberId: input.actorMemberId ?? approverId,
    source: creditSource(input.memberCreditId, eventKey),
    legs: [
      { ...debit, type: "amount", side: "DEBIT", amountCents: input.cents, evidence },
      { type: "amount", account: "MEMBER_CREDIT", side: "CREDIT", amountCents: input.cents, debtor: member(input.memberId),
        creditLotId: input.memberCreditId, evidence },
    ],
  };
}

/**
 * R10 apply: one `BOOKING_APPLIED` row's credit, spent from the caller's lot slices on one booking. Per slice,
 * Dr MEMBER_CREDIT on the lot and Cr the booking's receivable, collected onto its charge obligation.
 */
export function planCreditApplication(input: CreditCommon & {
  /** The `BOOKING_APPLIED` row that applies the credit. */
  memberCreditId: string;
  booking: CreditBooking;
  /** The booking's charge obligation the credit collects (its R01). */
  obligationKey: string;
  slices: readonly CreditLotSlice[];
}): MemberMoneyPlan {
  refuse(sliceProblems(input.slices, "a credit application"));
  if (blank(input.obligationKey)) refuse(["a credit application collects a named charge obligation"]);
  const eventKey = memberMoneyEventKeys.credit(input.memberCreditId);
  const debtor = member(input.memberId);
  const evidence = { ...input.evidence, rule: "R10" };
  const legs: MemberMoneyAmountLeg[] = [];
  const applications: MemberMoneyApplicationPlan[] = [];
  for (const slice of input.slices) {
    legs.push({ type: "amount", account: "MEMBER_CREDIT", side: "DEBIT", amountCents: slice.cents, debtor,
      creditLotId: slice.creditLotId, booking: input.booking, evidence });
    legs.push({ type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: slice.cents, debtor,
      creditLotId: slice.creditLotId, booking: input.booking, evidence });
    applications.push({ key: memberMoneyApplicationKeys.application(eventKey, slice.creditLotId, input.obligationKey),
      source: { leg: legs.length - 1 }, obligationKey: input.obligationKey, amountCents: slice.cents });
  }
  return { kind: "CREDIT_APPLICATION", eventKey, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    source: creditSource(input.memberCreditId, eventKey), legs, applications };
}

/** One posted R10 application a give-back releases, as the journal holds it; the store checks the lot against its source line. */
export interface CreditRelease {
  /** The posted collect application, reversed whole. */
  applicationId: string;
  /** Its source: the receivable credit line the application collected from. */
  sourceLineId: string;
  obligationKey: string;
  /** The lot that application spent, which gets the credit back. */
  creditLotId: string;
  /** The application's own amount: a reversal is exact. */
  applicationCents: number;
  /** What stays applied, collected again on the same obligation from the same lot; zero for a whole release. */
  keepCents: number;
}

/**
 * R10 give-back (a clamp, an election or a reduction handing credit back): the exact reverse of each named posted
 * application, Dr the booking's receivable and Cr MEMBER_CREDIT on the lot it spent. A partial give-back keeps the
 * rest applied by collecting it again, never by shrinking a posted application (the M4 un-collect pattern).
 */
export function planCreditGiveBack(input: CreditCommon & {
  /** The positive `BOOKING_APPLIED` row that gives the credit back. */
  memberCreditId: string;
  booking: CreditBooking;
  releases: readonly CreditRelease[];
}): MemberMoneyPlan {
  const problems: string[] = [];
  if (input.releases.length === 0) problems.push("a credit give-back names at least one posted application");
  for (const release of input.releases) {
    if ([release.applicationId, release.sourceLineId, release.obligationKey, release.creditLotId].some(blank)) {
      problems.push("a credit give-back names each application, its source line, its obligation and its lot");
    }
    if (!Number.isSafeInteger(release.applicationCents) || release.applicationCents <= 0
      || !Number.isSafeInteger(release.keepCents) || release.keepCents < 0 || release.keepCents >= release.applicationCents) {
      problems.push(`a credit give-back of application ${release.applicationId} returns between one cent and all of it`);
    }
  }
  refuse(problems);
  const eventKey = memberMoneyEventKeys.credit(input.memberCreditId);
  const debtor = member(input.memberId);
  const evidence = { ...input.evidence, rule: "R10", giveBack: true };
  const legs: MemberMoneyAmountLeg[] = [];
  const applications: MemberMoneyApplicationPlan[] = [];
  for (const release of input.releases) {
    legs.push({ type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: release.applicationCents, debtor,
      creditLotId: release.creditLotId, booking: input.booking, evidence: { ...evidence, releases: release.applicationId } });
    legs.push({ type: "amount", account: "MEMBER_CREDIT", side: "CREDIT", amountCents: release.applicationCents, debtor,
      creditLotId: release.creditLotId, booking: input.booking, evidence: { ...evidence, releases: release.applicationId } });
    applications.push({ key: memberMoneyApplicationKeys.application(eventKey, release.applicationId, release.obligationKey),
      source: { lineId: release.sourceLineId }, obligationKey: release.obligationKey, amountCents: release.applicationCents,
      reversesApplicationId: release.applicationId });
    if (release.keepCents === 0) continue;
    legs.push({ type: "amount", account: "MEMBER_CREDIT", side: "DEBIT", amountCents: release.keepCents, debtor,
      creditLotId: release.creditLotId, booking: input.booking, evidence: { ...evidence, keeps: release.applicationId } });
    legs.push({ type: "amount", account: "MEMBER_RECEIVABLE", side: "CREDIT", amountCents: release.keepCents, debtor,
      creditLotId: release.creditLotId, booking: input.booking, evidence: { ...evidence, keeps: release.applicationId } });
    applications.push({ key: memberMoneyApplicationKeys.creditKeep(eventKey, release.applicationId, release.obligationKey),
      source: { leg: legs.length - 1 }, obligationKey: release.obligationKey, amountCents: release.keepCents });
  }
  return { kind: "CREDIT_APPLICATION", eventKey, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    source: creditSource(input.memberCreditId, eventKey), legs, applications };
}

/**
 * R10 cancellation restore (`restoreCreditFromBooking`): one new lot, the restore row, for only the frozen tier's
 * share of what the booking's applied rows spent. Dr the booking's receivable (or the refund debt it moved to),
 * Cr MEMBER_CREDIT on the restore row's own lot. It is a CREDIT_RESTORE whatever its date, never a newly issued
 * credit, and links each applied row it restores (`CREDIT_RESTORE_LINK_VERSION`), so the journal refuses a second
 * restore of any of them. A partial restore is not a reversal: the applications stay posted. The link records where
 * the credit came from, not how much is left on it: a linked application may since have been reversed by a partial
 * give-back and collected again, and the per-booking cap (`INV-MONEY-055`) is what bounds the amount.
 */
export function planCreditRestore(input: CreditCommon & {
  /** The `CANCELLATION_REFUND` row: the new lot. */
  restoreRowId: string;
  booking: CreditBooking;
  cents: number;
  restores: { bookingId: string; appliedCreditIds: readonly string[] };
  to: CreditGrantFrom;
}): MemberMoneyPlan {
  const problems: string[] = [];
  const restores = input.restores;
  if (!restores || restores.appliedCreditIds.length === 0 || restores.appliedCreditIds.some(blank)) {
    problems.push("a credit restore names the applied credit rows it restores");
  } else if (new Set(restores.appliedCreditIds).size !== restores.appliedCreditIds.length) {
    problems.push("a credit restore names an applied credit row twice");
  }
  if (restores && restores.bookingId !== input.booking.bookingId) problems.push("a credit restore restores its own booking's applications");
  if (blank(input.restoreRowId)) problems.push("a credit restore names its new lot");
  refuse(problems);
  const eventKey = memberMoneyEventKeys.creditRestore(input.restoreRowId);
  const debtor = member(input.memberId);
  const evidence = { ...input.evidence, rule: "R10", tag: CREDIT_RESTORE_TAG, restores: [...restores.appliedCreditIds] };
  const debit: MemberMoneyAmountLeg = input.to.account === "REFUND_PAYABLE"
    ? { type: "amount", account: "REFUND_PAYABLE", side: "DEBIT", amountCents: input.cents, debtor, obligationKey: input.to.obligationKey,
      booking: input.booking, evidence }
    : { type: "amount", account: "MEMBER_RECEIVABLE", side: "DEBIT", amountCents: input.cents, debtor, booking: input.booking, evidence };
  return {
    kind: "CREDIT_RESTORE", eventKey, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    source: creditSource(input.restoreRowId, eventKey),
    additionalSources: restores.appliedCreditIds.map((id) => creditSource(id, CREDIT_RESTORE_LINK_VERSION)),
    legs: [debit, { type: "amount", account: "MEMBER_CREDIT", side: "CREDIT", amountCents: input.cents, debtor,
      creditLotId: input.restoreRowId, booking: input.booking, evidence }],
  };
}

/** Dr MEMBER_CREDIT per slice, Cr that slice's counterpart: the write-down legs R22 and an R11 deduction share. Never booked. */
function writeDownLegs<S extends CreditLotSlice>(memberId: string, slices: readonly S[], counterpart: (slice: S) => MemberMoneyAmountLeg["account"], evidence: MemberMoneyEvidence): MemberMoneyAmountLeg[] {
  const debtor = member(memberId);
  return slices.flatMap((slice): MemberMoneyAmountLeg[] => [
    { type: "amount", account: "MEMBER_CREDIT", side: "DEBIT", amountCents: slice.cents, debtor, creditLotId: slice.creditLotId, evidence },
    { type: "amount", account: counterpart(slice), side: "CREDIT", amountCents: slice.cents, evidence: { ...evidence, creditLotId: slice.creditLotId } },
  ]);
}

/**
 * R22: credit the member spent on Xero-only business outside the app, written down from the caller's lot slices:
 * Dr MEMBER_CREDIT, Cr EXTERNAL_CONTROL. An undone spend is the exact reverse of that batch
 * (`reverseMemberMoneyJournal`), so it can never return more than was written down.
 */
export function planCreditOutsideSpend(input: CreditCommon & {
  /** The `MemberCredit` row recording the spend. */
  memberCreditId: string;
  slices: readonly CreditLotSlice[];
}): MemberMoneyPlan {
  refuse(sliceProblems(input.slices, "an outside spend"));
  const eventKey = memberMoneyEventKeys.credit(input.memberCreditId);
  return { kind: "ADJUSTMENT", eventKey, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? null,
    source: creditSource(input.memberCreditId, eventKey), legs: writeDownLegs(input.memberId, input.slices, () => "EXTERNAL_CONTROL", { ...input.evidence, rule: "R22" }) };
}

/** One lot a deduction takes from, with the account that lot's posted R11 grant debited (null: none posted). */
export interface CreditDeductionSlice extends CreditLotSlice {
  grantDebit?: MemberMoneyAmountLeg["account"] | null;
}

/**
 * R11 debit (#4517, M5c): an officer-approved deduction, written down from the caller's lot slices, each against
 * `creditDeductionCounterpart` of its lot's grant leg. Like a grant it needs a person's approval. A cancelled
 * deduction is the exact reverse of this batch, so it can never return more than was taken.
 */
export function planCreditDeduction(input: CreditCommon & {
  /** The negative `ADMIN_ADJUSTMENT` row recording the deduction. */
  memberCreditId: string;
  slices: readonly CreditDeductionSlice[];
  approval: CreditOfficerApproval;
}): MemberMoneyPlan {
  const problems = sliceProblems(input.slices, "a credit deduction");
  const approvalProblem = approvalProblems(input.approval);
  if (approvalProblem || isCreditSystemApproval(input.approval)) problems.push("an R11 deduction needs its approval: the request, its requester, its approver and the reason");
  refuse(problems);
  const eventKey = memberMoneyEventKeys.credit(input.memberCreditId);
  const evidence: MemberMoneyEvidence = { ...input.evidence, rule: "R11", deduction: true, approval: { ...input.approval } };
  return { kind: "ADJUSTMENT", eventKey, origin: input.origin, reason: input.reason, actorMemberId: input.actorMemberId ?? input.approval.approverId,
    source: creditSource(input.memberCreditId, eventKey), legs: writeDownLegs(input.memberId, input.slices, (slice) => creditDeductionCounterpart(slice.grantDebit), evidence) };
}

/** One lot a member merge moves: the merged-away member's journal remaining on it, now the survivor's row. */
export interface CreditMergeLot {
  creditLotId: string;
  cents: number;
}

/**
 * D4 for credit (#4517, M5c): a member merge moves the merged-away member's `MemberCredit` rows to the survivor, so
 * the journal moves what each lot still holds the same way. Per lot, Dr MEMBER_CREDIT on the merged-away member and
 * Cr MEMBER_CREDIT on the survivor, the same `creditLotId`, so the survivor's lot holds exactly what the merged-away
 * member's held and that lot nets to zero. No leg names a booking: a survivor credit tagged with a booking would
 * lift the survivor's per-booking credit net above zero, which `INV-MONEY-055` refuses. Null when nothing moves.
 */
export function planCreditMergeTransfer(input: {
  fromMemberId: string;
  toMemberId: string;
  actorMemberId: string;
  lots: readonly CreditMergeLot[];
}): MemberMoneyPlan | null {
  if ([input.fromMemberId, input.toMemberId, input.actorMemberId].some(blank) || input.fromMemberId === input.toMemberId) {
    refuse(["a credit merge transfer names two different members and the officer who merged them"]);
  }
  const lots = input.lots.filter((lot) => lot.cents !== 0);
  if (lots.length === 0) return null;
  refuse(sliceProblems(lots, "a credit merge transfer"));
  const evidence: MemberMoneyEvidence = { rule: "D4", credit: true };
  const legs = lots.flatMap((lot): MemberMoneyAmountLeg[] => [
    { type: "amount", account: "MEMBER_CREDIT", side: "DEBIT", amountCents: lot.cents, debtor: member(input.fromMemberId), creditLotId: lot.creditLotId, evidence },
    { type: "amount", account: "MEMBER_CREDIT", side: "CREDIT", amountCents: lot.cents, debtor: member(input.toMemberId), creditLotId: lot.creditLotId, evidence },
  ]);
  return {
    kind: "TRANSFER", eventKey: memberMoneyEventKeys.mergeCredit(input.fromMemberId, input.toMemberId), origin: "OFFICER",
    source: { kind: "OFFICER_FACT", id: input.fromMemberId, version: `merge-credit:${input.toMemberId}` },
    reason: "Duplicate member merged: credit lots transferred to the surviving member (D4)",
    actorMemberId: input.actorMemberId, legs,
  };
}
