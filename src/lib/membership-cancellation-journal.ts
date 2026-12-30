import type { Prisma } from "@prisma/client";
import { resolveSubscriptionMoneyPostingContext, waiveSubscriptionCharge, type BookingJournalContext } from "@/lib/member-money/doors";
import { countOtherLiveMembersCoveredByCharge } from "@/lib/membership-cancellation-subscription-credit";
import { prisma } from "@/lib/prisma";
import { SETTLED_SUBSCRIPTION_STATUSES } from "@/lib/subscription-charge-already-paid";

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
