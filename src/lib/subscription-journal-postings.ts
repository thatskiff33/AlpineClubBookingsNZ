import type { Prisma } from "@prisma/client";
import {
  lockSubscriptionCharges,
  postSubscriptionCharge,
  postSubscriptionManualReceipt,
  reverseSubscriptionManualReceipt,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";

/*
 * #4519 (Ledger M7; `INV-MONEY-059`, `INV-MONEY-060`): what each subscription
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
const voidedChargesOf = (db: Pick<Tx, "membershipSubscriptionCharge">, subscription: Prisma.MemberSubscriptionWhereInput) =>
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
}

/**
 * R08 after an officer marked a member paid by hand, holding the charge row
 * taken before the subscription's own write. The charge's whole amount posts
 * once, on the mark that leaves every subscription it covers either marked paid
 * by hand or not required. A family with a member still to pay posts nothing,
 * and the subscription census lists it.
 */
export async function postManualSubscriptionReceiptWhenSettled(tx: Tx, journal: BookingJournalContext,
  input: { chargeId: string; paidAt: Date; actorMemberId: string }): Promise<void> {
  const unsettled = await tx.membershipSubscriptionChargeCoverage.count({
    where: { chargeId: input.chargeId, releasedAt: null, subscription: { NOT: SETTLED_BY_HAND } },
  });
  if (unsettled === 0) await postSubscriptionManualReceipt(tx, journal, input);
}

const SETTLED_BY_HAND = {
  OR: [{ status: "NOT_REQUIRED" }, { status: "PAID", manuallyMarkedPaidAt: { not: null }, xeroInvoiceId: null }],
} satisfies Prisma.MemberSubscriptionWhereInput;

/** Every charge that ever covered a subscription, its rows held: an unmark takes back the cash on a closed charge too. */
export async function lockChargesCovering(tx: Tx, subscriptionId: string, only: { active: boolean }): Promise<string[]> {
  const covering = await tx.membershipSubscriptionChargeCoverage.findMany({
    where: { subscriptionId, ...(only.active ? { releasedAt: null } : {}) }, distinct: ["chargeId"], orderBy: { chargeId: "asc" }, select: { chargeId: true },
  });
  const chargeIds = covering.map((row) => row.chargeId);
  await lockSubscriptionCharges(tx, chargeIds);
  return chargeIds;
}

/** An officer took back a payment recorded by hand: reverse its receipt wherever it stands. The caller holds the rows (`lockChargesCovering`). */
export async function reverseManualSubscriptionReceipts(tx: Tx, journal: BookingJournalContext, input: { chargeIds: readonly string[]; actorMemberId: string }): Promise<void> {
  for (const chargeId of input.chargeIds) await reverseSubscriptionManualReceipt(tx, journal, { chargeId, actorMemberId: input.actorMemberId });
}
