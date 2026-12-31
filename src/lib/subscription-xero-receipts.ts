import { Invoice } from "xero-node";
import type { CalendarDate } from "@/lib/club-time";
import {
  isBookingJournalInactive,
  lockSubscriptionCharges,
  postSubscriptionXeroReceipt,
  resolveSubscriptionMoneyPostingContext,
  reverseSubscriptionXeroReceipt,
  reverseSubscriptionXeroReceiptsOfVoid,
  topUpSubscriptionManualReceipt,
} from "@/lib/member-money/doors";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { prisma } from "@/lib/prisma";
import { SUBSCRIPTION_PAYMENT_ROLE } from "@/lib/xero-inbound/object-links";
import { isDeletedXeroPaymentStatus } from "@/lib/xero-payment-status";
import { xeroCalendarDate } from "@/lib/xero-provider-dates";

/**
 * R07: the payments on a subscription charge's invoice, from a full read of that
 * one invoice. Only a payment object the app holds, with its own id, an exact
 * whole-cent amount and the invoice's currency, is cash received: an invoice
 * reading PAID, a credit note or a balance of zero never is. A payment Xero
 * reports deleted, in the read or by the deleted-payment check
 * (`deletedPaymentIds`, or a payment link it has retired), is reversed once. So is
 * every payment recorded on an invoice that now reads VOIDED or DELETED: Xero
 * refuses to void an invoice that still has a payment on it.
 *
 * Cash the charge already holds, such as the same payment entered again and read
 * first, takes a deleted one's place; then a payment marked by hand is topped up
 * to the whole bill it says was paid.
 *
 * Its own short transaction after the provider call, holding the charge row and
 * no advisory key: it moves no revenue (`INV-LOCK-001`).
 */
export async function recordSubscriptionInvoicePayments(input: {
  tenantId: string;
  invoice: Pick<Invoice, "invoiceID" | "payments" | "status"> & { currencyCode?: unknown };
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
  const voided = isVoidedXeroInvoice(invoice);
  if (listed.length === 0 && deleted.size === 0 && !voided) return;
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
    if (voided) await reverseSubscriptionXeroReceiptsOfVoid(tx, journal, { chargeId: charge.id });
    for (const payment of voided ? [] : received) {
      await postSubscriptionXeroReceipt(tx, journal, { ...payment, tenantId, invoiceId, chargeId: charge.id, currency: String(invoice.currencyCode ?? "") });
    }
    await topUpSubscriptionManualReceipt(tx, journal, { chargeId: charge.id });
  });
}

/** Whether Xero has voided or deleted the invoice, which it does only once every payment on it is gone. */
export function isVoidedXeroInvoice(invoice: Pick<Invoice, "status">): boolean {
  return invoice.status === Invoice.StatusEnum.VOIDED || invoice.status === Invoice.StatusEnum.DELETED;
}
