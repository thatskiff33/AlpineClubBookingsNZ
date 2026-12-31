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
}

/**
 * R08 after an officer marked a member paid by hand, holding the charge rows
 * taken before the subscription's own write. The charge's whole amount posts
 * once, on the mark that leaves every subscription it covers either marked paid
 * by hand or not required. A family with a member still to pay posts nothing,
 * and the subscription census lists it.
 *
 * The charge is the one billing the member now. With none, it is a voided one
 * nobody has billed again: a void leaves the debt standing, so the cash pays it.
 * A void releases its members, so all it ever covered are asked about. A voided
 * charge already replaced, let off or paid asks for nothing, and nothing posts.
 */
export async function postManualSubscriptionReceiptWhenSettled(tx: Tx, journal: BookingJournalContext,
  input: { subscriptionId: string; paidAt: Date; actorMemberId: string }): Promise<void> {
  const covering = await tx.membershipSubscriptionCharge.findMany({
    where: { coverage: { some: { subscriptionId: input.subscriptionId } }, OR: [{ status: "VOIDED" }, { coverage: { some: { subscriptionId: input.subscriptionId, releasedAt: null } } }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, status: true, coverage: { select: { subscriptionId: true, releasedAt: true } } },
  });
  const active = covering.filter((charge) => charge.coverage.some((row) => row.subscriptionId === input.subscriptionId && row.releasedAt === null));
  for (const charge of active.length > 0 ? active : covering) {
    const covered = charge.coverage.filter((row) => charge.status === "VOIDED" || row.releasedAt === null).map((row) => row.subscriptionId);
    const unsettled = await tx.memberSubscription.count({ where: { id: { in: covered }, NOT: SETTLED_BY_HAND } });
    if (unsettled === 0 && await postSubscriptionManualReceipt(tx, journal, { chargeId: charge.id, paidAt: input.paidAt, actorMemberId: input.actorMemberId })) return;
  }
}

const SETTLED_BY_HAND = {
  OR: [{ status: "NOT_REQUIRED" }, { status: "PAID", manuallyMarkedPaidAt: { not: null }, xeroInvoiceId: null }],
} satisfies Prisma.MemberSubscriptionWhereInput;

/** Every charge that ever covered a subscription, its rows held: a mark can pay a voided one, and an unmark takes back the cash on a closed one too. */
export async function lockChargesCovering(tx: Tx, subscriptionId: string): Promise<string[]> {
  const covering = await tx.membershipSubscriptionChargeCoverage.findMany({
    where: { subscriptionId }, distinct: ["chargeId"], orderBy: { chargeId: "asc" }, select: { chargeId: true },
  });
  const chargeIds = covering.map((row) => row.chargeId);
  await lockSubscriptionCharges(tx, chargeIds);
  return chargeIds;
}

/** A payment recorded by hand no longer stands, taken back by an officer or replaced by what Xero says: reverse its receipt wherever it is. The caller holds the rows (`lockChargesCovering`). */
export async function reverseManualSubscriptionReceipts(tx: Tx, journal: BookingJournalContext, input: { chargeIds: readonly string[]; actorMemberId: string | null }): Promise<void> {
  for (const chargeId of input.chargeIds) await reverseSubscriptionManualReceipt(tx, journal, { chargeId, actorMemberId: input.actorMemberId });
}
