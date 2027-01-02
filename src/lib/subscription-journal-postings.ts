import type { Prisma } from "@prisma/client";
import {
  lockSubscriptionCharges,
  postHeldSubscriptionManualReceipt,
  postSubscriptionCharge,
  postSubscriptionManualReceipt,
  reverseSubscriptionManualReceipt,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { isChargeClosedAsAlreadyPaid } from "@/lib/subscription-charge-already-paid";
import { closePartCoveredTasks } from "@/lib/subscription-part-covered-task";

/*
 * #4519 (Ledger M7; `INV-MONEY-060`, `INV-MONEY-061`): what each subscription
 * writer posts to the money journal, kept beside each other and out of those
 * already-large writers. Each writer resolves its posting context before the
 * transaction it posts in opens (`INV-LOCK-004`). The rows here are the legacy
 * facts; how they become legs is the journal's (`member-money/doors`).
 *
 * Billing and payments recorded by hand are here, and never touch Xero. What
 * Xero reports paid is `subscription-xero-receipts.ts`; what a cancellation lets
 * off is `membership-cancellation-journal.ts`.
 */

type Tx = Prisma.TransactionClient;

/** The charge columns R18 reads, selected by the writer that creates the charge. */
export const SUBSCRIPTION_CHARGE_JOURNAL_SELECT = {
  id: true, billingBasis: true, chargedAmountCents: true, recipientMemberId: true, createdAt: true,
  components: { select: { id: true, label: true, chargedAmountCents: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
} as const satisfies Prisma.MembershipSubscriptionChargeSelect;

/** Voided charges that covered these members' season: what a new bill for them replaces, found by subscription, never by amount or date. */
export const voidedChargesOf = (db: Pick<Tx, "membershipSubscriptionCharge">, subscription: Prisma.MemberSubscriptionWhereInput) =>
  db.membershipSubscriptionCharge.findMany({
    where: { status: "VOIDED", coverage: { some: { releasedAt: { not: null }, subscription } } },
    orderBy: { id: "asc" }, select: { id: true },
  });

/**
 * Whether a billing confirm bills a voided charge again, read before its
 * transaction. Only then does it take `lock(1)`, ahead of the season key
 * (`INV-LOCK-002`), because taking the old debt out is a revenue reversal; a
 * run with nothing voided never holds the global key. A void that lands after
 * this read changes the preview the confirm rebuilds, so it refuses as changed.
 */
export async function confirmBillsVoidedChargeAgain(seasonYear: number, memberIds: readonly string[]): Promise<boolean> {
  return memberIds.length > 0 && (await voidedChargesOf(prisma, { seasonYear, memberId: { in: [...memberIds] } })).length > 0;
}

/** Hold the voided charges a confirm is about to replace, before it writes a new one: the row order of `lockSubscriptionCharges`' other callers. */
export async function lockVoidedChargesOfMembers(tx: Tx, seasonYear: number, memberIds: readonly string[]): Promise<void> {
  await lockSubscriptionCharges(tx, (await voidedChargesOf(tx, { seasonYear, memberId: { in: [...memberIds] } })).map((charge) => charge.id));
}

/** R18 for a charge row this transaction has just written. A row found by its key is a repeat, and posts nothing. */
export async function postConfirmedSubscriptionCharge(tx: Tx, journal: BookingJournalContext, input: {
  charge: Prisma.MembershipSubscriptionChargeGetPayload<{ select: typeof SUBSCRIPTION_CHARGE_JOURNAL_SELECT }>;
  /** None for an age-up top-up, which covers no season row of its own. */
  coveredSubscriptionIds: readonly string[];
  actorMemberId: string | null;
}): Promise<void> {
  const { id, createdAt, ...frozen } = input.charge;
  const voided = input.coveredSubscriptionIds.length === 0 ? [] : await voidedChargesOf(tx, { id: { in: [...input.coveredSubscriptionIds] } });
  await postSubscriptionCharge(tx, journal, {
    facts: { ...frozen, chargeId: id, coveredSubscriptionIds: input.coveredSubscriptionIds },
    createdAt, voidedChargeIds: voided.map((charge) => charge.id), actorMemberId: input.actorMemberId,
  });
  // ALP-1396: an officer asked to bill the rest of a family has.
  await closePartCoveredTasks(tx, voided.map((charge) => charge.id), "a new bill replaced this one.");
}

/**
 * R08, whenever a subscription reads as settled: an officer marked it, or Xero
 * now says it is exempt or paid. The charge's whole amount posts once, at the
 * moment every subscription it covers is settled with at least one marked paid
 * by hand (`marksThatSettle`), as cash taken on the last mark's day. A family
 * with a member still to pay posts nothing, and the subscription census lists it.
 *
 * The charge is the one billing the member now. With none, it is a voided one
 * nobody has billed again: a void leaves the debt standing, so the cash pays it.
 * A void releases its members, so all it ever covered are asked about. A voided
 * charge already replaced, let off or paid asks for nothing, and nothing posts.
 * Where the last bill was closed as already paid, a new mark's cash is recorded
 * and held; what Xero says later of a closed bill records nothing.
 *
 * `heldChargeIds` are the charge rows the caller took before it wrote the
 * subscription (`lockChargesCovering`); no other charge is touched.
 */
export async function postManualSubscriptionReceiptWhenSettled(tx: Tx, journal: BookingJournalContext,
  input: { subscriptionId: string; heldChargeIds: readonly string[]; marking: boolean }): Promise<void> {
  if (input.heldChargeIds.length === 0) return;
  const covering = await tx.membershipSubscriptionCharge.findMany({
    where: { id: { in: [...input.heldChargeIds] }, coverage: { some: { subscriptionId: input.subscriptionId } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: SETTLING_CHARGE_SELECT,
  });
  const active = covering.filter((charge) => charge.coverage.some((row) => row.subscriptionId === input.subscriptionId && row.releasedAt === null));
  if (active.length === 0 && covering[0] && isChargeClosedAsAlreadyPaid(covering[0])) {
    const mark = input.marking ? marksThatSettle(covering[0]) : null;
    if (mark) await postHeldSubscriptionManualReceipt(tx, journal, { chargeId: covering[0].id, ...mark });
    return;
  }
  for (const charge of active.length > 0 ? active : covering.filter((row) => row.status === "VOIDED")) {
    const mark = marksThatSettle(charge);
    if (mark && await postSubscriptionManualReceipt(tx, journal, { chargeId: charge.id, ...mark })) return;
  }
}

/**
 * R08 taken back when the reason for it goes. A family's marked cash posts once
 * the rest are exempt or have paid elsewhere; when Xero or an officer then says one
 * of them has not, or a membership change or the club's liability rule makes one owe, the receipt is reversed and the bill is part marked again. Called
 * after the season row is written, with the charges `lockChargesCovering` holds.
 * What a closed charge holds stays held.
 */
export async function reverseUnsettledSubscriptionReceipts(tx: Tx, journal: BookingJournalContext, { heldChargeIds, actorMemberId }: { heldChargeIds: readonly string[]; actorMemberId: string | null }): Promise<void> {
  if (heldChargeIds.length === 0) return;
  const charges = await tx.membershipSubscriptionCharge.findMany({
    where: { id: { in: [...heldChargeIds] } }, orderBy: { id: "asc" }, select: SETTLING_CHARGE_SELECT,
  });
  for (const { id: chargeId } of charges.filter((charge) => !isChargeClosedAsAlreadyPaid(charge) && !marksThatSettle(charge))) {
    await reverseSubscriptionManualReceipt(tx, journal, { chargeId, actorMemberId, reason: "Someone this bill covers no longer reads as paid" });
  }
}

const SETTLING_CHARGE_SELECT = {
  id: true, status: true, billingBasis: true, xeroInvoiceId: true,
  coverage: { select: { subscriptionId: true, releasedAt: true, subscription: { select: { status: true, xeroInvoiceId: true, manuallyMarkedPaidAt: true, manuallyMarkedPaidByMemberId: true } } } },
} as const satisfies Prisma.MembershipSubscriptionChargeSelect;

/**
 * The last hand mark, once a charge's members are all settled; null while one
 * still has to pay, or when nobody was marked by hand. A member who is exempt, or
 * paid on an invoice of their own, asks nothing more of this bill. One paid on
 * THIS bill's invoice was paid through Xero: that cash is R07's, never the mark's.
 */
function marksThatSettle(charge: Prisma.MembershipSubscriptionChargeGetPayload<{ select: typeof SETTLING_CHARGE_SELECT }>): { paidAt: Date; actorMemberId: string | null } | null {
  // A live charge asks about those it covers now; one voided or closed, which releases its members, about all it covered.
  const released = charge.status === "VOIDED" || isChargeClosedAsAlreadyPaid(charge);
  const covered = charge.coverage.filter((row) => released || row.releasedAt === null).map((row) => row.subscription);
  const paidByThisBill = (row: (typeof covered)[number]) => row.xeroInvoiceId !== null && row.xeroInvoiceId === charge.xeroInvoiceId;
  if (!covered.every((row) => row.status === "NOT_REQUIRED" || (row.status === "PAID" && !paidByThisBill(row)))) return null;
  const marks = covered.flatMap((row) => (row.status === "PAID" && row.manuallyMarkedPaidAt && row.xeroInvoiceId === null
    ? [{ paidAt: row.manuallyMarkedPaidAt, actorMemberId: row.manuallyMarkedPaidByMemberId }] : []));
  return marks.reduce<(typeof marks)[number] | null>((last, mark) => (last && last.paidAt >= mark.paidAt ? last : mark), null);
}

/** Every charge that ever covered a subscription, its rows held: a mark can pay a voided one, and an unmark takes back the cash on a closed one too. */
export const lockChargesCovering = (tx: Tx, subscriptionId: string): Promise<string[]> => lockChargesOfCoverage(tx, { subscriptionId });

/**
 * The same, for every charge covering any of these members' rows for a season. A membership
 * change can make an exempt member owe, so it holds them before it writes any row of its own
 * (`INV-LOCK-002`), then takes back a receipt that member was settling
 * (`reverseUnsettledSubscriptionReceipts`).
 */
export const lockSeasonChargesOfMembers = (tx: Tx, seasonYear: number, memberIds: readonly string[]): Promise<string[]> =>
  lockChargesOfCoverage(tx, { subscription: { seasonYear, memberId: { in: [...memberIds] } } });

/**
 * The same, for every charge covering a season row that reads as not required. The liability
 * clear-up makes some of those members owe, and learns which only under a key it takes nothing
 * after, so it holds all of these first.
 */
export const lockSeasonChargesOfNotRequiredRows = (tx: Tx, seasonYear: number): Promise<string[]> =>
  lockChargesOfCoverage(tx, { subscription: { seasonYear, status: "NOT_REQUIRED" } });

async function lockChargesOfCoverage(tx: Tx, where: Prisma.MembershipSubscriptionChargeCoverageWhereInput): Promise<string[]> {
  const covering = await tx.membershipSubscriptionChargeCoverage.findMany({
    where, distinct: ["chargeId"], orderBy: { chargeId: "asc" }, select: { chargeId: true },
  });
  const chargeIds = covering.map((row) => row.chargeId);
  await lockSubscriptionCharges(tx, chargeIds);
  return chargeIds;
}

/** Whether a charge now covers the subscription that `lockChargesCovering` did not hold: a billing confirm committed in between. */
export async function coveredByAnotherCharge(tx: Tx, subscriptionId: string, heldChargeIds: readonly string[]): Promise<boolean> {
  return (await tx.membershipSubscriptionChargeCoverage.count({ where: { subscriptionId, chargeId: { notIn: [...heldChargeIds] } } })) > 0;
}

/** A payment recorded by hand no longer stands, taken back by an officer or replaced by what Xero says: reverse its receipt wherever it is. The caller holds the rows (`lockChargesCovering`). */
export async function reverseManualSubscriptionReceipts(tx: Tx, journal: BookingJournalContext, input: { chargeIds: readonly string[]; actorMemberId: string | null }): Promise<void> {
  for (const chargeId of input.chargeIds) await reverseSubscriptionManualReceipt(tx, journal, { chargeId, actorMemberId: input.actorMemberId });
}
