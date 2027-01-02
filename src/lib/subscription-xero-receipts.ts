import type { Prisma } from "@prisma/client";
import { Invoice } from "xero-node";
import type { CalendarDate } from "@/lib/club-time";
import {
  isBookingJournalInactive,
  lockSubscriptionCharges,
  postJoiningFeeXeroReceipt,
  postSubscriptionXeroReceipt,
  resolveSubscriptionMoneyPostingContext,
  reverseJoiningFeeXeroReceipt,
  reverseJoiningFeeXeroReceiptsOfVoid,
  reverseSubscriptionXeroReceipt,
  reverseSubscriptionXeroReceiptsOfVoid,
  topUpSubscriptionManualReceipt,
  type BookingJournalContext,
} from "@/lib/member-money/doors";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { JOINING_FEE_PAYMENT_ROLE, SUBSCRIPTION_PAYMENT_ROLE } from "@/lib/xero-inbound/object-links";
import { isDeletedXeroPaymentStatus } from "@/lib/xero-payment-status";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";
import { upsertXeroObjectLink } from "@/lib/xero-sync";

type ChargeKind = "subscription" | "joining-fee";
/** The record each kind of charge keeps its payment links on, and their role. */
const PAYMENT_LINKS = {
  subscription: { localModel: "MembershipSubscriptionCharge", role: SUBSCRIPTION_PAYMENT_ROLE },
  "joining-fee": { localModel: "MemberJoiningFeeCharge", role: JOINING_FEE_PAYMENT_ROLE },
} as const;
/** The payments the app has recorded on a subscription charge's invoice and not since retired as deleted. */
export async function readRecordedPaymentIds(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, chargeId: string): Promise<string[]> {
  const links = await db.xeroObjectLink.findMany({ where: { ...PAYMENT_LINKS.subscription, localId: chargeId, xeroObjectType: "PAYMENT", active: true }, orderBy: { xeroObjectId: "asc" }, select: { xeroObjectId: true } });
  return links.map((link) => link.xeroObjectId);
}
/** The doors a payment on each kind's own invoice reaches: nothing else here differs. Only a subscription is marked paid by hand. */
const doorsOf = (kind: ChargeKind) => kind === "subscription"
  ? { post: postSubscriptionXeroReceipt, reverse: reverseSubscriptionXeroReceipt, reverseVoid: reverseSubscriptionXeroReceiptsOfVoid, topUp: topUpSubscriptionManualReceipt }
  : { post: postJoiningFeeXeroReceipt, reverse: reverseJoiningFeeXeroReceipt, reverseVoid: reverseJoiningFeeXeroReceiptsOfVoid, topUp: null };

export type ChargeInvoiceRead = {
  tenantId: string;
  invoice: Pick<Invoice, "invoiceID" | "invoiceNumber" | "payments" | "status"> & { currencyCode?: unknown };
  deletedPaymentIds?: readonly string[];
};
type ChargeInvoicePayments = {
  kind: ChargeKind; chargeId: string; tenantId: string; invoiceId: string; invoiceNumber: string | null; currency: string; voided: boolean;
  deleted: string[]; received: { paymentId: string; amountCents: number; paidOn: CalendarDate | null }[];
};

/**
 * What one read of a charge's invoice says about its payments; null when it says
 * nothing. Only a payment object the app holds, with its own id and an exact
 * whole-cent amount, is cash received: an invoice reading PAID, a credit note or a
 * balance of zero never is.
 */
export async function readChargeInvoicePayments(db: Pick<Prisma.TransactionClient, "xeroObjectLink">, kind: ChargeKind, chargeId: string, read: ChargeInvoiceRead): Promise<ChargeInvoicePayments | null> {
  const { tenantId, invoice } = read;
  const listed = (invoice.payments ?? []).flatMap((payment) => (payment.paymentID ? [{ ...payment, paymentID: payment.paymentID }] : []));
  const deleted = new Set([...(read.deletedPaymentIds ?? []), ...listed.filter((payment) => isDeletedXeroPaymentStatus(payment.status)).map((payment) => payment.paymentID)]);
  // One the deleted-payment re-check confirmed since the last read: its link is retired, and Xero no longer lists it.
  const retired = await db.xeroObjectLink.findMany({
    where: { ...PAYMENT_LINKS[kind], localId: chargeId, xeroObjectType: "PAYMENT", active: false,
      xeroObjectId: { notIn: listed.map((payment) => payment.paymentID) } },
    select: { xeroObjectId: true },
  });
  for (const link of retired) deleted.add(link.xeroObjectId);
  const voided = isVoidedXeroInvoice(invoice);
  if (listed.length === 0 && deleted.size === 0 && !voided) return null;
  const received = listed.flatMap((payment) => {
    const amountCents = providerAmountToCents(payment.amount);
    // Exact cents only: an amount that had to be rounded is not a figure to post.
    if (voided || deleted.has(payment.paymentID) || amountCents === null || amountCents <= 0 || amountCents / 100 !== payment.amount) return [];
    return [{ paymentId: payment.paymentID, amountCents, paidOn: xeroCalendarDate(payment.date) }];
  });
  return { kind, chargeId, tenantId, invoiceId: invoice.invoiceID!, invoiceNumber: invoice.invoiceNumber ?? null, currency: String(invoice.currencyCode ?? ""), voided, deleted: [...deleted].sort(), received };
}

/**
 * R07 for either kind of charge, in the caller's transaction, which holds the
 * charge's row: payments gone from Xero first, each reversed once, and on a voided
 * invoice every payment recorded on it, because Xero refuses to void one that still
 * has a payment. Cash the charge already holds, such as the same payment entered
 * again and read first, takes a deleted one's place. Then the payments received;
 * then a payment marked by hand is topped up to the whole bill it says was paid.
 *
 * A joining fee's payment leaves its link here, with its receipt (ALP-1394): a
 * payment deleted in Xero drops out of the next read, and only its link then says
 * that it was ever there (`retireDeletedPaymentLinksAbsentFromPayload`, which finds
 * it by the invoice its metadata names).
 */
export async function applyChargeInvoicePayments(tx: Prisma.TransactionClient, journal: BookingJournalContext, read: ChargeInvoicePayments): Promise<void> {
  const { chargeId, tenantId, invoiceId, currency } = read;
  const doors = doorsOf(read.kind);
  for (const paymentId of read.deleted) await doors.reverse(tx, journal, { tenantId, paymentId, chargeId });
  if (read.voided) await doors.reverseVoid(tx, journal, { chargeId, invoiceId });
  for (const payment of read.received) {
    await doors.post(tx, journal, { ...payment, tenantId, invoiceId, chargeId, currency });
    if (read.kind === "joining-fee") {
      await upsertXeroObjectLink({ ...PAYMENT_LINKS[read.kind], localId: chargeId, xeroObjectType: "PAYMENT", xeroObjectId: payment.paymentId,
        xeroObjectNumber: read.invoiceNumber, metadata: { invoiceId }, mergeMetadata: true }, { store: tx });
    }
  }
  await doors.topUp?.(tx, journal, { chargeId });
}

/**
 * What one read of a subscription charge's invoice records, in the caller's
 * transaction: the charge's row is taken first, and what the app holds about the
 * invoice's payments is read under it. It holds no advisory key: it moves no
 * revenue (`INV-LOCK-001`). The member-money trial run (#4521) runs this same body
 * and rolls it back.
 */
export async function recordInvoicePaymentsIn(tx: Prisma.TransactionClient, journal: BookingJournalContext, chargeId: string, input: ChargeInvoiceRead): Promise<void> {
  await lockSubscriptionCharges(tx, [chargeId]);
  const read = await readChargeInvoicePayments(tx, "subscription", chargeId, input);
  if (read) await applyChargeInvoicePayments(tx, journal, read);
}

/**
 * The payments on a subscription charge's invoice, from a full read of that one
 * invoice. Its own short transaction after the provider call
 * (`recordInvoicePaymentsIn`). A read that says nothing opens none.
 */
export async function recordSubscriptionInvoicePayments(input: ChargeInvoiceRead): Promise<void> {
  if (!input.invoice.invoiceID) return;
  const charge = await prisma.membershipSubscriptionCharge.findUnique({ where: { xeroInvoiceId: input.invoice.invoiceID }, select: { id: true } });
  if (!charge) return;
  if (!await readChargeInvoicePayments(prisma, "subscription", charge.id, input)) return;
  const journal = await resolveSubscriptionMoneyPostingContext();
  if (isBookingJournalInactive(journal)) return;
  await prisma.$transaction((tx) => recordInvoicePaymentsIn(tx, journal, charge.id, input));
}

/** Whether Xero has voided or deleted the invoice, which it does only once every payment on it is gone. */
export function isVoidedXeroInvoice(invoice: Pick<Invoice, "status">): boolean {
  return invoice.status === Invoice.StatusEnum.VOIDED || invoice.status === Invoice.StatusEnum.DELETED;
}
