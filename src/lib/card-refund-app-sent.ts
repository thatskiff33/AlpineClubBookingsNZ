/**
 * ALP-1203 (`INV-PAY-190`): WHAT THE APP ITSELF SENT OF A CARD REFUND, for the recovery runner's figures: the booking's history, the
 * member's email and the notes asked of Xero. A slice an officer said was refunded by hand in Stripe is that refund's, which has its own
 * record and note, so the app never says it sent it.
 *
 * The officer's answer is read by the mark it left on the plan, whether or not it still stands: a refund that failed later releases its
 * answer and keeps its mark (`card-refund-failed-after-answer.ts`).
 *
 * A card refund paid wholly by hand is told as it always was, as money back on the card: the app sent none of it, but the member has it.
 */
import type { Prisma } from "@prisma/client";
import { appSentCents } from "@/lib/card-refund-part-repaid";
import { isUnmadeSlice, type RefundAllocationSlice } from "@/lib/refund-allocation-plan";
import { madeRefundIdsOfPlan } from "@/lib/refund-slice-evidence";

export interface AppSent {
  cents: number;
  /** The app sent part of the refund: a person paid the rest of it by hand. */
  part: boolean;
  madeByHand: ReadonlySet<string>;
}

export async function readAppSent(db: Pick<Prisma.TransactionClient, "cardRefundDashboardAnswer">, plan: readonly RefundAllocationSlice[]): Promise<AppSent> {
  const planned = plan.reduce((sum, slice) => sum + slice.amountCents, 0);
  const made = madeRefundIdsOfPlan(plan);
  const answers = made.length === 0 ? [] : await db.cardRefundDashboardAnswer.findMany({
    where: { stripeRefundId: { in: made }, source: "officer", answered: true, paymentRecoveryOperationId: { not: null } },
    select: { stripeRefundId: true },
  });
  const madeByHand = new Set(answers.map((answer) => answer.stripeRefundId));
  const cents = appSentCents({ amountCents: planned, allocationPlan: plan }, madeByHand);
  return cents > 0 ? { cents, part: cents < planned, madeByHand } : { cents: planned, part: false, madeByHand };
}

/**
 * For a superseded charge with nothing left to refund, before its row closes: throws if the row still owes a rest the app never sent. The
 * preflight marks a rest that was sent (`plan` is its plan), so a cut slice left unmarked was not: its charge paid another debt instead.
 */
export function assertCutRestSent(plan: readonly RefundAllocationSlice[]): void {
  if (!plan.some((slice) => isUnmadeSlice(slice) && slice.cutFrom)) return;
  throw new Error("The superseded charge holds nothing more to refund, but the rest of this refund was never sent. It stays owed (INV-PAY-190).");
}
