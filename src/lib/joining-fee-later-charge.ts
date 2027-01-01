import { clubToday, dateOnlyInstantOf } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { clubCurrentSeasonYear } from "@/lib/financial-year-server";
import { postJoiningFeeCharge, resolveJoiningFeeCharge } from "@/lib/joining-fee-charge";
import { ensureJoiningFeeCharge, recordJoiningFeeInvoice } from "@/lib/joining-fee-invoice";
import { acquireMemberLifecycleLocks } from "@/lib/member-lifecycle-lock";
import { resolveSubscriptionMoneyPostingContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { enqueueXeroEntranceFeeInvoiceOperation } from "@/lib/xero-operation-outbox";

/** Apply a void whose event was missed: each invoice the member's fees name is read in Xero, outside any transaction. */
async function takeOffMissedVoids(memberId: string): Promise<void> {
  await prisma.$transaction((tx) => ensureJoiningFeeCharge(tx, memberId));
  const invoiced = await prisma.memberJoiningFeeCharge.findMany({ where: { memberId, xeroInvoiceId: { not: null } }, select: { xeroInvoiceId: true } });
  if (invoiced.length === 0) return;
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  for (const { xeroInvoiceId } of invoiced) {
    const response = await callXeroApi(() => xero.accountingApi.getInvoice(tenantId, xeroInvoiceId!),
      { operation: "getInvoice", resourceType: "INVOICE", workflow: "chargeJoiningFeeLater", context: `chargeJoiningFeeLater(${memberId})` });
    const invoice = response.body.invoices?.[0];
    if (invoice) await recordJoiningFeeInvoice({ tenantId, invoice });
  }
}

/** Why `chargeJoiningFeeLater` would refuse this, or null: for a caller about to make something in Xero first. Charges nothing. */
export async function joiningFeeLaterRefusal(memberId: string, amountCents: number | null): Promise<string | null> {
  await takeOffMissedVoids(memberId);
  const fee = await resolveJoiningFeeCharge(memberId, { store: prisma, amountCents });
  return fee.kind === "refused" ? fee.message : null;
}

/**
 * An officer invoices a joining fee after the approval (ALP-1394): the debt and the
 * queued invoice commit together, so the ledger never misses a fee Xero holds. A fee
 * already charged is invoiced at its own amount and posts nothing more.
 *
 * The invoice the app has on record is read first, outside any transaction: one
 * voided in Xero, whose event was missed, is taken off the fee before it is raised
 * again. A read Xero does not answer stops the charge, and nothing is saved.
 *
 * The charge holds the member's lifecycle key, as a merge does, so it runs whole before
 * one or after it and then finds the fee the merge brought (`INV-LOCK-003`).
 */
export async function chargeJoiningFeeLater(memberId: string, options: { createdByMemberId: string; amountCents?: number | null; description?: string | null }) {
  await takeOffMissedVoids(memberId);
  const zone = await readClubTimeZoneOutsideRequest();
  const schedule = { seasonYear: await clubCurrentSeasonYear(zone), asOf: dateOnlyInstantOf(clubToday(zone)) };
  const journal = await resolveSubscriptionMoneyPostingContext({ zone });
  return prisma.$transaction(async (tx) => {
    await acquireMemberLifecycleLocks(tx, [memberId]);
    const resolved = await resolveJoiningFeeCharge(memberId, { store: tx, amountCents: options.amountCents, ...schedule });
    const fee = await postJoiningFeeCharge(tx, journal, { memberId, fee: resolved, actorMemberId: options.createdByMemberId, source: "LATER_INVOICE", ...schedule });
    return enqueueXeroEntranceFeeInvoiceOperation(memberId, { createdByMemberId: options.createdByMemberId, description: options.description, fee, store: tx });
  });
}
