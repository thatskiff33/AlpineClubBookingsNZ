import { clubFormatValues } from "@/lib/club-format-server";
import { ensureJoiningFeeCharge } from "@/lib/joining-fee-invoice";
import logger from "@/lib/logger";
import { listJoiningFeesWithoutRow, readUnpaidCents } from "@/lib/member-money";
import { isBookingJournalInactive, resolveSubscriptionMoneyPostingContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { xeroDailyBudgetAllowsDeferrableCall } from "@/lib/xero-api-usage";
import { JOINING_FEE_SWEEP_CURSOR_RESOURCE } from "./constants";
import { claimRecheckSlot, DEFERRABLE_XERO_READ, DELETED_PAYMENT_RECHECK_MIN_INTERVAL_MS, deferrableXeroFailure } from "./deleted-payment-links";
import { reconcileXeroInvoice } from "./invoice";
import { JOINING_FEE_PAYMENT_ROLE } from "./object-links";

/** The most joining fee invoices one sweep asks Xero about; the rest wait for the next. */
export const MAX_JOINING_FEE_READS_PER_SWEEP = 5;
/** An unpaid fee's invoice is read again once its last whole read is this old. */
export const JOINING_FEE_REREAD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE = 200;

export interface JoiningFeeSweepOutcome { repaired: number; read: number; failed: number; skipped?: true }

/**
 * ALP-1394 (`INV-MONEY-063`): joining fees this app may have missed news of, at most
 * every six hours. First, from the database alone, what an earlier release left
 * without a row or without its invoice on the row (`ensureJoiningFeeCharge`). Then
 * the invoices worth reading again (`invoicesToRead`), through the same reconcile an
 * event runs, each in one attempt that never waits or stops other Xero work.
 */
export async function sweepJoiningFeeInvoices(options?: { yearEndMonth?: number; minimumIntervalMs?: number }): Promise<JoiningFeeSweepOutcome> {
  const outcome: JoiningFeeSweepOutcome = { repaired: 0, read: 0, failed: 0 };
  if (isBookingJournalInactive(await resolveSubscriptionMoneyPostingContext())) return { ...outcome, skipped: true };
  if (!await claimRecheckSlot(options?.minimumIntervalMs ?? DELETED_PAYMENT_RECHECK_MIN_INTERVAL_MS, JOINING_FEE_SWEEP_CURSOR_RESOURCE)) return { ...outcome, skipped: true };
  for (const memberId of await membersToRepair()) {
    await prisma.$transaction((tx) => ensureJoiningFeeCharge(tx, memberId));
    outcome.repaired++;
  }
  const format = await clubFormatValues();
  for (const invoiceId of await invoicesToRead()) {
    if (!await xeroDailyBudgetAllowsDeferrableCall()) break;
    try {
      await reconcileXeroInvoice(invoiceId, format, { skipSubscriptionRefresh: true, yearEndMonth: options?.yearEndMonth, read: DEFERRABLE_XERO_READ });
      outcome.read++;
    } catch (error) {
      if (deferrableXeroFailure(error)) break;
      outcome.failed++;
      // To the back, so an invoice Xero cannot answer for never holds up the others.
      await prisma.memberJoiningFeeCharge.updateMany({ where: { xeroInvoiceId: invoiceId }, data: { invoiceReadAt: new Date() } });
      logger.warn({ err: error, invoiceId }, "A joining fee invoice could not be read again");
    }
  }
  return outcome;
}

/** Members an earlier release charged with no row, and those whose row does not name the invoice linked to them. One merged away since is left to the census. */
async function membersToRepair(): Promise<string[]> {
  const unrowed = await prisma.member.findMany({ where: { id: { in: await listJoiningFeesWithoutRow(prisma) } }, select: { id: true } });
  const unnamed = await prisma.memberJoiningFeeCharge.findMany({ where: { chargedCents: { not: null }, xeroInvoiceId: null }, select: { memberId: true } });
  const linked = await prisma.xeroObjectLink.findMany({
    where: { localModel: "Member", localId: { in: unnamed.map((fee) => fee.memberId) }, xeroObjectType: "INVOICE", role: "ENTRANCE_FEE_INVOICE", active: true }, select: { localId: true },
  });
  return [...new Set([...unrowed.map((member) => member.id), ...linked.map((link) => link.localId)])].sort();
}

/** Never read whole; still owed and last read a week ago; or with a payment found deleted since. Oldest first. */
async function invoicesToRead(): Promise<string[]> {
  const found: string[] = [];
  const stale = new Date(Date.now() - JOINING_FEE_REREAD_AFTER_MS);
  for (let skip = 0; found.length < MAX_JOINING_FEE_READS_PER_SWEEP; skip += PAGE) {
    const fees = await prisma.memberJoiningFeeCharge.findMany({
      where: { xeroInvoiceId: { not: null } }, orderBy: [{ invoiceReadAt: { sort: "asc", nulls: "first" } }, { id: "asc" }], skip, take: PAGE,
      select: { id: true, chargedCents: true, xeroInvoiceId: true, invoiceReadAt: true },
    });
    if (fees.length === 0) break;
    const unpaid = await readUnpaidCents(prisma, new Map(fees.map((fee) => [fee.id, fee.chargedCents!])));
    const retired = await prisma.xeroObjectLink.findMany({
      where: { localModel: "MemberJoiningFeeCharge", localId: { in: fees.map((fee) => fee.id) }, role: JOINING_FEE_PAYMENT_ROLE, active: false }, select: { localId: true, updatedAt: true },
    });
    found.push(...fees.filter((fee) => fee.invoiceReadAt === null || (fee.invoiceReadAt <= stale && unpaid.get(fee.id)! > 0)
      || retired.some((link) => link.localId === fee.id && link.updatedAt > fee.invoiceReadAt!)).map((fee) => fee.xeroInvoiceId!));
  }
  return found.slice(0, MAX_JOINING_FEE_READS_PER_SWEEP);
}
