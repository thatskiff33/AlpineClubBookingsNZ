import type { Prisma } from "@prisma/client";
import { clubFormatValues } from "@/lib/club-format-server";
import { ensureJoiningFeeCharge } from "@/lib/joining-fee-invoice";
import { memberInvoiceLinkWhere } from "@/lib/joining-fee-links";
import logger from "@/lib/logger";
import { listJoiningFeesWithoutRow, readJoiningFeesToCheck, readPostedJoiningFees } from "@/lib/member-money";
import { isBookingJournalInactive, lockJoiningFeeCharges, postJoiningFee, resolveSubscriptionMoneyPostingContext, type BookingJournalContext } from "@/lib/member-money/doors";
import { prisma } from "@/lib/prisma";
import { xeroDailyBudgetAllowsDeferrableCall } from "@/lib/xero-api-usage";
import { JOINING_FEE_SWEEP_CURSOR_RESOURCE } from "./constants";
import { claimRecheckSlot, DEFERRABLE_XERO_READ, DELETED_PAYMENT_RECHECK_MIN_INTERVAL_MS, deferrableXeroFailure } from "./deleted-payment-links";
import { reconcileXeroInvoice } from "./invoice";

/** The most joining fee invoices one sweep asks Xero about; the rest wait for the next. */
export const MAX_JOINING_FEE_READS_PER_SWEEP = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An unpaid fee's invoice is read again once its last whole read is this old. */
export const JOINING_FEE_REREAD_AFTER_MS = 7 * DAY_MS;
/**
 * A paid fee's is too, after this long and only with reads to spare: a payment deleted
 * while an earlier release ran had its event used up, and nothing else asks again.
 */
export const JOINING_FEE_PAID_REREAD_AFTER_MS = 28 * DAY_MS;
const PAGE = 200;

export interface JoiningFeeSweepOutcome { repaired: number; read: number; failed: number; skipped?: true }

/**
 * ALP-1394 (`INV-MONEY-063`): joining fees this app may have missed news of, at most
 * every six hours. First, from the database alone, what an earlier release left
 * without a row or without its invoice on the row (`ensureJoiningFeeCharge`), and the
 * debt of a fee charged while the club's journal was paused. Then
 * the invoices worth reading again (`invoicesToRead`), through the same reconcile an
 * event runs, each in one attempt that never waits or stops other Xero work.
 */
export async function sweepJoiningFeeInvoices(options?: { yearEndMonth?: number; minimumIntervalMs?: number }): Promise<JoiningFeeSweepOutcome> {
  const outcome: JoiningFeeSweepOutcome = { repaired: 0, read: 0, failed: 0 };
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return { ...outcome, skipped: true };
  if (!await claimRecheckSlot(options?.minimumIntervalMs ?? DELETED_PAYMENT_RECHECK_MIN_INTERVAL_MS, JOINING_FEE_SWEEP_CURSOR_RESOURCE)) return { ...outcome, skipped: true };
  const repairs = [
    ...(await membersToRepair()).map((memberId) => (tx: Prisma.TransactionClient) => ensureJoiningFeeCharge(tx, memberId)),
    ...(await feesToPost()).map((fee) => (tx: Prisma.TransactionClient) => postFromRow(tx, journal, fee)),
  ];
  for (const repair of repairs) {
    try {
      await prisma.$transaction(repair);
      outcome.repaired++;
    } catch (error) {
      outcome.failed++;
      logger.warn({ err: error }, "A joining fee could not be put right; the next sweep tries again");
    }
  }
  const format = await clubFormatValues();
  for (const { invoiceId, rereadAfterMs } of await invoicesToRead()) {
    if (!await xeroDailyBudgetAllowsDeferrableCall()) break;
    try {
      await reconcileXeroInvoice(invoiceId, format, { skipSubscriptionRefresh: true, yearEndMonth: options?.yearEndMonth, read: DEFERRABLE_XERO_READ });
      outcome.read++;
    } catch (error) {
      const deferred = deferrableXeroFailure(error);
      // Xero was never asked: its daily limit or outage cooldown says nothing of this invoice.
      if (deferred && !deferred.called) break;
      // Behind the others of its kind, and due again in a day: an invoice Xero cannot answer for holds up none.
      await prisma.memberJoiningFeeCharge.updateMany({ where: { xeroInvoiceId: invoiceId }, data: { invoiceReadAt: new Date(Date.now() - rereadAfterMs + DAY_MS) } });
      if (deferred) break;
      outcome.failed++;
      logger.warn({ err: error, invoiceId }, "A joining fee invoice could not be read again");
    }
  }
  return outcome;
}

type UnpostedFee = { id: string; chargedCents: number | null; chargedAt: Date; createdByMemberId: string | null };

/** Fees charged while the club's journal was paused: the row holds the amount and the day, so nothing is guessed. */
async function feesToPost(): Promise<UnpostedFee[]> {
  const fees = await prisma.memberJoiningFeeCharge.findMany({ select: { id: true, chargedCents: true, chargedAt: true, createdByMemberId: true }, orderBy: { id: "asc" } });
  const posted = new Set((await readPostedJoiningFees(prisma, fees.map((fee) => fee.id))).map((fee) => fee.feeId));
  return fees.filter((fee) => !posted.has(fee.id));
}

/** One merged away since owes through another member, and is left to the census. Its invoice is read again, for any payment that found no debt to pay. */
async function postFromRow(tx: Prisma.TransactionClient, journal: BookingJournalContext, fee: UnpostedFee): Promise<void> {
  await lockJoiningFeeCharges(tx, [fee.id]);
  const { count } = await tx.memberJoiningFeeCharge.updateMany({ where: { id: fee.id, memberId: fee.id }, data: { invoiceReadAt: null } });
  if (count === 1) await postJoiningFee(tx, journal, { memberId: fee.id, feeAmountCents: fee.chargedCents, chargedAt: fee.chargedAt, actorMemberId: fee.createdByMemberId });
}

/** Members an earlier release charged with no row, and those whose row does not name the invoice linked to them. One merged away since is left to the census. */
async function membersToRepair(): Promise<string[]> {
  const unrowed = await prisma.member.findMany({ where: { id: { in: await listJoiningFeesWithoutRow(prisma) } }, select: { id: true } });
  const unnamed = await prisma.memberJoiningFeeCharge.findMany({ where: { chargedCents: { not: null }, xeroInvoiceId: null }, select: { memberId: true } });
  const linked = await prisma.xeroObjectLink.findMany({ where: memberInvoiceLinkWhere({ in: unnamed.map((fee) => fee.memberId) }), select: { localId: true } });
  return [...new Set([...unrowed.map((member) => member.id), ...linked.map((link) => link.localId)])].sort();
}

/** An invoice to ask Xero about, and how long after a read its fee, as it stands, is read again. */
interface InvoiceToRead { invoiceId: string; rereadAfterMs: number }

/** Never read whole; still counting a payment found deleted; or still owed and last read a week ago. Then, with reads to spare, paid and last read four weeks ago. Oldest first. */
async function invoicesToRead(): Promise<InvoiceToRead[]> {
  const due: InvoiceToRead[] = [];
  const paid: InvoiceToRead[] = [];
  const stale = new Date(Date.now() - JOINING_FEE_REREAD_AFTER_MS);
  const paidStale = new Date(Date.now() - JOINING_FEE_PAID_REREAD_AFTER_MS);
  for (let skip = 0; due.length < MAX_JOINING_FEE_READS_PER_SWEEP; skip += PAGE) {
    const fees = await prisma.memberJoiningFeeCharge.findMany({
      where: { xeroInvoiceId: { not: null } }, orderBy: [{ invoiceReadAt: { sort: "asc", nulls: "first" } }, { id: "asc" }], skip, take: PAGE,
      select: { id: true, chargedCents: true, xeroInvoiceId: true, invoiceReadAt: true },
    });
    if (fees.length === 0) break;
    const { unpaid, holdingDeleted } = await readJoiningFeesToCheck(prisma, new Map(fees.map((fee) => [fee.id, fee.chargedCents!])));
    for (const fee of fees) {
      // One holding a deleted payment is due at every sweep, so a failed read puts it behind the owed ones, not before them.
      const waits = unpaid.has(fee.id) || holdingDeleted.has(fee.id) ? JOINING_FEE_REREAD_AFTER_MS : JOINING_FEE_PAID_REREAD_AFTER_MS;
      const invoice = { invoiceId: fee.xeroInvoiceId!, rereadAfterMs: waits };
      if (fee.invoiceReadAt === null || holdingDeleted.has(fee.id) || (fee.invoiceReadAt <= stale && unpaid.has(fee.id))) due.push(invoice);
      else if (fee.invoiceReadAt <= paidStale) paid.push(invoice);
    }
  }
  return [...due, ...paid].slice(0, MAX_JOINING_FEE_READS_PER_SWEEP);
}
