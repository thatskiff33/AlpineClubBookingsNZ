import type { Prisma } from "@prisma/client";

import { VOIDED_FAMILY_BILL_PART_COVERED_CODE as CODE } from "@/lib/xero-operation-error-codes";
import { closeStandingReviewTasks, invoiceShownAs, openStandingReviewTasks, raiseStandingReviewTask } from "@/lib/xero-primary-invoice-review-task";

/**
 * THE OFFICER'S TASK ABOUT A VOIDED FAMILY BILL ANOTHER INVOICE COVERS ONLY IN PART
 * (ALP-1396, `INV-MONEY-062`): its words, and when it opens and closes. The season's
 * look raises it, after every member has been checked, and closes it once it asks for
 * nothing: the one left out was marked paid by hand or has left, or nobody is covered any
 * more. The app also closes it in the transaction that clears the debt, or bills any of
 * them again. It opens again if the bill is owed and part covered once more. One an officer resolved stays as they left it.
 */
const keyOf = (chargeId: string) => `voided-family-bill-part-covered:${chargeId}`;

export interface PartCoveredBill {
  chargeId: string; seasonYear: number; invoice: { id: string; number: string | null };
  /** Members the bill was for, still with the club, whom no other invoice covers. */
  missing: number;
}

// test seam
export function partCoveredMessage({ invoice, missing }: Pick<PartCoveredBill, "invoice" | "missing">): string {
  // Raising it in Xero works for every kind of fee. With a per-family one, Subscription
  // billing offers nothing: the live invoice of the member who has one holds the family.
  return `Voided subscription invoice ${invoiceShownAs(invoice)} was for a family. Another invoice covers some of them for the season, but the app found none for ${missing === 1 ? "1 member" : `${missing} members`} who ${missing === 1 ? "is" : "are"} still with the club, so it records the whole bill as owed. `
    + "Check in Xero who the other invoice is for. If it leaves someone out, raise an invoice in Xero on that member's own Xero contact, which must be linked to them in the app, for this season, with the subscription account and a new reference. The app then clears the old debt and closes this task. "
    + "With a per-member fee you can bill them in Subscription billing instead: that bill replaces the old debt. "
    + "If the other invoice covers everyone, do not collect the old amount, and do not bill anyone again just to clear it: choose Resolve (fixed in Xero).";
}

/** Which of these bills an officer has an open task about. */
export async function chargesWithOpenPartCoveredTask(db: Pick<Prisma.TransactionClient, "xeroSyncOperation">, chargeIds: readonly string[]): Promise<ReadonlySet<string>> {
  const open = await openStandingReviewTasks(db, { code: CODE, correlationKeys: chargeIds.map(keyOf) });
  return new Set(chargeIds.filter((id) => open.has(keyOf(id))));
}

/** Told once while the task is open or an officer has answered it. The caller holds the charge's row. */
export const raisePartCoveredTask = (tx: Prisma.TransactionClient, bill: PartCoveredBill): Promise<boolean> => raiseStandingReviewTask(tx, {
  code: CODE, correlationKey: keyOf(bill.chargeId), localModel: "MembershipSubscriptionCharge", localId: bill.chargeId,
  message: partCoveredMessage(bill), payload: { seasonYear: bill.seasonYear, invoiceId: bill.invoice.id },
});

export const closePartCoveredTasks = (tx: Prisma.TransactionClient, chargeIds: readonly string[], why: string): Promise<void> =>
  closeStandingReviewTasks(tx, { code: CODE, correlationKeys: chargeIds.map(keyOf), why });
