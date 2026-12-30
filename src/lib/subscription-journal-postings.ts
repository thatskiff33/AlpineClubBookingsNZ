import type { Prisma } from "@prisma/client";
import type { Invoice } from "xero-node";
import type { CalendarDate } from "@/lib/club-time";
import {
  isBookingJournalInactive,
  lockSubscriptionCharges,
  postSubscriptionCharge,
  postSubscriptionManualReceipt,
  postSubscriptionXeroReceipt,
  resolveSubscriptionMoneyPostingContext,
  reverseSubscriptionManualReceipt,
  reverseSubscriptionXeroReceipt,
  waiveSubscriptionCharge,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { countOtherLiveMembersCoveredByCharge } from "@/lib/membership-cancellation-subscription-credit";
import { SETTLED_SUBSCRIPTION_STATUSES } from "@/lib/subscription-charge-already-paid";
import { SUBSCRIPTION_PAYMENT_ROLE } from "@/lib/xero-inbound/object-links";
import { isDeletedXeroPaymentStatus } from "@/lib/xero-payment-status";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";

/*
 * #4519 (Ledger M7; `INV-MONEY-059`, `INV-MONEY-060`): what each subscription
 * writer posts to the money journal, kept beside each other and out of those
 * already-large writers. Each writer resolves its posting context before the
 * transaction it posts in opens (`INV-LOCK-004`). The rows here are the legacy
 * facts; how they become legs is the journal's (`member-money/doors`).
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

/**
 * R07: the payments on a subscription charge's invoice, from a full read of that
 * one invoice. Only a payment object the app holds, with its own id, an exact
 * whole-cent amount and the invoice's currency, is cash received: an invoice
 * reading PAID, a credit note or a balance of zero never is. A payment Xero
 * reports deleted, in the read or by the deleted-payment check
 * (`deletedPaymentIds`, or a payment link it has retired), is reversed once.
 *
 * Its own short transaction after the provider call, holding the charge row and
 * no advisory key: it moves no revenue (`INV-LOCK-001`).
 */
export async function recordSubscriptionInvoicePayments(input: {
  tenantId: string;
  invoice: Pick<Invoice, "invoiceID" | "payments"> & { currencyCode?: unknown };
  deletedPaymentIds?: readonly string[];
}): Promise<void> {
  const { tenantId, invoice } = input;
  const listed = (invoice.payments ?? []).flatMap((payment) => (payment.paymentID ? [{ ...payment, paymentID: payment.paymentID }] : []));
  const deleted = new Set([...(input.deletedPaymentIds ?? []), ...listed.filter((payment) => isDeletedXeroPaymentStatus(payment.status)).map((payment) => payment.paymentID)]);
  if (!invoice.invoiceID) return;
  const invoiceId = invoice.invoiceID;
  const charge = await prisma.membershipSubscriptionCharge.findUnique({ where: { xeroInvoiceId: invoiceId }, select: { id: true } });
  if (!charge) return;
  // One the deleted-payment re-check confirmed since the last read: its link is retired, and Xero no longer lists it.
  const retired = await prisma.xeroObjectLink.findMany({
    where: { localModel: "MembershipSubscriptionCharge", localId: charge.id, xeroObjectType: "PAYMENT", role: SUBSCRIPTION_PAYMENT_ROLE, active: false,
      xeroObjectId: { notIn: listed.map((payment) => payment.paymentID) } },
    select: { xeroObjectId: true },
  });
  for (const link of retired) deleted.add(link.xeroObjectId);
  if (listed.length === 0 && deleted.size === 0) return;
  const received = listed.flatMap((payment) => {
    const amountCents = providerAmountToCents(payment.amount);
    // Exact cents only: an amount that had to be rounded is not a figure to post.
    if (deleted.has(payment.paymentID) || amountCents === null || amountCents <= 0 || amountCents / 100 !== payment.amount) return [];
    const paidOn: CalendarDate | null = xeroCalendarDate(payment.date);
    return [{ paymentId: payment.paymentID, amountCents, paidOn }];
  });
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return;
  await prisma.$transaction(async (tx) => {
    await lockSubscriptionCharges(tx, [charge.id]);
    for (const paymentId of [...deleted].sort()) await reverseSubscriptionXeroReceipt(tx, journal, { tenantId, paymentId, chargeId: charge.id });
    for (const payment of received) {
      await postSubscriptionXeroReceipt(tx, journal, { ...payment, tenantId, invoiceId, chargeId: charge.id, currency: String(invoice.currencyCode ?? "") });
    }
  });
}

/**
 * R20 for a cancellation credit note Xero holds and has allocated, new or found
 * from an earlier run, once per participant. A short transaction of its own,
 * after the provider calls, under `lock(1)`. A charge from before M7 posts
 * nothing. A failure fails the operation, and its retry finds the note and
 * posts here again.
 */
export async function postCancellationCreditNoteWaiver(input: { invoiceId: string; participantId: string; creditedCents: number; actorMemberId?: string }): Promise<void> {
  const charge = await prisma.membershipSubscriptionCharge.findUnique({ where: { xeroInvoiceId: input.invoiceId }, select: { id: true } });
  if (!charge || input.creditedCents <= 0) return;
  const journal = await resolveSubscriptionMoneyPostingContext();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
    await waiveSubscriptionCharge(tx, journal, { chargeId: charge.id, waiver: { kind: "cancellation", participantId: input.participantId },
      cents: input.creditedCents, actorMemberId: input.actorMemberId ?? null });
  });
}

/** The charges billed in the app only that a leaving member's cancellation may let off: unpaid, covering them now. */
const appOnlyChargesOf = (db: Pick<Tx, "membershipSubscriptionCharge">, memberId: string, seasonYear: number) =>
  db.membershipSubscriptionCharge.findMany({
    where: { appOnly: true, coverage: { some: { releasedAt: null, subscription: { memberId, seasonYear, status: { notIn: [...SETTLED_SUBSCRIPTION_STATUSES] } } } } },
    orderBy: { id: "asc" }, select: { id: true },
  });

/** Whether approving this member's cancellation may let a charge off here, so its transaction takes `lock(1)` first. Read before that transaction. */
export async function cancellationMayLetOffAppOnlyCharge(memberId: string, seasonYear: number): Promise<boolean> {
  return (await appOnlyChargesOf(prisma, memberId, seasonYear)).length > 0;
}

/**
 * R20 for a charge billed in the app only (#4519), in the approval's own
 * transaction: there is no Xero credit note to wait for. The rule is the one a
 * Xero bill follows (#2400): only the last member it covers who is still with the
 * club lets it off, the leaver must not have paid, and what was paid is kept. The
 * caller holds `lock(1)`, so two of a family leaving at once are judged in turn.
 */
export async function letOffAppOnlyChargesOnCancellation(tx: Tx, journal: BookingJournalContext,
  input: { memberId: string; seasonYear: number; participantId: string; actorMemberId: string }): Promise<void> {
  const [charge] = await appOnlyChargesOf(tx, input.memberId, input.seasonYear);
  if (!charge || (await countOtherLiveMembersCoveredByCharge(tx, { chargeId: charge.id, leavingMemberId: input.memberId })) > 0) return;
  await waiveSubscriptionCharge(tx, journal, { chargeId: charge.id, waiver: { kind: "cancellation", participantId: input.participantId },
    cents: "unpaid", actorMemberId: input.actorMemberId });
}
