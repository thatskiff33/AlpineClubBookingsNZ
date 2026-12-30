import type { Invoice } from "xero-node";
import type { CalendarDate } from "@/lib/club-time";
import {
  isBookingJournalInactive,
  lockSubscriptionCharges,
  postSubscriptionXeroReceipt,
  resolveSubscriptionMoneyPostingContext,
  reverseSubscriptionXeroReceipt,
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
