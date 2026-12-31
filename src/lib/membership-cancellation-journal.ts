import type { Prisma } from "@prisma/client";
import { LOCK1_HOLDER_TRANSACTION_BUDGET } from "@/lib/db-transaction";
import { lockSubscriptionCharges, resolveSubscriptionMoneyPostingContext, waiveSubscriptionCharge, type BookingJournalContext } from "@/lib/member-money/doors";
import { countOtherLiveMembersCoveredByCharge } from "@/lib/membership-cancellation-subscription-credit";
import { prisma } from "@/lib/prisma";
import { MEMBERSHIP_CHARGE_NO_INVOICE_STATUSES, SETTLED_SUBSCRIPTION_STATUSES } from "@/lib/subscription-charge-already-paid";

/*
 * R20 (#4519, Ledger M7; `INV-MONEY-060`): what an approved membership
 * cancellation lets off an unpaid subscription, in the money journal. A bill in
 * Xero is let off by its credit note; one billed in the app only, by the approval.
 */

type Tx = Prisma.TransactionClient;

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
  }, LOCK1_HOLDER_TRANSACTION_BUDGET);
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
 * Hold the charges an approval may let off, straight after `lock(1)` and before
 * the member's own row: a payment marked by hand and a member merge both take a
 * charge before a member (`INV-LOCK-002`), so the approval does too.
 */
export async function lockAppOnlyChargesForCancellation(tx: Tx, memberId: string, seasonYear: number): Promise<void> {
  await lockSubscriptionCharges(tx, (await appOnlyChargesOf(tx, memberId, seasonYear)).map((charge) => charge.id));
}

/**
 * R20 for a charge billed in the app only (#4519), in the approval's own
 * transaction: there is no Xero credit note to wait for. The rule is the one a
 * Xero bill follows (#2400): only the last member it covers who is still with the
 * club lets it off, the leaver must not have paid, and what was paid is kept. The
 * A family part marked paid keeps its bill: cash has been taken that no receipt
 * records yet, so an officer settles it by marking the rest, and the subscription
 * census goes on listing it. The caller holds `lock(1)` and the charge, so two of a family leaving at once are
 * judged in turn.
 *
 * The charge itself is then done: it reads VOIDED, as a charge whose Xero invoice
 * was voided does, and releases its members, so it no longer shows as owed and
 * anyone it covered who rejoins this season can be billed again.
 */
export async function letOffAppOnlyChargesOnCancellation(tx: Tx, journal: BookingJournalContext,
  input: { memberId: string; seasonYear: number; participantId: string; actorMemberId: string }): Promise<void> {
  const [charge] = await appOnlyChargesOf(tx, input.memberId, input.seasonYear);
  if (!charge || (await countOtherLiveMembersCoveredByCharge(tx, { chargeId: charge.id, leavingMemberId: input.memberId })) > 0) return;
  const markedPaid = await tx.membershipSubscriptionChargeCoverage.count({ where: { chargeId: charge.id, releasedAt: null, subscription: { status: "PAID" } } });
  if (markedPaid > 0) return;
  await waiveSubscriptionCharge(tx, journal, { chargeId: charge.id, waiver: { kind: "cancellation", participantId: input.participantId },
    cents: "unpaid", actorMemberId: input.actorMemberId });
  const retired = await tx.membershipSubscriptionCharge.updateMany({
    where: { id: charge.id, appOnly: true, status: { notIn: [...MEMBERSHIP_CHARGE_NO_INVOICE_STATUSES] } }, data: { status: "VOIDED" },
  });
  if (retired.count === 0) return;
  await tx.memberSubscription.updateMany({ where: { chargeCoverage: { some: { chargeId: charge.id, releasedAt: null } } }, data: { voidGeneration: { increment: 1 } } });
  await tx.membershipSubscriptionChargeCoverage.updateMany({ where: { chargeId: charge.id, releasedAt: null }, data: { releasedAt: new Date() } });
}
